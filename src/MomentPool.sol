// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {ERC721} from "solady/tokens/ERC721.sol";
import {ReentrancyGuard} from "solady/utils/ReentrancyGuard.sol";
import {SafeTransferLib} from "solady/utils/SafeTransferLib.sol";
import {FixedPointMathLib} from "solady/utils/FixedPointMathLib.sol";
import {LibBit} from "solady/utils/LibBit.sol";
import {LibString} from "solady/utils/LibString.sol";
import {Base64} from "solady/utils/Base64.sol";
import {DateTimeLib} from "solady/utils/DateTimeLib.sol";
import {HeaderLib} from "./lib/HeaderLib.sol";

/// @title MomentPool: guess the moment
/// @notice "When will mainnet first produce a block with gasLimit >= threshold?"
///         Each ticket is an NFT that owns one beacon slot: the token id is the slot number, and the
///         guess is that slot's block time. A slot can only be bought once, so the NFT is the claim
///         on that exact block time (trade it if your slot gets hot). All ticket money goes into one
///         pot, and the slot closest to the real moment takes it (ties split).
///         The "not before deadline" ticket is the one shared option: those tokens use ids from
///         LATER_BASE up, and all of them share the pot if no 200M block comes before the deadline.
///
///         No oracle, no admin, no upgrades. The moment is proven from block headers, which are
///         checked against Ethereum's own block hashes (BLOCKHASH / EIP-2935).
///
///         Lifecycle:
///         1. Open. Anyone buys slots. A slot's time must be at least `minHorizon` after purchase and
///            before `deadline`. `buyLater` buys the shared "not before deadline" ticket.
///            The price doubles every `doublingPeriod`, rising smoothly every block, until `capTime`.
///            After that it stays at `maxPrice`.
///         2. Crossing. Anyone submits a header with gasLimit >= threshold, or calls `proveCrossingNow`
///            in a block whose own gas limit qualifies. Sales stop. Until someone finalizes (allowed
///            FINALIZATION_DELAY after the first proof), anyone can submit an *earlier* qualifying
///            header (earliest wins).
///         3. Finalized. target = min(crossing time, deadline). If no crossing is proven, the pool
///            finalizes at deadline + NO_PROOF_DELAY with target = deadline. Finalizing also
///            finds the winners on-chain: every bought slot is recorded in a two-level bitmap, so the
///            closest slot on each side of the target is found in a few dozen storage reads. Winners
///            are those slots (one, or two equally close) or, if they are closer, every "not before"
///            ticket. Nobody has to submit anything, so no winner can be missed or raced.
///         4. Claim. Each winning ticket's owner claims pot / winnerCount, right away. If no ticket
///            can win (none sold, or every one bought late), seeders take their jackpot back.
///
///         Late tickets: a ticket bought at or after the crossing block was bought when the moment
///         was already on chain. It can't win: finalize() skips it, and its money stays in the pot.
///         `voidLate` takes late slots out of the search beforehand, which only saves finalize() gas.
///
///         Tickets are plain ERC-721s, so any marketplace can trade them (the site uses Seaport).
///         Transfers stop once the result is all but known: from the first proof (or the deadline,
///         without one) until finalization nothing moves. After it, only an unclaimed winner moves,
///         and only by its owner directly: approvals and marketplace orders made before the result
///         are dead, so a stale cheap listing of the winner can't be filled. So once the crossing is
///         proven, nobody can sell a ticket that just lost, or a spent one. The contract can't know
///         the crossing before someone proves it: between the crossing block and its proof, tickets
///         still move.
contract MomentPool is ERC721, ReentrancyGuard {
    // ------------------------------------------------------------------ constants & config

    uint64 public constant FINALIZATION_DELAY = 24 hours; // < EIP-2935 window (8191 blocks, ~27h)
    // Without a proof, finalizing waits until deadline + NO_PROOF_DELAY: past the history window
    // (8191 blocks: ~27.4h on mainnet today, ~29h on Sepolia with ~6.6% empty slots), and first
    // proofs are refused from then on, so a late proof never races a finalization without one,
    // however many slots are empty.
    uint64 public constant NO_PROOF_DELAY = 30 hours;
    uint256 internal constant LN2_WAD = 693_147_180_559_945_309; // ln(2) * 1e18
    uint256 internal constant MAX_EXP_WAD = 130e18; // below expWad's overflow limit (~135.3e18)
    /// @notice Token ids at or above this are "not before deadline" tickets; below it, ids are slots.
    uint256 public constant LATER_BASE = 1 << 64;

    uint64 public immutable genesisTime; // beacon chain genesis: slot n starts at genesisTime + n * slotSeconds
    uint64 public immutable slotSeconds;
    uint256 public immutable threshold;
    uint64 public immutable startTime;
    uint64 public immutable deadline;
    uint64 public immutable minHorizon;
    uint64 public immutable doublingPeriod;
    uint256 public immutable basePrice;
    uint64 public immutable capTime; // the price stops rising here
    uint256 public immutable maxPrice; // the price at capTime
    uint256 internal immutable _firstSlot; // the slot at startTime: no guess can be earlier
    uint256 internal immutable _lastSlot; // the last slot before the deadline

    string private _name;
    string private _symbol;

    // ------------------------------------------------------------------ state

    uint256 public ticketsSold; // slots plus "not before" tickets
    uint256 public laterSold; // "not before" tickets
    mapping(address seeder => uint256) public seedOf;

    uint64 public crossingTime; // earliest proven qualifying block timestamp (0 = none yet)
    uint64 public crossingBlock;
    uint64 public finalizeAt; // set by the first proof
    bool public finalized;
    uint64 public target; // set at finalization

    // Every bought slot, as a two-level bitmap: bit (slot % 256) of word (slot / 256), and a summary
    // bit (word % 256) of group (word / 256) for every word with at least one slot in it. Voiding a
    // late slot clears its bit, and its word's summary bit with the word's last slot, so a summary
    // bit is set exactly when its word is non-zero.
    mapping(uint256 word => uint256) internal _slotBits;
    mapping(uint256 group => uint256) internal _wordBits;

    // The result, set at finalization.
    uint256 public bestDistance = type(uint256).max; // seconds between the winning guesses and the target
    uint64 public winningSlotBelow; // the closest bought slot at or before the target, if it wins
    uint64 public winningSlotAbove; // the closest bought slot after the target, if it wins
    bool public belowWins;
    bool public aboveWins;
    bool public laterWins; // every "not before" ticket bought before the target wins
    uint256 public laterCounted; // "not before" tickets bought before the target: ids LATER_BASE + 1 ..= + laterCounted
    uint256 public winnerCount;
    uint256 public payout; // per winning ticket, fixed by the first claim
    mapping(uint256 tokenId => bool) public claimed;

    // ------------------------------------------------------------------ events & errors

    event Bought(uint256 indexed tokenId, address indexed buyer, uint64 guess, uint256 price);
    event Seeded(address indexed seeder, uint256 amount);
    event SeedRefunded(address indexed seeder, address to, uint256 amount);
    event CrossingProven(uint256 indexed blockNumber, uint64 timestamp, uint256 gasLimit, address prover);
    event Finalized(uint64 target, bool reachedBeforeDeadline, uint256 distance, uint256 winnerCount);
    event Claimed(uint256 indexed tokenId, address indexed to, uint256 amount);
    event Voided(uint256 indexed tokenId);

    error BadConfig();
    error NoRecipient();
    error SalesClosed();
    error EmptyBatch();
    error GuessTooSoon();
    error GuessAfterDeadline();
    error SlotTaken(uint64 slot);
    error Underpaid();
    error AlreadyFinalized();
    error BelowThreshold();
    error BeforeStart();
    error AfterDeadline();
    error ProofWindowClosed();
    error NotEarlier();
    error NotFinalizable();
    error NotFinalized();
    error NoSuchTicket();
    error NotWinner();
    error NotOwner();
    error AlreadyClaimed();
    error NothingToRefund();
    error NoEther();
    error NotTransferable();
    error NoCrossing();
    error NotLate();

    struct Config {
        string name;
        string symbol;
        uint256 threshold; // e.g. 200_000_000
        uint64 startTime; // only blocks at/after this count; price doubling is measured from here
        uint64 deadline; // latest allowed guess, which is also the "not before" guess
        uint64 minHorizon; // e.g. 7 days
        uint64 doublingPeriod; // e.g. 7 days
        uint256 basePrice; // e.g. 0.0005 ether
        uint64 capTime; // e.g. 2027-01-30 00:00 UTC; must be between startTime and deadline
        uint64 genesisTime; // mainnet: 1606824023
        uint64 slotSeconds; // mainnet: 12
    }

    constructor(Config memory c) {
        if (c.threshold == 0 || c.basePrice == 0 || c.doublingPeriod == 0 || c.slotSeconds == 0) revert BadConfig();
        if (c.capTime < c.startTime || c.capTime > c.deadline) revert BadConfig();
        if (c.deadline <= c.startTime + c.minHorizon || c.genesisTime > c.startTime) revert BadConfig();
        // Late buys must stay far from the moment: at least a day, like the proof window.
        if (c.minHorizon < FINALIZATION_DELAY) revert BadConfig();
        // The deadline must not fall on a slot time. Block timestamps do, so a slot and the "not
        // before" tickets (guess = deadline) can never be equally close. Any midnight UTC qualifies.
        if ((c.deadline - c.genesisTime) % c.slotSeconds == 0) revert BadConfig();
        genesisTime = c.genesisTime;
        slotSeconds = c.slotSeconds;
        _name = c.name;
        _symbol = c.symbol;
        threshold = c.threshold;
        startTime = c.startTime;
        deadline = c.deadline;
        minHorizon = c.minHorizon;
        doublingPeriod = c.doublingPeriod;
        basePrice = c.basePrice;
        capTime = c.capTime;
        maxPrice = _priceAfter(c.basePrice, c.capTime - c.startTime, c.doublingPeriod);
        _firstSlot = (c.startTime - c.genesisTime) / c.slotSeconds;
        _lastSlot = (c.deadline - c.genesisTime + c.slotSeconds - 1) / c.slotSeconds - 1;
        // The winner search reads one summary word per 65,536 slots: keep finalize() far below the
        // block gas limit. At most 512 groups (~12 years of 12s slots).
        if ((_lastSlot >> 16) - (_firstSlot >> 16) >= 512) revert BadConfig();
    }

    // ------------------------------------------------------------------ 1. buying

    /// @notice Current ticket price: basePrice * 2^(elapsed / doublingPeriod), frozen at capTime.
    ///         It rises smoothly, a little every block, with no cliffs.
    function price() public view returns (uint256) {
        if (block.timestamp <= startTime) return basePrice;
        if (block.timestamp >= capTime) return maxPrice;
        return _priceAfter(basePrice, block.timestamp - startTime, doublingPeriod);
    }

    /// @dev base * 2^(elapsed / period), computed as base * e^(elapsed * ln2 / period).
    function _priceAfter(uint256 base, uint256 elapsed, uint256 period) internal pure returns (uint256) {
        uint256 x = elapsed * LN2_WAD / period;
        if (x > MAX_EXP_WAD) revert BadConfig(); // only reachable from a constructor with an absurd cap
        return FixedPointMathLib.mulWad(base, uint256(FixedPointMathLib.expWad(int256(x))));
    }

    /// @notice Whether anything can still be bought: started, no crossing yet, and a guess at least
    ///         `minHorizon` ahead still fits before the deadline.
    function salesOpen() public view returns (bool) {
        return
            crossingTime == 0 && !finalized && block.timestamp >= startTime && block.timestamp + minHorizon <= deadline;
    }

    /// @notice Block time of a beacon slot.
    function slotTime(uint64 slot) public view returns (uint256) {
        return uint256(genesisTime) + uint256(slot) * slotSeconds;
    }

    /// @notice Whether someone already owns this slot.
    function isTaken(uint64 slot) external view returns (bool) {
        return _exists(slot);
    }

    /// @notice Buys one slot. The price moves every block, so send a bit more than `price()`.
    ///         The excess is refunded. Reverts with SlotTaken if someone owns it already.
    function buy(uint64 slot) external payable nonReentrant returns (uint256 tokenId) {
        if (!salesOpen()) revert SalesClosed();
        uint256 p = price();
        if (msg.value < p) revert Underpaid();
        tokenId = _buySlot(slot, p);
        _refund(msg.value - p);
    }

    /// @notice Several slots at once, e.g. to cover a range. Slots someone already owns (or that
    ///         repeat in the list) are skipped and their price refunded, so one front-run slot can't
    ///         sink the batch. Any other bad slot reverts the whole call, as does a batch where every
    ///         slot is taken.
    function buyMany(uint64[] calldata slots) external payable nonReentrant returns (uint256 bought) {
        if (!salesOpen()) revert SalesClosed();
        if (slots.length == 0) revert EmptyBatch();
        uint256 p = price();
        if (msg.value < p * slots.length) revert Underpaid();
        for (uint256 i; i < slots.length; ++i) {
            if (_exists(slots[i])) continue;
            _buySlot(slots[i], p);
            ++bought;
        }
        if (bought == 0) revert SlotTaken(slots[0]);
        _refund(msg.value - p * bought);
    }

    /// @notice Buys a shared "not before deadline" ticket. It wins if no qualifying block comes
    ///         before the deadline (or, failing that, if it's the guess closest to the deadline).
    function buyLater() external payable nonReentrant returns (uint256 tokenId) {
        if (!salesOpen()) revert SalesClosed(); // which also means a guess minHorizon ahead still fits
        uint256 p = price();
        if (msg.value < p) revert Underpaid();
        tokenId = LATER_BASE + ++laterSold;
        ++ticketsSold;
        _mintAndSetExtraDataUnchecked(msg.sender, tokenId, uint96(block.timestamp)); // ids only go up
        emit Bought(tokenId, msg.sender, deadline, p);
        _refund(msg.value - p);
    }

    /// @notice Adds a jackpot to the pot. Refunded only if no ticket can win (none sold, or every
    ///         one bought late).
    function seed() external payable {
        if (finalized) revert AlreadyFinalized();
        seedOf[msg.sender] += msg.value;
        emit Seeded(msg.sender, msg.value);
    }

    function _buySlot(uint64 slot, uint256 p) internal returns (uint256 tokenId) {
        uint256 guess = slotTime(slot);
        if (guess < block.timestamp + minHorizon) revert GuessTooSoon();
        if (guess >= deadline) revert GuessAfterDeadline();
        tokenId = slot;
        if (_exists(tokenId)) revert SlotTaken(slot);
        ++ticketsSold;
        _markTaken(slot);
        // Not _safeMint: no receiver callback. The extra data records when it was bought (the slot
        // was checked to be free just above).
        _mintAndSetExtraDataUnchecked(msg.sender, tokenId, uint96(block.timestamp));
        emit Bought(tokenId, msg.sender, uint64(guess), p);
    }

    function _refund(uint256 excess) internal {
        if (excess != 0) SafeTransferLib.safeTransferETH(msg.sender, excess);
    }

    /// @notice When a ticket was bought (block timestamp), or 0 if it doesn't exist.
    function boughtAt(uint256 tokenId) public view returns (uint64) {
        return _exists(tokenId) ? uint64(_getExtraData(tokenId)) : 0;
    }

    function _clearTaken(uint256 slot) internal {
        uint256 w = slot >> 8;
        uint256 bits = _slotBits[w] & ~(uint256(1) << (slot & 255));
        _slotBits[w] = bits;
        if (bits == 0) _wordBits[w >> 8] &= ~(uint256(1) << (w & 255));
    }

    function _markTaken(uint256 slot) internal {
        uint256 w = slot >> 8;
        uint256 bits = _slotBits[w];
        if (bits == 0) _wordBits[w >> 8] |= uint256(1) << (w & 255);
        _slotBits[w] = bits | (uint256(1) << (slot & 255));
    }

    // ------------------------------------------------------------------ 2. proving the moment

    /// @notice Submits the RLP of a mainnet header with gasLimit >= threshold. The earliest proof wins.
    /// @dev The header must still be in the history window (~27h) when submitted.
    function proveCrossing(bytes calldata header) external {
        if (finalized) revert AlreadyFinalized();
        HeaderLib.Header memory h = HeaderLib.verify(header);
        _recordCrossing(h.number, h.timestamp, h.gasLimit);
    }

    /// @notice Records the current block as the crossing, if its own gas limit qualifies. Needs no
    ///         header, so it works inside the crossing block itself, whatever the header format.
    function proveCrossingNow() external {
        if (finalized) revert AlreadyFinalized();
        _recordCrossing(block.number, block.timestamp, block.gaslimit);
    }

    function _recordCrossing(uint256 number, uint256 timestamp, uint256 gasLimit) internal {
        if (gasLimit < threshold) revert BelowThreshold();
        if (timestamp < startTime) revert BeforeStart();
        // At or after the deadline the target is the deadline anyway; such a proof would only delay finalizing.
        if (timestamp >= deadline) revert AfterDeadline();
        if (crossingTime == 0) {
            // From here on the pool can finalize without a proof, so a first proof must not race that
            // (empty slots can stretch the history window past NO_PROOF_DELAY). Replacing an existing
            // proof with an earlier block is still fine: that pool finalizes at finalizeAt instead.
            if (block.timestamp >= uint256(deadline) + NO_PROOF_DELAY) revert ProofWindowClosed();
            finalizeAt = uint64(block.timestamp) + FINALIZATION_DELAY;
        } else if (timestamp >= crossingTime) {
            revert NotEarlier();
        }
        crossingTime = uint64(timestamp);
        crossingBlock = uint64(number);
        emit CrossingProven(number, uint64(timestamp), gasLimit, msg.sender);
    }

    /// @notice Whether a ticket was bought at or after the proven crossing block, when the moment was
    ///         already on chain. Late tickets can't win.
    function isLate(uint256 tokenId) public view returns (bool) {
        return crossingTime != 0 && _exists(tokenId) && _getExtraData(tokenId) >= crossingTime;
    }

    /// @notice Takes late slots (see `isLate`) out of the winner search. Optional: finalize() skips
    ///         late tickets anyway, but each late slot it meets above the target costs it gas, so a
    ///         pile of them is cleared here first. Anyone can call it until finalization.
    ///         "Not before" ids are ignored (finalize() counts the ones bought in time without help),
    ///         and so are slots already cleared; any other id must be a late slot, or the call
    ///         reverts. A void only clears the slot's bitmap bit: it creates no new storage, so it
    ///         stays cheap under any pricing of new state.
    function voidLate(uint256[] calldata tokenIds) external {
        if (crossingTime == 0) revert NoCrossing();
        if (finalized) revert AlreadyFinalized();
        for (uint256 i; i < tokenIds.length; ++i) {
            uint256 id = tokenIds[i];
            if (id >= LATER_BASE) continue;
            if (!_exists(id)) revert NoSuchTicket();
            if (_getExtraData(id) < crossingTime) revert NotLate();
            if (!_isMarked(id)) continue; // already out of the search
            _clearTaken(id);
            emit Voided(id);
        }
    }

    /// @notice Whether `voidLate` took this slot out of the winner search. Only late slots can be.
    ///         Whether a ticket can win at all is `isLate` (late tickets never win, voided or not).
    function voided(uint256 tokenId) public view returns (bool) {
        return tokenId < LATER_BASE && _exists(tokenId) && !_isMarked(tokenId);
    }

    /// @dev Every bought slot's bit is set at purchase; only `voidLate` clears it.
    function _isMarked(uint256 slot) internal view returns (bool) {
        return (_slotBits[slot >> 8] >> (slot & 255)) & 1 == 1;
    }

    // ------------------------------------------------------------------ 3. finalizing

    /// @notice Fixes the target and finds the winners. Anyone can call it once it's due.
    function finalize() external {
        if (finalized) revert AlreadyFinalized();
        if (crossingTime != 0) {
            if (block.timestamp < finalizeAt) revert NotFinalizable();
            target = crossingTime; // proofs at or after the deadline are rejected, so this is before it
        } else {
            if (block.timestamp < uint256(deadline) + NO_PROOF_DELAY) revert NotFinalizable();
            target = deadline;
        }
        finalized = true;
        _pickWinners(target);
        emit Finalized(target, crossingTime != 0, bestDistance, winnerCount);
    }

    /// @dev The closest bought slot on each side of `t`, and the "not before" tickets (guess = deadline).
    ///      Whichever is closest wins; equally close ones share.
    function _pickWinners(uint64 t) internal {
        uint256 none = type(uint256).max;
        uint256 s = (uint256(t) - genesisTime) / slotSeconds; // the last slot at or before t (t >= startTime >= genesis)
        (bool hasLo, uint256 lo) = _takenAtOrBefore(s);
        uint256 dLo = hasLo ? t - slotTime(uint64(lo)) : none;
        uint256 laterLive = _laterBoughtBefore(t);
        uint256 dLater = laterLive != 0 ? deadline - t : none;
        uint256 bound = dLo < dLater ? dLo : dLater; // the best answer without the slots above

        (bool hasHi, uint256 hi) = _takenAtOrAfter(s + 1);
        // Late slots can't win. Only slots after the target can be late (a guess is at least
        // minHorizon after its purchase), so skip them on that side. Once a slot is at least as far
        // as `bound`, every slot beyond it is farther still and can neither win nor tie: stop there,
        // so a pile of late slots only costs gas when nothing bought in time is closer.
        while (hasHi && _getExtraData(hi) >= t) {
            if (slotTime(uint64(hi)) - t >= bound) {
                hasHi = false;
                break;
            }
            (hasHi, hi) = _takenAtOrAfter(hi + 1);
        }
        uint256 dHi = hasHi ? slotTime(uint64(hi)) - t : none;
        uint256 best = dHi < bound ? dHi : bound;
        if (best == none) return; // no ticket can win (none sold, or all late): seeders take their money back

        uint256 count = 0;
        if (dLo == best) {
            belowWins = true;
            winningSlotBelow = uint64(lo);
            ++count;
        }
        if (dHi == best) {
            aboveWins = true;
            winningSlotAbove = uint64(hi);
            ++count;
        }
        if (dLater == best) {
            laterWins = true;
            laterCounted = laterLive;
            count += laterLive;
        }
        bestDistance = best;
        winnerCount = count;
    }

    /// @dev How many "not before" tickets were bought before `t`. Their ids are issued in purchase
    ///      order, so those are the first ones: binary search for the last of them.
    function _laterBoughtBefore(uint256 t) internal view returns (uint256 lo) {
        uint256 hi = laterSold;
        while (lo < hi) {
            uint256 mid = (lo + hi + 1) >> 1;
            if (_getExtraData(LATER_BASE + mid) < t) lo = mid;
            else hi = mid - 1;
        }
    }

    /// @dev The latest bought slot at or before `s`. Walks the summary bits, so it costs at most a
    ///      few dozen storage reads however far away that slot is.
    function _takenAtOrBefore(uint256 s) internal view returns (bool, uint256) {
        uint256 w = s >> 8;
        uint256 bits = _slotBits[w] & _upTo(s & 255);
        if (bits == 0) {
            uint256 g = w >> 8;
            uint256 words = _wordBits[g] & _below(w & 255);
            uint256 lowest = _firstSlot >> 16;
            while (words == 0) {
                if (g <= lowest) return (false, 0);
                words = _wordBits[--g];
            }
            w = (g << 8) | LibBit.fls(words);
            bits = _slotBits[w];
        }
        return (true, (w << 8) | LibBit.fls(bits));
    }

    /// @dev The earliest bought slot at or after `s`.
    function _takenAtOrAfter(uint256 s) internal view returns (bool, uint256) {
        uint256 w = s >> 8;
        uint256 bits = _slotBits[w] & ~_below(s & 255);
        if (bits == 0) {
            uint256 g = w >> 8;
            uint256 words = _wordBits[g] & ~_upTo(w & 255);
            uint256 highest = _lastSlot >> 16;
            while (words == 0) {
                if (g >= highest) return (false, 0);
                words = _wordBits[++g];
            }
            w = (g << 8) | LibBit.ffs(words);
            bits = _slotBits[w];
        }
        return (true, (w << 8) | LibBit.ffs(bits));
    }

    /// @dev Bits 0..i.
    function _upTo(uint256 i) internal pure returns (uint256) {
        return i == 255 ? type(uint256).max : (uint256(1) << (i + 1)) - 1;
    }

    /// @dev Bits 0..i-1.
    function _below(uint256 i) internal pure returns (uint256) {
        return (uint256(1) << i) - 1;
    }

    // ------------------------------------------------------------------ 4. the result

    /// @notice A ticket's guess: its slot's block time, or the deadline for "not before" tickets (0 if none).
    function guessOf(uint256 tokenId) public view returns (uint64) {
        if (!_exists(tokenId)) return 0;
        return tokenId >= LATER_BASE ? deadline : uint64(slotTime(uint64(tokenId)));
    }

    /// @notice Seconds between a ticket's guess and the target (after finalization).
    function distance(uint256 tokenId) public view returns (uint256) {
        if (!finalized) revert NotFinalized();
        uint64 g = guessOf(tokenId);
        if (g == 0) revert NoSuchTicket();
        return g > target ? g - target : target - g;
    }

    /// @notice Whether a ticket is one of the winners (after finalization).
    function isWinner(uint256 tokenId) public view returns (bool) {
        if (!finalized || !_exists(tokenId)) return false; // the winners found are never late
        if (tokenId >= LATER_BASE) return laterWins && tokenId - LATER_BASE <= laterCounted;
        return (belowWins && tokenId == winningSlotBelow) || (aboveWins && tokenId == winningSlotAbove);
    }

    // ------------------------------------------------------------------ 5. claiming

    /// @notice Pays a winning ticket's owner their share. Shares are fixed by the first claim.
    function claim(uint256 tokenId) external nonReentrant {
        if (!finalized) revert NotFinalized();
        if (!isWinner(tokenId)) revert NotWinner();
        if (ownerOf(tokenId) != msg.sender) revert NotOwner();
        if (claimed[tokenId]) revert AlreadyClaimed();
        claimed[tokenId] = true;
        uint256 amount = payout;
        if (amount == 0) amount = payout = address(this).balance / winnerCount;
        SafeTransferLib.safeTransferETH(msg.sender, amount);
        emit Claimed(tokenId, msg.sender, amount);
    }

    /// @notice If the pool finalizes with no ticket that can win (none sold, or every one bought
    ///         late), seeders get their jackpot back. Late tickets' money stays in the contract.
    ///         The caller's own seed is paid to `to`, so a seeder that can't receive ETH (a contract
    ///         without a receive function) can still get it out.
    function refundSeed(address payable to) external nonReentrant {
        if (to == address(0)) revert NoRecipient();
        if (!finalized) revert NotFinalized();
        uint256 amount = seedOf[msg.sender];
        if (winnerCount != 0 || amount == 0) revert NothingToRefund();
        seedOf[msg.sender] = 0;
        SafeTransferLib.safeTransferETH(to, amount);
        emit SeedRefunded(msg.sender, to, amount);
    }

    // ------------------------------------------------------------------ ERC721: no ETH through the side door

    // Solady makes these payable. ETH sent with them would skip seed() and, after the first claim,
    // be stuck for good, so they refuse it.

    function approve(address account, uint256 id) public payable override {
        if (msg.value != 0) revert NoEther();
        super.approve(account, id);
    }

    function transferFrom(address from, address to, uint256 id) public payable override {
        if (msg.value != 0) revert NoEther();
        super.transferFrom(from, to, id);
    }

    /// @notice Whether a ticket can change hands right now (see `_beforeTokenTransfer`).
    function transferable(uint256 tokenId) public view returns (bool) {
        if (finalized) return isWinner(tokenId) && !claimed[tokenId];
        return _exists(tokenId) && crossingTime == 0 && block.timestamp < deadline;
    }

    /// @dev Every transfer passes here (Solady calls it from all transfer paths). Before the result
    ///      is known, tickets move freely. From the first proof (or the deadline, without one) until
    ///      finalization nothing moves: the result is all but known, and a ticket that just lost
    ///      shouldn't be sold into a stale offer. After finalization only unclaimed winners move, and
    ///      only by their owner directly: approvals and marketplace orders were all made before the
    ///      result, so a stale cheap listing of a winner must not be fillable.
    function _beforeTokenTransfer(address from, address, uint256 id) internal view override {
        if (from == address(0)) return; // minting
        if (!transferable(id)) revert NotTransferable();
        if (finalized && msg.sender != from) revert NotTransferable();
    }

    function safeTransferFrom(address from, address to, uint256 id) public payable override {
        if (msg.value != 0) revert NoEther();
        super.safeTransferFrom(from, to, id);
    }

    function safeTransferFrom(address from, address to, uint256 id, bytes calldata data) public payable override {
        if (msg.value != 0) revert NoEther();
        super.safeTransferFrom(from, to, id, data);
    }

    // ------------------------------------------------------------------ metadata

    function name() public view override returns (string memory) {
        return _name;
    }

    function symbol() public view override returns (string memory) {
        return _symbol;
    }

    function tokenURI(uint256 tokenId) public view override returns (string memory) {
        uint64 g = guessOf(tokenId);
        if (g == 0) revert TokenDoesNotExist();
        bool later = tokenId >= LATER_BASE;
        string memory goal = threshold % 1e6 == 0
            ? string.concat(LibString.toString(threshold / 1e6), "M")
            : LibString.toString(threshold);
        // Slot tickets are named by their slot; "not before" tickets by their number.
        string memory label = later
            ? string.concat("not before #", LibString.toString(tokenId - LATER_BASE))
            : string.concat("slot ", LibString.toString(tokenId));
        // Shown so a buyer can see whether a ticket was voided, or a winning ticket's share paid out.
        string memory status = isLate(tokenId)
            ? "void: bought after the moment"
            : !finalized
                ? "in play"
                : !isWinner(tokenId) ? "not a winner" : claimed[tokenId] ? "winner, claimed" : "winner, unclaimed";

        string memory svg = string.concat(
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400">',
            '<rect width="400" height="400" fill="#0d1117"/>',
            '<g font-family="monospace" fill="#e6edf3">',
            '<text x="28" y="60" font-size="15" fill="#8b949e">GAS LIMIT &#8805; ',
            goal,
            "</text>",
            '<text x="28" y="96" font-size="15" fill="#8b949e">',
            later ? "not before" : "first block at",
            "</text>",
            '<text x="28" y="210" font-size="25">',
            _formatTime(g),
            "</text>",
            '<text x="28" y="300" font-size="15" fill="#e3b341">',
            finalized || isLate(tokenId) ? status : "",
            "</text>",
            '<text x="28" y="372" font-size="14" fill="#8b949e">',
            label,
            "</text></g></svg>"
        );

        string memory json = string.concat(
            '{"name":"',
            LibString.escapeJSON(_name),
            " ",
            label,
            '","description":"A guess for when Ethereum mainnet first produces a block with gas limit >= ',
            LibString.toString(threshold),
            '. Closest guess takes the pot.","image":"data:image/svg+xml;base64,',
            Base64.encode(bytes(svg)),
            '","attributes":[{"trait_type":"guess","display_type":"date","value":',
            LibString.toString(g),
            '},{"trait_type":"bought","display_type":"date","value":',
            LibString.toString(boughtAt(tokenId)),
            '},{"trait_type":"status","value":"',
            status,
            '"}]}'
        );
        return string.concat("data:application/json;base64,", Base64.encode(bytes(json)));
    }

    /// @dev "2027-02-11 14:00:11 UTC". Seconds matter: blocks land every 12s.
    function _formatTime(uint256 ts) internal pure returns (string memory) {
        (uint256 y, uint256 mo, uint256 d, uint256 h, uint256 mi, uint256 s) = DateTimeLib.timestampToDateTime(ts);
        return string.concat(
            LibString.toString(y), "-", _pad2(mo), "-", _pad2(d), " ", _pad2(h), ":", _pad2(mi), ":", _pad2(s), " UTC"
        );
    }

    function _pad2(uint256 v) internal pure returns (string memory) {
        return v < 10 ? string.concat("0", LibString.toString(v)) : LibString.toString(v);
    }
}
