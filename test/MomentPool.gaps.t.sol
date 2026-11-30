// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {LibString} from "solady/utils/LibString.sol";
import {Base64} from "solady/utils/Base64.sol";
import {MomentPool} from "../src/MomentPool.sol";
import {HeaderLib} from "../src/lib/HeaderLib.sol";
import {HeaderHarness} from "./HeaderLib.t.sol";
import {HeaderBuilder, MockHistory} from "./utils/HeaderUtils.sol";
import {PoolFixture} from "./utils/PoolFixture.sol";

/// A history contract that answers with the hash followed by junk (64 bytes).
contract LongHistory {
    bytes32 public h;

    function set(bytes32 x) external {
        h = x;
    }

    fallback(bytes calldata) external returns (bytes memory) {
        return abi.encode(h, h);
    }
}

/// A history contract that answers successfully with nothing.
contract EmptyHistory {
    fallback(bytes calldata) external returns (bytes memory) {
        return "";
    }
}

/// Exposes the bitmap search, so it can be checked against brute force on dense, hand-placed slots.
contract BitmapHarness is MomentPool {
    constructor(Config memory c) MomentPool(c) {}

    function mark(uint256 slot) external {
        _markTaken(slot);
    }

    function clear(uint256 slot) external {
        _clearTaken(slot);
    }

    function atOrBefore(uint256 s) external view returns (bool, uint256) {
        return _takenAtOrBefore(s);
    }

    function atOrAfter(uint256 s) external view returns (bool, uint256) {
        return _takenAtOrAfter(s);
    }
}

