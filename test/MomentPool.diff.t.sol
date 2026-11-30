// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {PoolFixture} from "./utils/PoolFixture.sol";

/// Differential test of the price curve against exact arithmetic (Python's decimal at 100 digits):
/// the on-chain expWad price must match base * 2^(elapsed / period) within 1e-12, at any moment.
/// Opt-in, since it runs a command: DIFF=true forge test --ffi --match-path test/MomentPool.diff.t.sol
contract MomentPoolDiffTest is PoolFixture {
    function setUp() public {
        _deploy();
    }

    function testFuzz_priceMatchesExactMath(uint256 ts) public {
        if (!vm.envOr("DIFF", false)) {
            vm.skip(true);
            return;
        }
        ts = bound(ts, T0, CAP_TIME + 30 days);
        vm.warp(ts);
        uint256 elapsed = (ts < CAP_TIME ? ts : CAP_TIME) - T0;
        string[] memory cmd = new string[](5);
        cmd[0] = "python3";
        cmd[1] = "test/diff/price.py";
        cmd[2] = vm.toString(PRICE);
        cmd[3] = vm.toString(elapsed);
        cmd[4] = vm.toString(uint256(7 days));
        uint256 exact = abi.decode(vm.ffi(cmd), (uint256));
        assertApproxEqRel(pool.price(), exact, 1e6); // 1e6 / 1e18 = 1e-12 relative
    }
}
