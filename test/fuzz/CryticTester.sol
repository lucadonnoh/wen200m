// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {MomentPool} from "../../src/MomentPool.sol";
import {HeaderLib} from "../../src/lib/HeaderLib.sol";
import {MockHistory} from "../utils/HeaderUtils.sol";
import {Handler} from "../MomentPool.invariant.t.sol";

/// The Foundry invariant handler, run as-is under Echidna and Medusa (Chimera style): their
/// random call sequences hit the same actions, and these `property_*` functions are the same
/// nine invariants as test/MomentPool.invariant.t.sol, returning false instead of asserting.
///   echidna . --contract CryticTester --config test/fuzz/echidna.yaml
///   medusa fuzz --config test/fuzz/medusa.json
contract CryticTester is Handler {
    uint64 constant T0_ = 1_796_083_200; // 2026-12-01 00:00 UTC, as in PoolFixture
    uint64 constant DEADLINE_ = 1_819_670_400;

    constructor() payable Handler(_deploy()) {}

    function _deploy() private returns (MomentPool) {
        vm.etch(HeaderLib.HISTORY, address(new MockHistory()).code);
        vm.warp(T0_);
        vm.roll(1_000_000);
        return new MomentPool(
            MomentPool.Config({
                name: "wen 200M?",
                symbol: "WEN200M",
                threshold: 200_000_000,
                startTime: T0_,
                deadline: DEADLINE_,
                minHorizon: 7 days,
                doublingPeriod: 7 days,
                basePrice: 0.0005 ether,
                capTime: T0_ + 60 days,
                genesisTime: 1_606_824_023,
                slotSeconds: 12
            })
        );
    }

    function _pool() internal view returns (MomentPool) {
        return pool;
    }

    function property_solvency() public view returns (bool) {
        return address(_pool()).balance == ghostIn - ghostOut;
    }

    function property_payoutsBounded() public view returns (bool) {
        MomentPool p = _pool();
        if (claims > p.winnerCount()) return false;
        if (claims != 0 && claims == p.winnerCount()) return address(p).balance < p.winnerCount();
        return true;
    }

    function property_slotsAreExclusive() public view returns (bool) {
        return !slotSoldTwice && _pool().ticketsSold() == ids.length;
    }

    function property_salesStopOnceCrossed() public view returns (bool) {
        MomentPool p = _pool();
        return !((p.crossingTime() != 0 || p.finalized()) && p.salesOpen());
    }

    function property_crossingOnlyMovesEarlier() public view returns (bool) {
        return !crossingMovedLater;
    }

    function property_priceNeverDecreasesAndStaysInBounds() public view returns (bool) {
        MomentPool p = _pool();
        return !priceDecreased && p.price() >= p.basePrice() && p.price() <= p.maxPrice();
    }

    function property_onlyLiveTicketsMove() public view returns (bool) {
        return !deadTicketMoved && !liveTicketStuck;
    }

    function property_onlyLateTicketsAreVoided() public view returns (bool) {
        return !earlyTicketVoided && !lateTicketNotVoidable;
    }

    /// Once finalized, the winners are exactly the closest tickets bought before the target (by
    /// brute force), and there is at least one if any such ticket was sold.
    function property_winnersAreExactlyTheClosest() public view returns (bool) {
        MomentPool p = _pool();
        if (!p.finalized()) return true;
        uint256 n = ids.length;
        uint256 best = type(uint256).max;
        uint256 live;
        for (uint256 i; i < n; ++i) {
            uint256 id = ids[i];
            if (p.boughtAt(id) >= p.target()) continue;
            if (p.voided(id)) return false;
            ++live;
            uint256 d = p.distance(id);
            if (d < best) best = d;
        }
        uint256 winners;
        for (uint256 i; i < n; ++i) {
            uint256 id = ids[i];
            bool closest = p.boughtAt(id) < p.target() && p.distance(id) == best;
            if (p.isWinner(id) != closest) return false;
            if (closest) ++winners;
        }
        if (p.winnerCount() != winners) return false;
        return live == 0 || p.winnerCount() > 0;
    }
}
