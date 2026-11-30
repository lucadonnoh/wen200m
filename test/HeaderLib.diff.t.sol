// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {HeaderLib} from "../src/lib/HeaderLib.sol";
import {HeaderHarness} from "./HeaderLib.t.sol";

/// Differential test against the Ethereum client's own decoding: real headers from every mainnet fork
/// since London and from post-Glamsterdam Sepolia (test/fixtures/headers.json, made by
/// frontend/scripts/header-fixtures.ts, which checks each against its block hash) must decode to
/// exactly the number, gas limit, timestamp and base fee the node reported.
contract HeaderLibDiffTest is Test {
    function test_decodesEveryForkLikeTheClient() public {
        HeaderHarness hh = new HeaderHarness();
        string memory json = vm.readFile("test/fixtures/headers.json");
        uint256 n;
        while (vm.keyExistsJson(json, string.concat(".headers[", vm.toString(n), "]"))) {
            string memory k = string.concat(".headers[", vm.toString(n), "]");
            bytes memory rlp = vm.parseJsonBytes(json, string.concat(k, ".rlp"));
            HeaderLib.Header memory h = hh.decode(rlp);
            string memory label = vm.parseJsonString(json, string.concat(k, ".label"));
            assertEq(h.hash, keccak256(rlp), label);
            assertEq(h.number, vm.parseJsonUint(json, string.concat(k, ".number")), label);
            assertEq(h.gasLimit, vm.parseJsonUint(json, string.concat(k, ".gasLimit")), label);
            assertEq(h.timestamp, vm.parseJsonUint(json, string.concat(k, ".timestamp")), label);
            assertEq(h.baseFee, vm.parseUint(vm.parseJsonString(json, string.concat(k, ".baseFee"))), label);
            ++n;
        }
        assertGe(n, 8);
    }
}
