# 09. Claude Fable 5.2, xhigh: contracts review, 2026-11-30

An AI review of the contracts (`src/`, the deploy script), kept as the reviewer wrote it (local paths removed). Line numbers point at the code as it was at the time of the review, not the current code.

- **Result:** lows
- **What changed:** No refund to the zero address; `finalize` stops early past a late pile

---

**Verdict:** no critical, high or medium findings. The bitmap-as-void-marker change, `refundSeed(to)` and the settlement state machine all hold up. I have one low and two info items.

What I ran:
- `forge test` offline: 80 pass, 8 skipped.
- `MAINNET_RPC_URL=https://eth.drpc.org forge test`: all 88 pass.
- Deploy script dry-runs (no broadcast) with and without an RPC.
- Throwaway tests in a scratch copy, which the "confirmed" labels below refer to.

The repo is untouched. Glamsterdam pricing was not measured: I only counted new storage slots.

## Findings

### 1. Low: `refundSeed(to)` will pay the zero address
- **Where:** `src/MomentPool.sol:543-550`
- **What's wrong:** `to` is unchecked, so `refundSeed(payable(address(0)))` succeeds and the seed is gone. The old `refundSeed()` paid `msg.sender` and could not do this.
- **Scenario:** Alice seeds 1 ETH and the pool finalizes with `winnerCount == 0`. A script or wallet passes an empty `to`. Result: `seedOf[alice] = 0` and 1 ETH sits at `0x0`.
- **Fix:** `if (to == address(0)) revert BadConfig();` (or a dedicated error) before the transfer. `to == address(this)` already reverts, since the pool has no `receive`.
- **Status:** confirmed (`test_refundSeed_toZeroBurns`).

### 2. Info: the upward walk in `finalize()` keeps going past late slots that can no longer matter
- **Where:** `src/MomentPool.sol:414`
- **What's wrong:** the loop steps over every late slot until it finds an in-time one or runs out. It does this even when the slot below or the "not before" tickets are already closer than the first late slot. Late slots are always at least `minHorizon` above the target, so in a normal market the pile can never win or tie.
- **Scenario:** an honest slot sits 1 hour below the target, and a pile of late slots starts at target + 7 days. Measured cold cost of `finalize()`:

  | Pile | Gas per late slot | Slots to exceed 16.78M |
  |---|---|---|
  | Dense (same words) | ~3.0k | ~5,600 (6,000 measured at 17.9M) |
  | Scattered (one per word) | ~6.1k | ~2,700 |

  Someone then has to run `voidLate` over the whole pile, though the result was never in doubt.
- **Fix (optional):** compute `dLo` and `dLater` first, then stop the walk once the current late slot is farther than `min(dLo, dLater)`:
  ```solidity
  while (hasHi && _getExtraData(hi) >= t) {
      if (slotTime(uint64(hi)) - t > bound) { hasHi = false; break; }
      (hasHi, hi) = _takenAtOrAfter(hi + 1);
  }
  ```
  A pile would then only cost gas when nothing in-time is closer than it, and `voidLate` stays as the rescue for that case. This edits `src/`, so it would trigger your re-audit rule; the current design is safe without it.
- **Status:** gas numbers confirmed; the fix is reasoned and not tested.

### 3. Info: `voidLate` costs more per slot than the skip it replaces
- **Where:** `README.md:45-46` and `README.md:105-108`
- **What's wrong:** the README says `voidLate` "only saves `finalize()` gas". It moves gas out of `finalize()` but increases the total.

  | Layout | `voidLate` per id | `finalize()` skip per slot |
  |---|---|---|
  | Dense | ~4.6k | ~3.0k |
  | Scattered | ~6.9k | ~6.1k |

