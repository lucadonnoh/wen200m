// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {HeaderLib} from "../src/lib/HeaderLib.sol";
import {HeaderBuilder, MockHistory} from "./utils/HeaderUtils.sol";

contract HeaderHarness {
    function decode(bytes calldata rlp) external pure returns (HeaderLib.Header memory) {
        return HeaderLib.decode(rlp);
    }

    function verify(bytes calldata rlp) external view returns (HeaderLib.Header memory) {
        return HeaderLib.verify(rlp);
    }
}

contract HeaderLibTest is Test {
    HeaderHarness harness;

    function setUp() public {
        harness = new HeaderHarness();
        vm.etch(HeaderLib.HISTORY, address(new MockHistory()).code);
        vm.roll(10_000_000);
    }

    /// Real mainnet block 26,520,819 (Nov 29, 2026), from `cast block --raw`.
    function test_decodesRealMainnetHeader() public view {
        bytes memory rlp = vm.parseBytes(vm.readFile("test/fixtures/header_26520819.hex"));
        HeaderLib.Header memory h = harness.decode(rlp);
        assertEq(h.hash, 0x28bb1c14fb8b18ecdea90566ecb640068b4fb233b4788d0ec9bd2f0f145ced2c);
        assertEq(h.number, 26_520_819);
        assertEq(h.gasLimit, 60_000_000);
        assertEq(h.timestamp, 1_795_954_187);
        assertEq(h.baseFee, 49_237_403);
    }

    /// Real Sepolia block 12,237,863, after Glamsterdam: 23 fields, with blockAccessListHash and
    /// slotNumber appended. Its keccak matches the chain's block hash, and the limit is already 200M.
    /// (cast 1.5.1's `block --raw` drops the two new fields, so this was built from the JSON fields.)
    function test_decodesRealGlamsterdamHeader() public view {
        bytes memory rlp = vm.parseBytes(vm.readFile("test/fixtures/sepolia_header_12237863.hex"));
        HeaderLib.Header memory h = harness.decode(rlp);
        assertEq(h.hash, 0x36bcbfc2a01dea69f8fb958c4efc54b1086d592e994b057fa1ae52574c32df99);
        assertEq(h.number, 12_237_863);
        assertEq(h.gasLimit, 200_000_000);
        assertEq(h.timestamp, 1_795_969_176);
        assertEq(h.baseFee, 11);
    }

    function testFuzz_roundTrip(uint64 number, uint64 gasLimit, uint64 timestamp, uint128 baseFee, uint8 extra)
        public
        view
    {
        bytes memory rlp = HeaderBuilder.build(number, gasLimit, timestamp, baseFee, extra % 4);
        HeaderLib.Header memory h = harness.decode(rlp);
        assertEq(h.number, number);
        assertEq(h.gasLimit, gasLimit);
        assertEq(h.timestamp, timestamp);
        assertEq(h.baseFee, baseFee);
        assertEq(h.hash, keccak256(rlp));
    }

    /// Forks append header fields. A Glamsterdam-style header must still decode.
    function test_acceptsAppendedForkFields() public view {
        bytes memory rlp = HeaderBuilder.build(30_000_000, 200_000_000, 1_800_000_000, 7, 3);
        HeaderLib.Header memory h = harness.decode(rlp);
        assertEq(h.gasLimit, 200_000_000);
        assertEq(h.timestamp, 1_800_000_000);
    }

    function test_revertsOnTruncatedHeader() public {
        bytes memory rlp = HeaderBuilder.build(1, 2, 3, 4, 0);
        assembly {
            mstore(rlp, sub(mload(rlp), 1))
        }
        vm.expectRevert(HeaderLib.BadRlp.selector);
        harness.decode(rlp);
    }

    function test_revertsOnTrailingBytes() public {
        bytes memory rlp = bytes.concat(HeaderBuilder.build(1, 2, 3, 4, 0), hex"00");
        vm.expectRevert(HeaderLib.BadRlp.selector);
        harness.decode(rlp);
    }

    function test_revertsOnTooFewFields() public {
        // An 11-field list: it ends before the timestamp and base fee fields.
        bytes memory rlp = hex"cb0102030405060708090a0b";
        vm.expectRevert(HeaderLib.BadRlp.selector);
        harness.decode(rlp);
    }

    function test_revertsOnNonList() public {
        vm.expectRevert(HeaderLib.BadRlp.selector);
        harness.decode(hex"8401020304");
    }

    function test_verify_acceptsCanonical() public {
        bytes memory rlp = HeaderBuilder.build(9_000_000, 60_000_000, 1_790_000_000, 1, 0);
        MockHistory(HeaderLib.HISTORY).set(9_000_000, keccak256(rlp));
        assertEq(harness.verify(rlp).number, 9_000_000);
    }

    function test_verify_rejectsForgedHeader() public {
        bytes memory real = HeaderBuilder.build(9_000_000, 60_000_000, 1_790_000_000, 1, 0);
        bytes memory fake = HeaderBuilder.build(9_000_000, 200_000_000, 1_790_000_000, 1, 0);
        MockHistory(HeaderLib.HISTORY).set(9_000_000, keccak256(real));
        vm.expectRevert(HeaderLib.NotCanonical.selector);
        harness.verify(fake);
    }

    function test_verify_rejectsOutOfWindow() public {
        bytes memory rlp = HeaderBuilder.build(9_000_000, 60_000_000, 1_790_000_000, 1, 0);
        vm.expectRevert(HeaderLib.OutOfWindow.selector); // history has no hash for it
        harness.verify(rlp);

        bytes memory future = HeaderBuilder.build(20_000_000, 60_000_000, 1_790_000_000, 1, 0);
        vm.expectRevert(HeaderLib.OutOfWindow.selector);
        harness.verify(future);
    }
}

/// Runs against real mainnet. Set MAINNET_RPC_URL to enable; skipped otherwise.
contract HeaderLibForkTest is Test {
    uint256 constant FIXTURE = 26_520_819;
    HeaderHarness harness;
    bytes rlp;

    function _fork(uint256 at) internal returns (bool) {
        string memory url = vm.envOr("MAINNET_RPC_URL", string(""));
        if (bytes(url).length == 0) return false;
        vm.createSelectFork(url, at);
        harness = new HeaderHarness();
        rlp = vm.parseBytes(vm.readFile("test/fixtures/header_26520819.hex"));
        return true;
    }

    /// 10 blocks later, the hash comes from BLOCKHASH.
    function test_fork_verifiesViaBlockhash() public {
        if (!_fork(FIXTURE + 10)) {
            vm.skip(true);
            return;
        }
        assertEq(harness.verify(rlp).gasLimit, 60_000_000);
    }

    /// 400 blocks later, BLOCKHASH has forgotten it, so the real EIP-2935 contract answers.
    function test_fork_verifiesViaEip2935() public {
        if (!_fork(FIXTURE + 400)) {
            vm.skip(true);
            return;
        }
        assertEq(blockhash(FIXTURE), bytes32(0));
        assertEq(harness.verify(rlp).gasLimit, 60_000_000);
    }
}
