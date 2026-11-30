// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Script, console} from "forge-std/Script.sol";
import {MomentPool} from "../src/MomentPool.sol";

/// forge script script/DeployMomentPool.s.sol --rpc-url $MAINNET_RPC_URL --broadcast --account <keystore> --verify
///
/// The pool reads Ethereum mainnet's headers, so it only makes sense on mainnet (chain 1), or on a
/// local anvil (chain 31337) for demos. Other chains need ALLOW_ANY_CHAIN=true, and on one already past
/// 200M (Sepolia) a THRESHOLD above its gas limit too, for a rehearsal under its rules. On mainnet the
/// threshold is always 200M. Run it against a real RPC: forge's
/// own local block gas limit (2^30) is above 200M, so without --rpc-url it reverts TooCloseToThreshold.
/// The guard and startTime are fixed when the script runs, not when the deploy is mined.
contract DeployMomentPool is Script {
    uint256 constant THRESHOLD = 200_000_000;
    uint64 constant MAINNET_GENESIS = 1_606_824_023; // mainnet beacon genesis: tickets are slots
    uint64 constant DEADLINE = 1_819_670_400; // 2027-08-31 00:00 UTC, also the "not before Aug 31" guess

    error WrongChain(uint256 chainId);
    error TooCloseToThreshold(uint256 gasLimit);

    function run() external returns (MomentPool pool) {
        if (block.chainid != 1 && block.chainid != 31337 && !vm.envOr("ALLOW_ANY_CHAIN", false)) {
            revert WrongChain(block.chainid);
        }
        uint256 threshold = block.chainid == 1 ? THRESHOLD : vm.envOr("THRESHOLD", THRESHOLD);
        // Tickets are beacon slots: off mainnet, take that chain's genesis (Sepolia: 1655733600) so
        // slot times line up with its block times.
        uint64 genesis = block.chainid == 1 ? MAINNET_GENESIS : uint64(vm.envOr("GENESIS", uint256(MAINNET_GENESIS)));
        // The deadline must sit off the slot grid (mainnet's already does: it's 1 mod 12 there). On
        // another chain's grid it may not, so nudge it by a second.
        uint64 deadline = DEADLINE;
        if ((deadline - genesis) % 12 == 0) deadline += 1;
        // The condition the chain guard stands in for: the gas limit must still be clearly below the
        // threshold (1% is about ten blocks of the fastest climb).
        if (block.gaslimit >= threshold * 99 / 100) revert TooCloseToThreshold(block.gaslimit);
        vm.startBroadcast();
        pool = new MomentPool(
            MomentPool.Config({
                name: "wen 200M?",
                symbol: "WEN200M",
                threshold: threshold,
                startTime: uint64(block.timestamp),
                deadline: deadline,
                minHorizon: 7 days,
                doublingPeriod: 7 days,
                basePrice: 0.0005 ether,
                capTime: 1_801_267_200, // 2027-01-30 00:00 UTC: price is flat from here (~0.19 ETH if launched Dec 1)
                genesisTime: genesis,
                slotSeconds: 12
            })
        );
        vm.stopBroadcast();
        console.log("MomentPool:", address(pool));
        console.log("Price now (wei):", pool.price());
        console.log("Final price from Jan 30 (wei):", pool.maxPrice());
    }
}
