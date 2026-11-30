// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Script, console} from "forge-std/Script.sol";
import {MomentPool} from "../src/MomentPool.sol";

/// forge script script/DeployMomentPool.s.sol --rpc-url $MAINNET_RPC_URL --broadcast --account <keystore> --verify
///
/// The pool reads Ethereum mainnet's headers, so it only makes sense on mainnet (chain 1), or on a
/// local anvil (chain 31337) for demos. Other chains need ALLOW_ANY_CHAIN=true: on Sepolia, which is
/// already past 200M, a pool could be proven and closed right away.
contract DeployMomentPool is Script {
    error WrongChain(uint256 chainId);

    function run() external returns (MomentPool pool) {
        if (block.chainid != 1 && block.chainid != 31337 && !vm.envOr("ALLOW_ANY_CHAIN", false)) {
            revert WrongChain(block.chainid);
        }
        vm.startBroadcast();
        pool = new MomentPool(
            MomentPool.Config({
                name: "wen 200M?",
                symbol: "WEN200M",
                threshold: 200_000_000,
                startTime: uint64(block.timestamp),
                deadline: 1_819_670_400, // 2027-08-31 00:00 UTC, also the "not before Aug 31" guess
                minHorizon: 7 days,
                doublingPeriod: 7 days,
                basePrice: 0.0005 ether,
                capTime: 1_801_267_200, // 2027-01-30 00:00 UTC: price is flat from here (~0.19 ETH if launched Dec 1)
                genesisTime: 1_606_824_023, // mainnet beacon genesis: tickets are slots
                slotSeconds: 12
            })
        );
        vm.stopBroadcast();
        console.log("MomentPool:", address(pool));
        console.log("Price now (wei):", pool.price());
        console.log("Final price from Jan 30 (wei):", pool.maxPrice());
    }
}