/// Tests added after mutation testing (forge test --mutate): each pins behaviour that a surviving
/// mutant showed no other test would notice if it broke.
contract MomentPoolGapsTest is PoolFixture {
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address carol = makeAddr("carol");

    function setUp() public {
        _deploy();
    }

    // ------------------------------------------------------------------ the bitmap search

    /// Nearest marked slot at or before / at or after any query, against brute force, with slots
    /// packed around 256-slot word edges (where `s & 255`-style bugs live), some of them cleared.
    function testFuzz_bitmapSearchMatchesBruteForce(uint256 seed, uint16[12] memory offsets, uint8 clearMask, uint16 q)
        public
    {
        BitmapHarness h = new BitmapHarness(_config());
        uint256 base = (((T0 - GENESIS) / SLOT + 3000) >> 8) << 8; // a word start well inside the season
        bool[1024] memory on;
        for (uint256 i; i < offsets.length; ++i) {
            uint256 off = uint256(offsets[i]) % 1024;
            if (!on[off]) {
                h.mark(base + off);
                on[off] = true;
            }
        }
        for (uint256 i; i < offsets.length; ++i) {
            uint256 off = uint256(offsets[i]) % 1024;
            if ((clearMask >> (i % 8)) & 1 == 1 && on[off]) {
                h.clear(base + off);
                on[off] = false;
            }
        }
        uint256 qOff = (uint256(q) + seed % 1024) % 1024;
        (bool hasLo, uint256 lo) = h.atOrBefore(base + qOff);
        (bool hasHi, uint256 hi) = h.atOrAfter(base + qOff);
        bool wantLo;
        uint256 lo_;
        for (uint256 i = qOff + 1; i > 0; --i) {
            if (on[i - 1]) {
                (wantLo, lo_) = (true, base + i - 1);
                break;
            }
        }
        bool wantHi;
        uint256 hi_;
        for (uint256 i = qOff; i < 1024; ++i) {
            if (on[i]) {
                (wantHi, hi_) = (true, base + i);
                break;
            }
        }
        assertEq(hasLo, wantLo, "at or before: found");
        if (wantLo) assertEq(lo, lo_, "at or before: slot");
        assertEq(hasHi, wantHi, "at or after: found");
        if (wantHi) assertEq(hi, hi_, "at or after: slot");
    }

    /// Voiding a late slot must not take an in-time neighbour in the same word with it.
    function test_voidKeepsANeighbourInTheSameWord() public {
        uint256 honest = _buy(alice, CROSSING + 10 days);
        vm.warp(CROSSING + 12);
        uint256 late = _buy(bob, CROSSING + 10 days + 12); // the next slot, same 256-slot word
        vm.warp(CROSSING + 1 hours);
        _prove(200_000_000, CROSSING);
        uint256[] memory ids = new uint256[](1);
        ids[0] = late;
        pool.voidLate(ids);
        assertTrue(pool.voided(late));
        assertFalse(pool.voided(honest));
        vm.warp(block.timestamp + 24 hours);
        pool.finalize();
        assertTrue(pool.isWinner(honest));
        assertEq(pool.winnerCount(), 1);
    }

    /// `voided` reads exactly the slot's own bit, whatever its neighbours hold.
    function test_voidedReadsOnlyItsOwnBit() public {
        vm.warp(CROSSING + 12);
        uint256 a = _buy(bob, CROSSING + 10 days);
        uint256 b = _buy(bob, CROSSING + 10 days + 12);
        vm.warp(CROSSING + 1 hours);
        _prove(200_000_000, CROSSING);
        uint256[] memory ids = new uint256[](1);
        ids[0] = a; // the lower one, with a marked neighbour above it
        pool.voidLate(ids);
        assertTrue(pool.voided(a));
        assertFalse(pool.voided(b));
        ids[0] = b;
        pool.voidLate(ids);
        assertTrue(pool.voided(b));
    }

    // ------------------------------------------------------------------ the "not before" binary search

    /// Every split of up to 6 "not before" tickets into bought-in-time and late is counted exactly.
    function test_laterCountEverySplit() public {
        for (uint256 n = 1; n <= 6; ++n) {
            for (uint256 k; k <= n; ++k) {
                _deploy();
                vm.warp(T0 + 1 days);
                uint256[] memory l = new uint256[](n);
                for (uint256 i; i < k; ++i) {
                    l[i] = _buyLater(alice);
                }
                vm.warp(CROSSING + 12);
                for (uint256 i = k; i < n; ++i) {
                    l[i] = _buyLater(bob);
                }
                vm.warp(CROSSING + 1 hours);
                _prove(200_000_000, CROSSING);
                vm.warp(block.timestamp + 24 hours);
                pool.finalize();
                assertEq(pool.winnerCount(), k, "winners");
                if (k != 0) assertEq(pool.laterCounted(), k, "counted");
                for (uint256 i; i < n; ++i) {
                    assertEq(pool.isWinner(l[i]), i < k, "winner flag");
                }
            }
        }
    }

    // ------------------------------------------------------------------ timing

    /// A block at exactly startTime counts; a first proof long after deadline + NO_PROOF_DELAY doesn't.
    function test_proofBoundaries() public {
        vm.warp(T0 + 1 hours);
        _prove(200_000_000, T0);
        assertEq(pool.crossingTime(), T0);

        _deploy();
        vm.warp(DEADLINE + 31 hours);
        bytes memory h = _header(200_000_000, DEADLINE - 2 hours);
        vm.expectRevert(MomentPool.ProofWindowClosed.selector);
        pool.proveCrossing(h);
    }

    /// Finalizing works any time after it's due, not just at the exact second, and the event says
    /// whether 200M was reached.
    function test_finalizeAnyTimeAfterItIsDue() public {
        _buy(alice, CROSSING);
        vm.warp(CROSSING + 1 hours);
        _prove(200_000_000, CROSSING);
        vm.warp(pool.finalizeAt() + 5 days);
        vm.expectEmit(false, false, false, true, address(pool));
        emit MomentPool.Finalized(CROSSING, true, 0, 1);
        pool.finalize();

        _deploy();
        _buyLater(alice);
        vm.warp(DEADLINE + 40 hours);
        vm.expectEmit(false, false, false, true, address(pool));
        emit MomentPool.Finalized(DEADLINE, false, 0, 1);
        pool.finalize();
    }

    // ------------------------------------------------------------------ money

    function test_seedTwiceRefundsTheSum() public {
        vm.deal(alice, 3 ether);
        vm.startPrank(alice);
        pool.seed{value: 1 ether}();
        pool.seed{value: 2 ether}();
        vm.stopPrank();
        assertEq(pool.seedOf(alice), 3 ether);
        vm.warp(DEADLINE + 30 hours);
        pool.finalize();
        vm.prank(alice);
        pool.refundSeed(payable(alice));
        assertEq(alice.balance, 3 ether);
    }

    /// Only the owner claims, whether a stranger's address sorts below or above the owner's.
    function test_claimByAnyNonOwnerReverts() public {
        uint256 a = _buy(alice, CROSSING);
        _settle(CROSSING);
        address[2] memory strangers = [address(1), address(type(uint160).max)];
        for (uint256 i; i < 2; ++i) {
            vm.prank(strangers[i]);
            vm.expectRevert(MomentPool.NotOwner.selector);
            pool.claim(a);
        }
    }

    /// buyMany wants the full price of every slot up front, even if some turn out taken.
    function test_buyManyUnderpaidReverts() public {
        _buy(carol, CROSSING + 20 days);
        uint64[] memory slots = new uint64[](3);
        slots[0] = slotAt(CROSSING + 10 days);
        slots[1] = slotAt(CROSSING + 11 days);
        slots[2] = slotAt(CROSSING + 20 days); // taken
        uint256 p = pool.price();
        vm.deal(alice, 3 * p);
        vm.prank(alice);
        vm.expectRevert(MomentPool.Underpaid.selector);
        pool.buyMany{value: 2 * p}(slots);
        vm.prank(alice);
        vm.expectRevert(MomentPool.Underpaid.selector);
        pool.buyMany{value: 3 * p - 1}(slots);
    }

    function test_safeTransferFromRefusesEther() public {
        uint256 a = _buy(alice, CROSSING);
        vm.deal(alice, 1 ether);
        vm.startPrank(alice);
        vm.expectRevert(MomentPool.NoEther.selector);
        pool.safeTransferFrom{value: 1}(alice, bob, a);
        vm.expectRevert(MomentPool.NoEther.selector);
        pool.safeTransferFrom{value: 1}(alice, bob, a, "");
        vm.stopPrank();
    }

    /// A pricing config past expWad's safe range is refused.
    function test_constructorRefusesAnAbsurdPriceCurve() public {
        MomentPool.Config memory c = _config();
        c.doublingPeriod = 1 days;
        c.capTime = T0 + 190 days; // 190 doublings: past MAX_EXP_WAD
        vm.expectRevert(MomentPool.BadConfig.selector);
        new MomentPool(c);
        c.capTime = T0 + 140 days; // 140 doublings: fine (0.0005 ETH * 2^140 still fits)
        new MomentPool(c);
    }

    // ------------------------------------------------------------------ the transfer rule

    function test_claimedWinnerCantMove() public {
        uint256 a = _buy(alice, CROSSING);
        _settle(CROSSING);
        vm.prank(alice);
        pool.claim(a);
        assertFalse(pool.transferable(a));
        vm.prank(alice);
        vm.expectRevert(MomentPool.NotTransferable.selector);
        pool.transferFrom(alice, bob, a);
    }

    /// Frozen past the deadline, both with a proof not yet finalized and without any proof.
    function test_frozenAfterTheDeadline() public {
        uint256 a = _buy(alice, DEADLINE - 9 days);
        vm.warp(DEADLINE - 1 hours);
        _prove(200_000_000, DEADLINE - 2 hours);
        vm.warp(DEADLINE + 1 hours); // before finalizeAt
        assertFalse(pool.transferable(a));
        vm.prank(alice);
        vm.expectRevert(MomentPool.NotTransferable.selector);
        pool.transferFrom(alice, bob, a);

        _deploy();
        uint256 b = _buy(alice, DEADLINE - 9 days);
        vm.warp(DEADLINE + 1 hours); // no proof, not finalized
        assertFalse(pool.transferable(b));
        vm.prank(alice);
        vm.expectRevert(MomentPool.NotTransferable.selector);
        pool.transferFrom(alice, bob, b);
    }

    // ------------------------------------------------------------------ views on ids that don't exist

    function test_viewsOnMissingTickets() public {
        uint256 l = _buyLater(alice);
        vm.warp(CROSSING + 1 hours);
        _prove(200_000_000, CROSSING);
        assertFalse(pool.isLate(12345));
        assertFalse(pool.voided(12345));
        assertFalse(pool.voided(pool.LATER_BASE()));
        vm.warp(block.timestamp + 24 hours);
        pool.finalize();
        assertTrue(pool.isWinner(l));
        assertFalse(pool.isWinner(pool.LATER_BASE()));
        assertFalse(pool.isWinner(12345));
        vm.expectRevert(MomentPool.NoSuchTicket.selector);
        pool.distance(12345);
    }

    // ------------------------------------------------------------------ constructor checks, one at a time

    function _rejects(MomentPool.Config memory c) internal {
        vm.expectRevert(MomentPool.BadConfig.selector);
        new MomentPool(c);
    }

    function test_constructorChecksEachConditionOnItsOwn() public {
        MomentPool.Config memory c;
        c = _config();
        c.threshold = 0;
        _rejects(c);
        c = _config();
        c.basePrice = 0;
        _rejects(c);
        c = _config();
        c.doublingPeriod = 0;
        _rejects(c);
        c = _config();
        c.slotSeconds = 0;
        _rejects(c);
        c = _config();
        c.capTime = c.startTime - 1;
        _rejects(c);
        c = _config();
        c.capTime = c.deadline + 1;
        _rejects(c);
        // The deadline must leave a whole minHorizon after the start (these stay off the slot grid).
        c = _config();
        c.capTime = c.startTime;
        c.deadline = c.startTime + c.minHorizon;
        _rejects(c);
        c = _config();
        c.capTime = c.startTime;
        c.deadline = c.startTime + c.minHorizon - 1 hours;
        _rejects(c);
        c = _config();
        c.genesisTime = c.startTime + 12;
        _rejects(c);
        c = _config();
        c.minHorizon = 24 hours - 1;
        _rejects(c);
        c = _config(); // far past 512 summary groups
        uint256 firstGroup = ((c.startTime - GENESIS) / SLOT) >> 16;
        c.deadline = uint64(GENESIS + ((firstGroup + 600) << 16) * SLOT + 1);
        _rejects(c);
    }

    function test_constructorAcceptsEachBoundary() public {
        MomentPool.Config memory c;
        c = _config();
        c.capTime = c.startTime;
        new MomentPool(c);
        c = _config();
        c.capTime = c.deadline;
        new MomentPool(c);
        c = _config();
        c.minHorizon = 24 hours;
        new MomentPool(c);
        c = _config();
        c.genesisTime = c.startTime;
        c.deadline = DEADLINE + 1;
        new MomentPool(c);
    }

    // ------------------------------------------------------------------ HeaderLib.canonicalHash edges

    function _canonicalHeader(uint256 number) internal returns (bytes memory h) {
        h = HeaderBuilder.build(number, 200_000_000, T0, 1 gwei, 1);
        MockHistory(HeaderLib.HISTORY).set(number, keccak256(h));
    }

    function test_headerOfTheCurrentOrAFutureBlockIsRefused() public {
        HeaderHarness hh = new HeaderHarness();
        bytes memory cur = _canonicalHeader(block.number);
        vm.expectRevert(HeaderLib.OutOfWindow.selector);
        hh.verify(cur);
        bytes memory fut = _canonicalHeader(block.number + 5);
        vm.expectRevert(HeaderLib.OutOfWindow.selector);
        hh.verify(fut);
    }

    /// Within 256 blocks BLOCKHASH answers, with no help from the history contract.
    function test_recentHeaderVerifiesThroughBlockhash() public {
        HeaderHarness hh = new HeaderHarness();
        uint256 n = block.number - 10;
        bytes memory h = HeaderBuilder.build(n, 200_000_000, T0, 1 gwei, 1);
        vm.setBlockhash(n, keccak256(h)); // MockHistory knows nothing about it
        assertEq(hh.verify(h).number, n);
    }

    /// A history contract answering with the wrong length is refused, whether longer or empty.
    function test_historyAnswersOfTheWrongLengthAreRefused() public {
        HeaderHarness hh = new HeaderHarness();
        uint256 n = block.number - 1000;
        bytes memory h = HeaderBuilder.build(n, 200_000_000, T0, 1 gwei, 1);
        LongHistory lh = new LongHistory();
        vm.etch(HeaderLib.HISTORY, address(lh).code);
        LongHistory(HeaderLib.HISTORY).set(keccak256(h));
        vm.expectRevert(HeaderLib.OutOfWindow.selector);
        hh.verify(h);
        vm.etch(HeaderLib.HISTORY, address(new EmptyHistory()).code);
        vm.expectRevert(HeaderLib.OutOfWindow.selector);
        hh.verify(h);
    }

    // ------------------------------------------------------------------ metadata

    /// The guess is printed with every field zero-padded, and the JSON carries exact attributes.
    function test_tokenURIExactFields() public {
        // 2027-02-03 04:05:11 UTC: single-digit month, day, hour and minute.
        uint256 id = _buy(alice, 1_801_627_511);
        string memory json = string(Base64.decode(LibString.slice(pool.tokenURI(id), 29)));
        assertTrue(LibString.contains(json, string.concat('"name":"wen 200M? slot ', LibString.toString(id), '"')));
        assertTrue(
            LibString.contains(
                json,
                '"description":"A guess for when Ethereum mainnet first produces a block with gas limit >= 200000000. Closest guess takes the pot."'
            )
        );
        assertTrue(LibString.contains(json, '{"trait_type":"guess","display_type":"date","value":1801627511}'));
        assertTrue(
            LibString.contains(
                json,
                string.concat(
                    '{"trait_type":"bought","display_type":"date","value":', LibString.toString(block.timestamp), "}"
                )
            )
        );
        assertTrue(LibString.contains(json, '{"trait_type":"status","value":"in play"}]}'));
        string memory b64 =
            LibString.slice(json, LibString.indexOf(json, "base64,") + 7, LibString.indexOf(json, '","attributes"'));
        string memory svg = string(Base64.decode(b64));
        assertTrue(LibString.contains(svg, ">2027-02-03 04:05:11 UTC</text>"));
        assertTrue(LibString.contains(svg, "GAS LIMIT &#8805; 200M</text>"));
        assertTrue(LibString.contains(svg, ">first block at</text>"));
        assertTrue(LibString.contains(svg, string.concat(">slot ", LibString.toString(id), "</text>")));
    }

    function _svg(uint256 id) internal view returns (string memory) {
        string memory json = string(Base64.decode(LibString.slice(pool.tokenURI(id), 29)));
        string memory b64 =
            LibString.slice(json, LibString.indexOf(json, "base64,") + 7, LibString.indexOf(json, '","attributes"'));
        return string(Base64.decode(b64));
    }

    /// "Not before" tickets are named and drawn as such; 10s print as "10" (not "010").
    function test_tokenURILaterTicketAndTens() public {
        uint256 l = _buyLater(alice);
        string memory json = string(Base64.decode(LibString.slice(pool.tokenURI(l), 29)));
        assertTrue(LibString.contains(json, '"name":"wen 200M? not before #1"'));
        assertTrue(LibString.contains(_svg(l), ">not before</text>"));
        assertTrue(LibString.contains(_svg(l), ">2027-08-31 00:00:00 UTC</text>"));
        uint256 t = _buy(alice, 1_804_673_411); // 2027-03-10 10:10:11 UTC
        assertTrue(LibString.contains(_svg(t), ">2027-03-10 10:10:11 UTC</text>"));
    }

    /// The SVG shows a status only once it means something: after finalizing, or once a ticket is late.
    function test_tokenURISvgStatusShowsWhenItMatters() public {
        uint256 a = _buy(alice, CROSSING);
        assertFalse(LibString.contains(_svg(a), "in play"));
        vm.warp(CROSSING + 12);
        uint256 late = _buy(bob, CROSSING + 8 days);
        vm.warp(CROSSING + 1 hours);
        _prove(200_000_000, CROSSING);
        assertTrue(LibString.contains(_svg(late), "void: bought after the moment"));
        vm.warp(block.timestamp + 24 hours);
        pool.finalize();
        assertTrue(LibString.contains(_svg(a), "winner, unclaimed"));
        assertTrue(LibString.contains(_svg(late), "void: bought after the moment"));
    }

    /// A threshold that isn't whole millions is printed in full.
    function test_tokenURIOddThreshold() public {
        MomentPool.Config memory c = _config();
        c.threshold = 60_500_000;
        pool = new MomentPool(c);
        uint256 a = _buy(alice, CROSSING);
        assertTrue(LibString.contains(_svg(a), "GAS LIMIT &#8805; 60500000</text>"));
    }

    function test_isLateFalseForMissingTicketsBeforeAnyProof() public view {
        assertFalse(pool.isLate(12345));
        assertFalse(pool.isLate(pool.LATER_BASE() + 1));
    }
}