- **Scenario:** with 500 late slots the site voids them for about 2.3–3.5M gas, to save 1.5–3M in a `finalize()` that was nowhere near the cap.
- **Fix:** reword the README to "keeps `finalize()` under the per-transaction cap". Consider raising the site's 500 threshold to something nearer 2,000.
- **Status:** confirmed (`test_gas_voidLate_*`, `test_gas_finalize_*`).

## Checked and fine

**Bitmap as void marker**
- `voided(id)` is exactly "`voidLate` cleared it" in every state. `_markTaken` runs on every slot mint, `_clearTaken` is only reachable from `voidLate` after the exists and late checks, and tickets are never burned or re-bought.
- A summary bit is set exactly when its word is non-zero, so `_isMarked` and the search cannot disagree.
- Lateness is permanent, because `crossingTime` only moves earlier.
- Skipping "not before" ids and already-cleared slots changes no state and hides nothing.
- A 1,000-run fuzz matched brute force every time. It mixed buys before, between and after two candidate crossings, proved the later one first, voided random tickets, replaced the proof with the earlier block, voided again and finalized. No in-time slot was ever voided or missed (`testFuzz_voidsAndReplacedProof`).

**Gas**
- `voidLate` creates no storage. About 3,600 dense ids fit in one transaction today.
- `finalize()` with no late slots costs about 142k for the launch config and 1.2–1.3M at the 512-group limit.
- `finalize()` creates a constant 3–5 new slots. `claim` creates 1 per ticket, plus 1 on the first claim. At your ~111k-per-slot figure that is roughly 0.35–0.55M extra for `finalize()` and about 110k extra per claim, none of it unbounded.
- `claim` measured about 66k today, matching the README.

**`refundSeed(to)`**
- It only pays the caller's own seed, which is zeroed before the send.
- Refunds need `winnerCount == 0` and claims need a winner flag, which implies `winnerCount >= 1`, so the two never coexist.
- A `to` that re-enters `refundSeed`, `seed` and `finalize` gets nothing extra (`test_refundSeed_reentrancyThroughTo`).
- The balance always covers all seeds.

**State machine and timing**
- First proof needs `now < deadline + 30h`; no-proof finalize needs `now >= deadline + 30h` and no proof. No block admits both.
- Replacement proofs never extend `finalizeAt`.
- `finalize()` cannot revert except by running out of gas, so no state is stuck.
- The payout snapshot is at least `basePrice` per winner, so it is never re-taken.
- `winnerCount` equals the number of ids for which `isWinner` is true.

**Late tickets and the binary search**
- Late slots are always strictly above the target, given `minHorizon > 0`.
- "Not before" ids rise with purchase time, so the search is exact.
- The `>= crossingTime` and `< t` tests agree for slots and "not before" tickets, including buys in the crossing block.

**Transfers**
- Every Solady path goes through the hook.
- `from = address(0)` cannot use the mint early-return (confirmed, frozen and finalized).
- After finalization a spoofed `from` fails Solady's owner check.
- All four payable ERC721 functions refuse ETH.

**HeaderLib**
- The decoder's bounds and length checks are sound, and the field positions are right.
- Trailing fields are accepted; both real fixtures decode.
- Out-of-window, empty-code and zero-hash cases all revert.
- The real EIP-2935 contract and `BLOCKHASH` paths pass on the fork.

**Pricing, buying, constructor**
- `expWad(0) == 1e18`.
- Slot ids below 2^32 and ids from 2^64 cannot collide in Solady's storage layout.
- The launch deadline is 1 second off the slot grid.
- The 512-group bound is exact.

**Deploy script**
- Without an RPC it reverts `TooCloseToThreshold(2^30)`.
- Against mainnet, forge reads the real 60M gas limit and the dry-run succeeds: about 5.3M gas, final price about 0.197 ETH if launched now.
- A `THRESHOLD` env value is ignored on chain 1.

**tokenURI**
- The name is JSON-escaped, and nothing user-controlled reaches the SVG.

Scratch tests:
- a scratch copy
- a scratch copy
