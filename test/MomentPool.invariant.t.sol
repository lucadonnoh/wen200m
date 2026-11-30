// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {StdInvariant} from "forge-std/StdInvariant.sol";
import {Test} from "forge-std/Test.sol";
import {MomentPool} from "../src/MomentPool.sol";
import {HeaderLib} from "../src/lib/HeaderLib.sol";
import {HeaderBuilder, MockHistory} from "./utils/HeaderUtils.sol";
import {PoolFixture} from "./utils/PoolFixture.sol";

/// Drives the pool through random sequences of slot buys, "not before" buys, seeds, time jumps,
/// proofs, finalization, claims and transfers, and tracks the money that moved.
contract Handler is Test {
    uint64 constant GENESIS = 1_606_824_023;
    uint64 constant SLOT = 12;

    MomentPool immutable pool;
    uint256 nextBlock = 500_000;
    address[4] actors = [address(0xA11CE), address(0xB0B), address(0xCA401), address(0xDA7E)];

    uint256[] public ids; // every minted ticket
    uint256 public ghostIn; // ticket money + seeds that stayed in the pool
    uint256 public ghostOut; // paid to winners and seeders
    uint256 public claims;
    uint64 public lastCrossing;
    bool public crossingMovedLater;
    bool public slotSoldTwice;
    uint256 public takenAttempts; // buys aimed at an owned slot (should all revert)
    uint256 public lastPrice;
    bool public priceDecreased;
    bool public deadTicketMoved; // a ticket moved when the rule says it can't
    bool public earlyTicketVoided; // a ticket bought before the crossing got voided
    bool public lateTicketNotVoidable; // a late ticket couldn't be voided in the window
    uint256 public voids;
    bool public liveTicketStuck; // a ticket that should move couldn't

    constructor(MomentPool p) {
        pool = p;
        lastPrice = p.price();
    }

    function idCount() external view returns (uint256) {
        return ids.length;
    }

    function _tick(uint256 secs) internal {
        vm.warp(block.timestamp + secs);
        vm.roll(block.number + 1 + secs / 12);
        uint256 p = pool.price();
        if (p < lastPrice) priceDecreased = true;
        lastPrice = p;
    }

    function warp(uint256 secs) external {
        _tick(bound(secs, 1 minutes, 45 days));
    }

    function buy(uint256 actorSeed, uint256 offsetSeed, uint256 extra) external {
        if (!pool.salesOpen()) return;
        address who = actors[actorSeed % actors.length];
        // Coarse offsets (whole hours), so buyers collide on slots and ties happen.
        uint256 g = block.timestamp + pool.minHorizon() + (offsetSeed % 1500) * 1 hours;
        uint64 slot = uint64((g - GENESIS + SLOT - 1) / SLOT);
        if (pool.slotTime(slot) >= pool.deadline()) return;
        bool taken = pool.isTaken(slot);
        if (taken) ++takenAttempts;
        uint256 p = pool.price();
        extra = bound(extra, 0, 1 ether);
        vm.deal(who, p + extra);
        vm.prank(who);
        try pool.buy{value: p + extra}(slot) returns (uint256 id) {
            if (taken) slotSoldTwice = true;
            ids.push(id);
            ghostIn += p;
            assertEq(who.balance, extra, "overpayment not refunded");
        } catch {
            vm.deal(who, 0);
        }
    }

    function buyLater(uint256 actorSeed) external {
        if (!pool.salesOpen() || block.timestamp + pool.minHorizon() > pool.deadline()) return;
        address who = actors[actorSeed % actors.length];
        uint256 p = pool.price();
        vm.deal(who, p);
        vm.prank(who);
        ids.push(pool.buyLater{value: p}());
        ghostIn += p;
    }

    function seed(uint256 actorSeed, uint256 amount) external {
        if (pool.finalized()) return;
        address who = actors[actorSeed % actors.length];
        amount = bound(amount, 0, 1 ether);
        vm.deal(who, amount);
        vm.prank(who);
        pool.seed{value: amount}();
        ghostIn += amount;
    }

    /// A header proof of a random past block, or (one time in four) `proveCrossingNow` on the
    /// current block: forge's block gas limit is above 200M, so it always qualifies.
    function prove(uint256 tsSeed) external {
        if (pool.finalized() || block.timestamp <= pool.startTime()) return;
        uint64 ts = uint64(bound(tsSeed, pool.startTime(), block.timestamp));
        uint256 number = nextBlock++;
        bytes memory h = HeaderBuilder.build(number, 200_000_000, ts, 1 gwei, 1);
        MockHistory(HeaderLib.HISTORY).set(number, keccak256(h));
        if ((tsSeed >> 128) % 4 == 0) {
            try pool.proveCrossingNow() {
                _proven();
            } catch {}
        } else {
            try pool.proveCrossing(h) {
                _proven();
            } catch {}
        }
    }

    function _proven() internal {
        if (lastCrossing != 0 && pool.crossingTime() > lastCrossing) crossingMovedLater = true;
        lastCrossing = pool.crossingTime();
    }

    function finalize() external {
        try pool.finalize() {} catch {}
    }

    function claim(uint256 idSeed) external {
        if (ids.length == 0) return;
        uint256 id = ids[idSeed % ids.length];
        address owner = pool.ownerOf(id);
        uint256 before = owner.balance;
        vm.prank(owner);
        try pool.claim(id) {
            ghostOut += owner.balance - before;
            ++claims;
        } catch {}
    }

    function transfer(uint256 idSeed, uint256 actorSeed) external {
        if (ids.length == 0) return;
        uint256 id = ids[idSeed % ids.length];
        address owner = pool.ownerOf(id);
        address to = actors[actorSeed % actors.length];
        // Half the time an approved operator moves it, as a marketplace would.
        bool viaOperator = (actorSeed >> 8) % 2 == 1;
        address operator = actors[(actorSeed >> 16) % actors.length];
        if (operator == owner) viaOperator = false;
        // The rule, spelled out: free before the result is known, frozen from the first proof (or the
        // deadline) until finalization, then only unclaimed winners, by their owner directly.
        bool movable = pool.finalized()
            ? pool.isWinner(id) && !pool.claimed(id) && !viaOperator
            : pool.crossingTime() == 0 && block.timestamp < pool.deadline();
        if (viaOperator) {
            vm.prank(owner);
            pool.setApprovalForAll(operator, true);
        }
        vm.prank(viaOperator ? operator : owner);
        try pool.transferFrom(owner, to, id) {
            if (!movable) deadTicketMoved = true;
        } catch {
            if (movable) liveTicketStuck = true;
        }
    }

    /// Anyone voids tickets bought at or after the proven crossing.
    function voidLate(uint256 idSeed) external {
        if (ids.length == 0) return;
        uint256 id = ids[idSeed % ids.length];
        uint256[] memory one = new uint256[](1);
        one[0] = id;
        bool open = pool.crossingTime() != 0 && !pool.finalized();
        bool late = open && pool.boughtAt(id) >= pool.crossingTime();
        bool slot = id < pool.LATER_BASE(); // "not before" ids are skipped, never voided
        try pool.voidLate(one) {
            if (slot && !late) earlyTicketVoided = true;
            if (!slot && pool.voided(id)) earlyTicketVoided = true;
            if (slot) ++voids;
        } catch {
            if (late || (!slot && open)) lateTicketNotVoidable = true;
        }
    }

    function refundSeed(uint256 actorSeed) external {
        address who = actors[actorSeed % actors.length];
        uint256 before = who.balance;
        vm.prank(who);
        try pool.refundSeed(payable(who)) {
            ghostOut += who.balance - before;
        } catch {}
    }
}

