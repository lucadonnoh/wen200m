// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @dev Minimal RLP encoder, used only by tests to build synthetic headers.
library Rlp {
    function encUint(uint256 v) internal pure returns (bytes memory) {
        if (v == 0) return hex"80";
        if (v < 0x80) return abi.encodePacked(uint8(v));
        bytes memory b = be(v);
        return abi.encodePacked(uint8(0x80 + b.length), b);
    }

    function encBytes(bytes memory b) internal pure returns (bytes memory) {
        if (b.length == 1 && uint8(b[0]) < 0x80) return b;
        if (b.length <= 55) return abi.encodePacked(uint8(0x80 + b.length), b);
        bytes memory l = be(b.length);
        return abi.encodePacked(uint8(0xb7 + l.length), l, b);
    }

    function encList(bytes[] memory items) internal pure returns (bytes memory) {
        bytes memory payload;
        for (uint256 i; i < items.length; ++i) {
            payload = bytes.concat(payload, items[i]);
        }
        if (payload.length <= 55) return abi.encodePacked(uint8(0xc0 + payload.length), payload);
        bytes memory l = be(payload.length);
        return abi.encodePacked(uint8(0xf7 + l.length), l, payload);
    }

    function be(uint256 v) internal pure returns (bytes memory b) {
        uint256 n;
        for (uint256 x = v; x != 0; x >>= 8) {
            ++n;
        }
        b = new bytes(n);
        for (uint256 i; i < n; ++i) {
            b[n - 1 - i] = bytes1(uint8(v >> (8 * i)));
        }
    }
}

/// @dev Builds a Prague-shaped header (21 fields) plus `extraFields` trailing 32-byte fields,
///      which stand in for fields a later fork appends (e.g. Glamsterdam's access-list hash).
library HeaderBuilder {
    function build(uint256 number, uint256 gasLimit, uint256 timestamp, uint256 baseFee, uint256 extraFields)
        internal
        pure
        returns (bytes memory)
    {
        bytes[] memory f = new bytes[](21 + extraFields);
        f[0] = Rlp.encBytes(abi.encodePacked(keccak256(abi.encode("parent", number))));
        f[1] = Rlp.encBytes(abi.encodePacked(keccak256("ommers")));
        f[2] = Rlp.encBytes(abi.encodePacked(address(0xC0FFEE)));
        f[3] = Rlp.encBytes(abi.encodePacked(keccak256("state")));
        f[4] = Rlp.encBytes(abi.encodePacked(keccak256("txs")));
        f[5] = Rlp.encBytes(abi.encodePacked(keccak256("receipts")));
        f[6] = Rlp.encBytes(new bytes(256)); // logs bloom
        f[7] = Rlp.encUint(0); // difficulty
        f[8] = Rlp.encUint(number);
        f[9] = Rlp.encUint(gasLimit);
        f[10] = Rlp.encUint(gasLimit / 2); // gas used
        f[11] = Rlp.encUint(timestamp);
        f[12] = Rlp.encBytes("built by test");
        f[13] = Rlp.encBytes(abi.encodePacked(keccak256("randao")));
        f[14] = Rlp.encBytes(new bytes(8)); // nonce
        f[15] = Rlp.encUint(baseFee);
        f[16] = Rlp.encBytes(abi.encodePacked(keccak256("withdrawals")));
        f[17] = Rlp.encUint(786432); // blob gas used
        f[18] = Rlp.encUint(123456789); // excess blob gas
        f[19] = Rlp.encBytes(abi.encodePacked(keccak256("beacon")));
        f[20] = Rlp.encBytes(abi.encodePacked(keccak256("requests")));
        for (uint256 i; i < extraFields; ++i) {
            f[21 + i] = Rlp.encBytes(abi.encodePacked(keccak256(abi.encode("extra", i))));
        }
        return Rlp.encList(f);
    }
}

/// @dev Stand-in for the EIP-2935 history contract. Its code is etched at the real address in tests.
///      It answers raw 32-byte block-number calldata, like the real contract.
contract MockHistory {
    mapping(uint256 => bytes32) internal hashes;

    function set(uint256 number, bytes32 hash) external {
        hashes[number] = hash;
    }

    fallback(bytes calldata data) external returns (bytes memory) {
        bytes32 h = hashes[abi.decode(data, (uint256))];
        if (h == 0) revert();
        return abi.encode(h);
    }
}
