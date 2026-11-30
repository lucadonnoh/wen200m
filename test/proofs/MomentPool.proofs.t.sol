// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {MomentPool} from "../../src/MomentPool.sol";
import {HeaderLib} from "../../src/lib/HeaderLib.sol";
import {BitmapHarness} from "../MomentPool.gaps.t.sol";
import {HeaderHarness} from "../HeaderLib.t.sol";
import {HeaderBuilder} from "../utils/HeaderUtils.sol";
import {PoolFixture} from "../utils/PoolFixture.sol";

/// Exposes the "not before" count, with tickets minted at chosen purchase times.
contract LaterHarness is MomentPool {
    constructor(Config memory c) MomentPool(c) {}

    function mintLater(uint64 at) external {
        _mintAndSetExtraDataUnchecked(msg.sender, LATER_BASE + ++laterSold, uint96(at));
    }

    function laterBoughtBefore(uint256 t) external view returns (uint256) {
        return _laterBoughtBefore(t);
    }
}

/// Bounded proofs: `prove_` functions hold for every input in their bounds, not a random sample.
/// `forge test` skips them; run them with a symbolic engine:
///   hevm test --match "prove_"            (hevm 0.58+, with z3 or bitwuzla)
///   forge test --symbolic --match-test prove_   (Foundry 1.10+)
contract MomentPoolProofs is PoolFixture {
    BitmapHarness bm;
    LaterHarness later;
    HeaderHarness hh;
    uint256 base; // a word-aligned slot inside the season, clear of the edges

    function setUp() public {
        bm = new BitmapHarness(_config());
        later = new LaterHarness(_config());
        hh = new HeaderHarness();
        base = (((T0 - GENESIS) / SLOT + 3000) >> 8) << 8;
        _templates();
    }

    // ------------------------------------------------------------------ the bitmap search

    function _nearest(uint256 a, uint256 b, uint256 c, uint256 q, bool below)
        internal
        pure
        returns (bool has, uint256 r)
    {
        uint256[3] memory xs = [a, b, c];
        for (uint256 i; i < 3; ++i) {
            uint256 x = xs[i];
            if (below ? x <= q : x >= q) {
                if (!has || (below ? x > r : x < r)) (has, r) = (true, x);
            }
        }
    }

    function _check(uint256 a, uint256 b, uint256 c, uint256 q) internal view {
        (bool hasLo, uint256 lo) = bm.atOrBefore(base + q);
        (bool hasHi, uint256 hi) = bm.atOrAfter(base + q);
        (bool wantLo, uint256 eLo) = _nearest(a, b, c, q, true);
        (bool wantHi, uint256 eHi) = _nearest(a, b, c, q, false);
        assertEq(hasLo, wantLo);
        if (wantLo) assertEq(lo, base + eLo);
        assertEq(hasHi, wantHi);
        if (wantHi) assertEq(hi, base + eHi);
    }

    /// Any three bought slots (possibly equal) across two adjacent 256-slot words, any query there.
    function prove_bitmapNearestAcrossAWordPair(uint256 a, uint256 b, uint256 c, uint256 q) public {
        vm.assume(a < 512 && b < 512 && c < 512 && q < 512);
        bm.mark(base + a);
        bm.mark(base + b);
        bm.mark(base + c);
        _check(a, b, c, q);
    }

    /// The same across two 65,536-slot summary groups.
    function prove_bitmapNearestAcrossAGroupPair(uint256 a, uint256 b, uint256 c, uint256 q) public {
        vm.assume(a < 131_072 && b < 131_072 && c < 131_072 && q < 131_072);
        bm.mark(base + a);
        bm.mark(base + b);
        bm.mark(base + c);
        _check(a, b, c, q);
    }

    /// Clearing a slot (a void) removes it and nothing else.
    function prove_bitmapClearRemovesOnlyItsSlot(uint256 a, uint256 b, uint256 q) public {
        vm.assume(a < 512 && b < 512 && q < 512 && a != b);
        bm.mark(base + a);
        bm.mark(base + b);
        bm.clear(base + a);
        _check(b, b, b, q);
    }

    // ------------------------------------------------------------------ the "not before" count

    /// For up to four tickets with non-decreasing purchase times (as issued), the binary search
    /// counts exactly those bought before any moment `t`.
    function prove_laterCountIsExact(uint64 t0, uint64 t1, uint64 t2, uint64 t3, uint8 n, uint64 t) public {
        vm.assume(n <= 4 && t0 <= t1 && t1 <= t2 && t2 <= t3);
        uint64[4] memory ts = [t0, t1, t2, t3];
        for (uint256 i; i < n; ++i) {
            later.mintLater(ts[i]);
        }
        uint256 want;
        for (uint256 i; i < n; ++i) {
            if (ts[i] < t) ++want;
        }
        assertEq(later.laterBoughtBefore(t), want);
    }

    // ------------------------------------------------------------------ the header decoder

    // A real-shaped header per field, built concretely, with an 8-byte placeholder in that field.
    // The proofs write any 64-bit value into those bytes, so the decoder runs on a fixed shape.
    uint64 constant MARK = 0xA5A5A5A5A5A5A5A5;
    bytes[4] templates;
    uint256[4] at;

    function _templates() internal {
        for (uint256 f; f < 4; ++f) {
            bytes memory h = HeaderBuilder.build(
                f == 0 ? MARK : 24_000_000, f == 1 ? MARK : 200_000_000, f == 2 ? MARK : T0, f == 3 ? MARK : 1 gwei, 1
            );
            for (uint256 i; i + 8 <= h.length; ++i) {
                bool hit = true;
                for (uint256 j; j < 8 && hit; ++j) {
                    hit = uint8(h[i + j]) == 0xA5;
                }
                if (hit) {
                    at[f] = i;
                    break;
                }
            }
            templates[f] = h;
        }
    }

    function _decodesField(uint256 f, uint64 v) internal view {
        bytes memory h = templates[f];
        for (uint256 j; j < 8; ++j) {
            h[at[f] + j] = bytes1(uint8(v >> (56 - 8 * j)));
        }
        HeaderLib.Header memory d = hh.decode(h);
        assertEq(f == 0 ? d.number : f == 1 ? d.gasLimit : f == 2 ? d.timestamp : d.baseFee, v);
        if (f != 0) assertEq(d.number, 24_000_000);
        if (f != 1) assertEq(d.gasLimit, 200_000_000);
        if (f != 2) assertEq(d.timestamp, T0);
        if (f != 3) assertEq(d.baseFee, 1 gwei);
    }

    /// Each field the pool reads decodes back exactly, for every 64-bit value in an 8-byte RLP
    /// string, with the other fields intact and a trailing fork field after them. (Shorter minimal
    /// encodings are covered by testFuzz_roundTrip and the real headers in HeaderLib.diff.t.sol.)
    function prove_headerNumberDecodes(uint64 v) public view {
        _decodesField(0, v);
    }

    function prove_headerGasLimitDecodes(uint64 v) public view {
        _decodesField(1, v);
    }

    function prove_headerTimestampDecodes(uint64 v) public view {
        _decodesField(2, v);
    }

    function prove_headerBaseFeeDecodes(uint64 v) public view {
        _decodesField(3, v);
    }
}