contract MomentPoolInvariantTest is StdInvariant, PoolFixture {
    Handler handler;

    function setUp() public {
        _deploy();
        handler = new Handler(pool);
        targetContract(address(handler));
    }

    /// The pool always holds exactly what came in minus what was paid out.
    function invariant_solvency() public view {
        assertEq(address(pool).balance, handler.ghostIn() - handler.ghostOut());
    }

    /// Never more claims than winners, and a fully claimed pot leaves only rounding dust.
    function invariant_payoutsBounded() public view {
        assertLe(handler.claims(), pool.winnerCount());
        if (handler.claims() != 0 && handler.claims() == pool.winnerCount()) {
            assertLt(address(pool).balance, pool.winnerCount()); // only rounding dust
        }
    }

    /// A slot can only ever be bought once, and every ticket is counted.
    function invariant_slotsAreExclusive() public view {
        assertFalse(handler.slotSoldTwice());
        assertEq(pool.ticketsSold(), handler.idCount());
    }

    function invariant_salesStopOnceCrossed() public view {
        if (pool.crossingTime() != 0 || pool.finalized()) assertFalse(pool.salesOpen());
    }

    function invariant_crossingOnlyMovesEarlier() public view {
        assertFalse(handler.crossingMovedLater());
    }

    function invariant_priceNeverDecreasesAndStaysInBounds() public view {
        assertFalse(handler.priceDecreased());
        assertGe(pool.price(), pool.basePrice());
        assertLe(pool.price(), pool.maxPrice());
    }

    /// Tickets move freely until the first proof (or the deadline), not at all until finalization,
    /// then only unclaimed winners.
    function invariant_onlyLiveTicketsMove() public view {
        assertFalse(handler.deadTicketMoved());
        assertFalse(handler.liveTicketStuck());
    }

    /// Only tickets bought at or after the crossing can be voided, and every such ticket can be.
    function invariant_onlyLateTicketsAreVoided() public view {
        assertFalse(handler.earlyTicketVoided());
        assertFalse(handler.lateTicketNotVoidable());
    }

    /// Once finalized, the winners are exactly the closest tickets bought before the target
    /// (checked by brute force), and there is always at least one if any such ticket was sold.
    function invariant_winnersAreExactlyTheClosest() public view {
        if (!pool.finalized()) return;
        uint256 n = handler.idCount();
        uint256 best = type(uint256).max;
        uint256 live;
        for (uint256 i; i < n; ++i) {
            uint256 id = handler.ids(i);
            if (pool.boughtAt(id) >= pool.target()) continue; // bought after the moment: can't win
            assertFalse(pool.voided(id));
            ++live;
            uint256 d = pool.distance(id);
            if (d < best) best = d;
        }
        uint256 winners;
        for (uint256 i; i < n; ++i) {
            uint256 id = handler.ids(i);
            bool closest = pool.boughtAt(id) < pool.target() && pool.distance(id) == best;
            assertEq(pool.isWinner(id), closest);
            if (closest) ++winners;
        }
        assertEq(pool.winnerCount(), winners);
        if (live != 0) assertGt(pool.winnerCount(), 0);
    }
}
