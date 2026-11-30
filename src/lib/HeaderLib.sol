// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @title HeaderLib
/// @notice Checks Ethereum execution-layer block headers against the chain's own block hashes
///         and decodes the fields that markets settle on. The only trust assumption is consensus.
/// @dev The header is checked by hashing the submitted RLP and comparing it with the canonical
///      hash of its block number, from BLOCKHASH (last 256 blocks) or the EIP-2935 history
///      contract (last 8191 blocks, about 27 hours). The bytes are fixed by that hash, so the
///      decoder only has to read them correctly; it does not have to reject non-canonical RLP.
library HeaderLib {
    /// @dev EIP-2935 history contract (live since Prague).
    address internal constant HISTORY = 0x0000F90827F1C53a10cb7A02335B175320002935;

    // Positions in the RLP header list. Forks only ever append fields (Glamsterdam adds more),
    // so these indices are stable, and trailing fields are accepted and ignored.
    uint256 internal constant NUMBER = 8;
    uint256 internal constant GAS_LIMIT = 9;
    uint256 internal constant TIMESTAMP = 11;
    uint256 internal constant BASE_FEE = 15;

    struct Header {
        bytes32 hash;
        uint256 number;
        uint256 gasLimit;
        uint256 timestamp;
        uint256 baseFee;
    }

    error NotCanonical();
    error OutOfWindow();
    error BadRlp();

    /// @notice Decodes `rlp` and reverts unless it is the canonical header for its block number.
    function verify(bytes calldata rlp) internal view returns (Header memory h) {
        h = decode(rlp);
        if (canonicalHash(h.number) != h.hash) revert NotCanonical();
    }

    /// @notice Canonical hash of block `number`, if it is still within the history window.
    function canonicalHash(uint256 number) internal view returns (bytes32 hash) {
        if (number >= block.number) revert OutOfWindow();
        hash = blockhash(number);
        if (hash != 0) return hash;
        (bool ok, bytes memory ret) = HISTORY.staticcall(abi.encode(number));
        if (!ok || ret.length != 32) revert OutOfWindow();
        hash = abi.decode(ret, (bytes32));
        if (hash == 0) revert OutOfWindow();
    }

    /// @notice Decodes the fields this library cares about. Does not check canonicality.
    function decode(bytes calldata rlp) internal pure returns (Header memory h) {
        if (rlp.length == 0) revert BadRlp();
        h.hash = keccak256(rlp);

        (uint256 offset, uint256 len, bool isList) = _item(rlp, 0);
        if (!isList || offset + len != rlp.length) revert BadRlp();

        uint256 p = offset;
        for (uint256 i; i <= BASE_FEE; ++i) {
            if (p >= rlp.length) revert BadRlp(); // too few fields (e.g. a pre-London header)
            (uint256 o, uint256 l, bool sub) = _item(rlp, p);
            uint256 next = o + l;
            if (next > rlp.length) revert BadRlp();
            if (i == NUMBER || i == GAS_LIMIT || i == TIMESTAMP || i == BASE_FEE) {
                if (sub || l > 32) revert BadRlp();
                uint256 v = _toUint(rlp[o:next]);
                if (i == NUMBER) h.number = v;
                else if (i == GAS_LIMIT) h.gasLimit = v;
                else if (i == TIMESTAMP) h.timestamp = v;
                else h.baseFee = v;
            }
            p = next;
        }
    }

    /// @dev Returns the payload offset, the payload length, and whether the item at `p` is a list.
    function _item(bytes calldata b, uint256 p) private pure returns (uint256, uint256, bool) {
        uint256 b0 = uint8(b[p]);
        if (b0 < 0x80) return (p, 1, false); // single byte, it is its own payload
        if (b0 < 0xb8) return (p + 1, b0 - 0x80, false); // short string
        if (b0 < 0xc0) {
            uint256 ll = b0 - 0xb7; // long string: next `ll` bytes hold the length
            return (p + 1 + ll, _readLen(b, p + 1, ll), false);
        }
        if (b0 < 0xf8) return (p + 1, b0 - 0xc0, true); // short list
        uint256 lenOfLen = b0 - 0xf7; // long list
        return (p + 1 + lenOfLen, _readLen(b, p + 1, lenOfLen), true);
    }

    function _readLen(bytes calldata b, uint256 p, uint256 ll) private pure returns (uint256) {
        if (ll > 8) revert BadRlp();
        return _toUint(b[p:p + ll]); // the slice reverts if it runs past the end
    }

    /// @dev Big-endian bytes (at most 32) to uint256.
    function _toUint(bytes calldata s) private pure returns (uint256) {
        if (s.length == 0) return 0;
        return uint256(bytes32(s)) >> (256 - 8 * s.length);
    }
}
