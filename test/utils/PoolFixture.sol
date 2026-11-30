// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {MomentPool} from "../../src/MomentPool.sol";
import {HeaderLib} from "../../src/lib/HeaderLib.sol";
import {HeaderBuilder, MockHistory} from "./HeaderUtils.sol";

/// @dev Shared launch config (matches script/DeployMomentPool.s.sol) and helpers.
abstract contract PoolFixture is Test {
    uint64 constant GENESIS = 1_606_824_023; // mainnet beacon genesis
    uint64 constant SLOT = 12;
    uint64 constant T0 = 1_796_083_200; // 2026-12-01 00:00 UTC
    uint64 constant DEADLINE = 1_819_670_400; // 2027-08-31 00:00 UTC
    uint64 constant CAP_TIME = T0 + 60 days; // 2027-01-30 00:00 UTC: the price stops rising here
    // A plausible crossing (~2027-02-09), on a real slot time like every block timestamp.
    uint64 constant CROSSING = GENESIS + ((T0 + 70 days - GENESIS + SLOT - 1) / SLOT) * SLOT;
    uint256 constant PRICE = 0.0005 ether;
    uint256 constant MAX_PRICE = 0.190207269 ether; // ~0.0005 ETH * 2^(60/7), for approximate checks

    MomentPool pool;
    uint256 nextBlock = 500_000;

    function _config() internal pure returns (MomentPool.Config memory) {
        return MomentPool.Config({
            name: "wen 200M?",
            symbol: "WEN200M",
            threshold: 200_000_000,
            startTime: T0,
            deadline: DEADLINE,
            minHorizon: 7 days,
            doublingPeriod: 7 days,
            basePrice: PRICE,
            capTime: CAP_TIME,
            genesisTime: GENESIS,
            slotSeconds: SLOT
        });
    }

    function _deploy() internal {
        vm.etch(HeaderLib.HISTORY, address(new MockHistory()).code);
        vm.warp(T0);
        vm.roll(1_000_000);
        pool = new MomentPool(_config());
    }

    /// First slot at or after `ts`.
    function slotAt(uint256 ts) internal pure returns (uint64) {
        return uint64((ts - GENESIS + SLOT - 1) / SLOT);
    }

    function slotTs(uint64 slot) internal pure returns (uint64) {
        return GENESIS + slot * SLOT;
    }

    /// Buys the first slot at or after `ts`.
    function _buy(address who, uint256 ts) internal returns (uint256 id) {
        uint256 p = pool.price();
        vm.deal(who, who.balance + p);
        vm.prank(who);
        id = pool.buy{value: p}(slotAt(ts));
    }

    function _buyLater(address who) internal returns (uint256 id) {
        uint256 p = pool.price();
        vm.deal(who, who.balance + p);
        vm.prank(who);
        id = pool.buyLater{value: p}();
    }

    /// Builds a header the mock history treats as canonical.
    function _header(uint256 gasLimit, uint64 ts) internal returns (bytes memory h) {
        uint256 number = nextBlock++;
        h = HeaderBuilder.build(number, gasLimit, ts, 1 gwei, 1);
        MockHistory(HeaderLib.HISTORY).set(number, keccak256(h));
    }

    function _prove(uint256 gasLimit, uint64 ts) internal {
        pool.proveCrossing(_header(gasLimit, ts));
    }

    /// Proves a crossing at `crossing`, waits out the delay, and finalizes.
    function _settle(uint64 crossing) internal {
        if (block.timestamp < crossing + 1 hours) vm.warp(crossing + 1 hours);
        _prove(200_000_000, crossing);
        vm.warp(block.timestamp + pool.FINALIZATION_DELAY());
        pool.finalize();
    }
}
