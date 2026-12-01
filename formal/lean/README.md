# Lean 4 proofs: MomentPool's winner search

This is a machine-checked proof that the winner-selection algorithms in
[`src/MomentPool.sol`](../../src/MomentPool.sol) (commit `1082611`) are correct for **all sizes**:
any number of slots, words, groups and tickets, with no bounds. It is verification only; the
contract is unchanged.

- **No `sorry`, no `admit`, no `native_decide`, no extra axioms.** Every theorem depends only on
  Lean's standard axioms (`propext`, `Classical.choice`, `Quot.sound`). `#print axioms` was run on
  each theorem below.
- **Core Lean 4.36 only:** no Mathlib, no Batteries.

## Build

```sh
cd formal/lean
lake build        # about a minute from scratch; succeeds with no errors and no warnings
```

`lean-toolchain` pins `leanprover/lean4:v4.36.0`, and elan installs it if it's missing.

## What is proven

| # | Theorem (Lean name) | In plain English |
|---|---|---|
| 1 | `inv_empty`, `markTaken_inv`, `clearTaken_inv` (Bitmap.lean) | The summary invariant holds for the empty bitmap and is preserved by `_markTaken` and `_clearTaken`. The invariant: every stored word is a uint256, and a summary bit is set **iff** its word is non-zero. `_clearTaken` preserves it even on an unmarked slot, which is stronger than needed: the contract only clears marked slots. |
| 1′ | `marked_markTaken`, `marked_clearTaken` | `_markTaken(s)` marks exactly `s`, and `_clearTaken(s)` unmarks exactly `s`. Every other slot is untouched. |
| 2a | `takenAtOrBefore_spec` (Search.lean) | Assume the invariant holds and every marked slot is ≥ `firstSlot`. Then for any `s`, `_takenAtOrBefore(s)` finishes within its fuel. It returns **exactly** the greatest marked slot ≤ `s`, or `(false, 0)` if there is none. |
| 2b | `takenAtOrAfter_spec` | Assume the invariant holds and every marked slot is ≤ `lastSlot`. Then `_takenAtOrAfter(s)` returns exactly the least marked slot ≥ `s`, or none. |
| 2′ | `searches_exact`, `SpecBefore.unique`, `SpecAfter.unique` | Both searches are exact when every marked slot lies in `[firstSlot, lastSlot]`, and the specs determine the answer uniquely. |
| 2″ | `downLoop_spec`, `upLoop_spec` | The two `while (words == 0)` loops are correct. Their fuel, one check per group (`g - lowest + 1` and `highest - g + 1`), always suffices. |
| 3 | `laterBoughtBefore_spec` (BinarySearch.lean) | Take any non-decreasing purchase-time sequence and any `n`. `_laterBoughtBefore(t)` returns exactly the length `k` of the prefix bought before `t`: ids `1..k` are before `t`, and ids `k+1..n` are at or after it. |
| 3′ | `laterBoughtBefore_count`, `_empty`, `_all_late`, `_all_in_time` | That length is the number of tickets bought before `t`. Edge cases: `n = 0` gives 0, all late gives 0, all in time gives `n`. |
| 3″ | `laterBoughtBefore_log_fuel` | The loop finishes in at most `log2 n + 1` iterations, with the same answer. |
| 4 | `pickWinners_correct` (Correctness.lean) | **Winner selection.** Under the state facts `Pool.WF`, `_pickWinners(t)`, early stop included, never runs out of fuel. `isWinner` holds **exactly** for the argmin set: tickets that exist, were bought before `t`, and sit at minimal distance from `t`, ties included. `winnerCount` is that set's size, `bestDistance` is the minimal distance, and with no eligible ticket `winnerCount = 0` and `bestDistance = type(uint256).max`. |
| 4′ | `pickWinners_keeps_every_winner` | The early stop never drops a winner or a tie. |
| 4″ | `pickWinners_late_never_wins` | Late tickets never win. Every winner exists and was bought before the target. |
| 4‴ | `pickWinners_eq_noStop` (EarlyStop.lean) | The early stop is a pure optimisation. Without it (walking past every late slot), `_pickWinners` writes the **same** result, field for field. |
| 5 | `late_guess_above`, `late_slot_above` (Winners.lean) | **Late slots lie only above the target.** If `bought ≥ t`, `guess ≥ bought + minHorizon` and `minHorizon > 0`, then `guess > t`. In slot terms: a late slot is `> s = (t - genesis) / slotSeconds`. So the slot `_takenAtOrBefore(s)` returns is always in time, which is why line 411 needs no lateness check. |
| E2E | `reachable_pickWinners_correct` (Reachable.lean) | Theorems 1–5 combined. Start from deployment and apply any sequence of `buy`/`buyMany`/`buyLater`/`proveCrossing`/`proveCrossingNow`/`voidLate`/other calls. At the target `finalize()` picks, the winner search is exact as in Theorem 4. Every `Pool.WF` assumption is discharged here. |
| — | `Reachable.stateInv`, `StateInv.wf`, `slot_in_range`, `eligible_iff_not_late` | The bridge lemmas. Reachable states satisfy the state invariant. Every bought slot lies in `[_firstSlot, _lastSlot]` as the constructor computes them. The spec's "eligible" is the contract's own notion: a ticket exists and is not `isLate`. With no proof, every ticket is eligible. |

`Examples.lean` runs the model on concrete inputs, checked by the kernel: a closest slot above, a
two-slot tie, an early stop at a late slot, a walk past late slots, a "not before" pot share, a
partial count from the binary search, an all-late pool, and a search across 65,536-slot groups. It
also exhibits a reachable state with a ticket, so the hypotheses are not vacuous.

### The specification (Theorem 4)

```lean
def Pool.Eligible (p : Pool) (t : Nat) (k : Ticket) : Prop := p.Exists k ∧ p.boughtTime k < t
def Pool.dist (p : Pool) (t : Nat) (k : Ticket) : Nat := absDiff (p.guess k) t   -- |guess - t|
def Pool.SpecWinner (p : Pool) (t : Nat) (k : Ticket) : Prop :=
  p.Eligible t k ∧ ∀ k', p.Eligible t k' → p.dist t k ≤ p.dist t k'      -- argmin, ties included
```

A `Ticket` is `.slot x` (guess `genesis + x·slotSeconds`) or `.later i` (token `LATER_BASE + i`,
guess `deadline`). The spec's winner count, `specWinnerCount`, counts the spec winners among slots
`0..lastSlot` and ids `1..laterSold`.

### Assumptions of Theorem 4 (`Pool.WF`), each discharged in Reachable.lean

| Field | Meaning | Why it holds (Solidity) |
|---|---|---|
| `slotSeconds_pos` | `slotSeconds > 0` | constructor, line 168 |
| `inv` | summary invariant | Theorem 1 |
| `range` | marked slots lie in `[firstSlot, lastSlot]` | `_buySlot` checks (280-281) + `slot_in_range` |
| `marked_bought` | a marked slot was bought | `_markTaken` only in `_buySlot` (285) |
| `inTime_marked` | a slot bought before `t` is marked | only `voidLate` clears, and only late slots (371); the crossing only moves earlier (343) |
| `minHorizon_pos`, `horizon` | `guess ≥ boughtAt + minHorizon > boughtAt` | line 280; constructor line 172 (≥ 24h) |
| `guess_lt` | `guess < deadline` | line 281 |
| `later_mono` | "not before" purchase times are non-decreasing in id | ids issued in order (263); time never goes backwards |
| `genesis_le`, `le_deadline` | `genesis ≤ t ≤ deadline` | 170, 334, 336, 396-399 |
| `deadline_lt` | `deadline < type(uint256).max` (the `none` sentinel) | `deadline` is a `uint64` |

## Modelling choices

- **Words** are `Nat`s, with the invariant that every stored value is `< 2^256`. Solidity `&`,
  `|`, `<<`, `>>` are Lean's `&&&`, `|||`, `<<<`, `>>>`, which agree with the EVM when nothing
  overflows. No overflow occurs here: shifts are by `< 256`, and slot ids are tiny. `~x` is
  `bnot x = 2^256 - 1 - x`, which is exact for `x < 2^256`. The model keeps the contract's
  `>> 8`, `& 255`, `<< 8 |` literally and proves them equal to `/ 256`, `% 256`, `* 256 +`
  (`shr8`, `and255`, `shl8_or`).
- **`LibBit.fls` / `LibBit.ffs` are modelled by specified meaning, not by Solady's bit tricks.**
  `fls x = Nat.log2 x` and `ffs x` = a linear scan for the lowest set bit. Both return 256 on 0, as
  Solady does. The contract relies on `fls_spec` / `ffs_spec`: the result is a set bit, and every
  set bit is at or below (above) it. Solady's implementations are trusted to meet that spec.
- **Loops** are recursive functions with explicit fuel. Running out returns a distinct
  `Fueled.outOfFuel`, so "the fuel suffices" is proven, not assumed. The fuels are:
  - `g - lowest + 1` for the down loop;
  - `highest - g + 1` for the up loop;
  - `lastSlot - s + 1` for the walk past late slots (each step moves to a strictly higher marked
    slot ≤ `lastSlot`);
  - `laterSold + 1` for the binary search, sharpened to `log2 n + 2` by `laterBoughtBefore_log_fuel`.
- **The `none` sentinel** is `MAX = 2^256 - 1`, as in the contract. Comparisons with it are real
  `Nat` comparisons, and real distances are proven `< MAX`.
- **Storage** is functions `Nat → Nat` (mappings); a write is `update f k v`.

## Line-by-line correspondence

Solidity line numbers refer to `src/MomentPool.sol` at `1082611`.

| Solidity | Lean |
|---|---|
| `_slotBits`, `_wordBits` (102-103) | `Bitmap.slotBits`, `Bitmap.wordBits` (Bitmap.lean:15) |
| `_isMarked` 385-387: `(_slotBits[slot >> 8] >> (slot & 255)) & 1 == 1` | `marked` (Bitmap.lean:27): `testBit (slotBits (slot >>> 8)) (slot &&& 255)` |
| `_markTaken` 309 `w = slot >> 8` · 310 `bits = _slotBits[w]` · 311 `if (bits == 0) _wordBits[w >> 8] \|= 1 << (w & 255)` · 312 `_slotBits[w] = bits \| (1 << (slot & 255))` | `markTaken` (Bitmap.lean:49), the same four steps |
| `_clearTaken` 302 `w` · 303 `bits = _slotBits[w] & ~(1 << (slot & 255))` · 304 store · 305 `if (bits == 0) _wordBits[w >> 8] &= ~(1 << (w & 255))` | `clearTaken` (Bitmap.lean:58) |
| `_upTo` 502-504, `_below` 507-509 | `upTo`, `below` (Bits.lean:25, 28) |
| `LibBit.fls`, `LibBit.ffs` | `fls`, `ffs` (Bits.lean:31, 39), by spec |
| `_takenAtOrBefore` 467 `w` · 468 `bits = _slotBits[w] & _upTo(s & 255)` · 469 `if (bits == 0)` · 470 `g` · 471 `words = _wordBits[g] & _below(w & 255)` · 472 `lowest = _firstSlot >> 16` · 477 `w = (g << 8) \| fls(words)` · 478 `bits = _slotBits[w]` · 480 `(w << 8) \| fls(bits)` | `takenAtOrBefore` (Search.lean:37), line for line |
| loop 473-476 `while (words == 0) { if (g <= lowest) return (false, 0); words = _wordBits[--g]; }` | `downLoop` (Search.lean:27) |
| `_takenAtOrAfter` 485-498 (`~_below`, `~_upTo`, `highest = _lastSlot >> 16`, `ffs`) | `takenAtOrAfter` (Search.lean:64) |
| loop 491-494 `if (g >= highest) return (false, 0); words = _wordBits[++g];` | `upLoop` (Search.lean:55) |
| `_laterBoughtBefore` 456-461 (`mid = (lo + hi + 1) >> 1`, `lo = mid` / `hi = mid - 1`) | `bsearch`, `laterBoughtBefore` (BinarySearch.lean:25, 34) |
| `slotTime` 220-222 | `Pool.slotTime` (Winners.lean:40), `Config.slotTime` |
| `_pickWinners` 409 `none` · 410 `s` · 411 `_takenAtOrBefore(s)` · 412 `dLo` · 413 `laterLive` · 414 `dLater` · 415 `bound` · 417 `_takenAtOrAfter(s + 1)` · 429 `dHi` · 430 `best` · 431 `if (best == none) return` | `pickWinners` (Winners.lean:89), line for line; `orNone` = `has ? d : none`, `minSol a b` = `a < b ? a : b` |
| loop 422-428 `while (hasHi && _getExtraData(hi) >= t) { if (slotTime(hi) - t >= bound) { hasHi = false; break; } (hasHi, hi) = _takenAtOrAfter(hi + 1); }` | `walkUp` (Winners.lean:44) |
| 433-450 (set `belowWins`/`aboveWins`/`laterWins`, slots, `laterCounted`, `bestDistance`, `winnerCount`) | `settle` (Winners.lean:68) |
| storage defaults (106-113) | `Result` field defaults (Winners.lean:57) |
| `isWinner` 528-532 | `Result.IsWinner` (Winners.lean:123); `_exists` is `Pool.Exists` |
| `guessOf` 514-517, `distance` 520-525 | `Pool.guess`, `Pool.dist` (Winners.lean:131, 144) |
| constructor `_firstSlot` 188, `_lastSlot` 189, checks 168-172 | `Config.firstSlot`, `Config.lastSlot`, `Config` fields (Reachable.lean:19-43) |
| `salesOpen` 214-217 + `buy`/`buyMany` → `_buySlot` 278-290 | `Step.buySlot` |
| `buyLater` 259-268 | `Step.buyLater` |
| `_recordCrossing` 332-349 | `Step.prove` |
| `voidLate` 364-376 (one id reaching `_clearTaken`) | `Step.voidLate` |
| `isLate` 353-355 | `State.IsLate` |
| `finalize` target 394-400 | `State.target` |

## Modelling gaps

These are the places where the model abstracts from the EVM:

1. **`fls`/`ffs`** are trusted to meet their spec (Solady's de Bruijn and lookup code is not
   re-verified).
2. **Fixed-width integers.** Slot ids and timestamps are unbounded `Nat`s. The model has no
   uint64/uint96 truncation (`uint64(lo)`, `uint96(block.timestamp)`). In the contract, slot ids
   are `uint64` by `buy(uint64)` and timestamps are far below 2^64, so these casts are the identity.
   Words are bounded by the invariant instead.
3. **Reverts and gas** are not modelled. Every checked subtraction in `_pickWinners` is shown
   non-negative under `Pool.WF` (`t ≥ genesis`, `slotTime(lo) ≤ t < slotTime(hi)`,
   `t ≤ deadline`), and fuel bounds the iterations. Gas costs are not proven.
4. **Reachability model.**
   - `Step` is more permissive than the contract: no `finalized` flag, no proof window, no header
     verification (any qualifying `startTime ≤ ts < deadline` that is earlier, or first), no
     payments. Invariants proven for a superset of behaviours still hold for the contract.
   - `buyMany` is a sequence of `buySlot` steps.
   - Transfers, seeds and claims are `Step.other`: they don't touch this state.
   - `finalize()` is modelled as running `_pickWinners` on the state at that time. After it,
     nothing changes that state, because buys, proofs and voids all revert once finalized.
5. **`startTime > 0` is assumed.** The constructor doesn't check it, but it holds for any real
   start time. `crossingTime == 0` means "no proof", so a proof at time 0 would be ambiguous.
6. **ERC-721 internals are assumed, not modelled:**
   - existence only grows (the pool has no burn);
   - a token's `extraData`, its purchase time, never changes after mint. Solady documents this:
     "Minting, transferring, burning a token will not change the extra data". The pool calls
     `_mintAndSetExtraDataUnchecked` only at mint.
7. **Payouts and refunds** are not modelled. `claim`'s `pot / winnerCount` and `refundSeed` enter
   only through `winnerCount` (`= 0` when nobody can win).

## Findings

**No discrepancy between the Solidity and the specification was found.** The bitmap, both
searches, the binary search and the winner selection, early stop included, are correct for all
sizes.

Side observations:

- The early stop is not just safe; it is invisible. `pickWinners_eq_noStop` shows the stored
  result is identical with and without it.
- `_clearTaken` keeps the invariant even on an unmarked slot, so the `_isMarked` check in
  `voidLate` (line 372) matters for the `Voided` event, not for the bitmap's integrity.
- **Where the README's tie claim comes from.** The README says a tie can only be two slots, one on
  each side. That comes from the configuration, not from the algorithm: the deadline is off the
  slot grid, and the target is a block timestamp on the grid. The algorithm itself counts every
  tie correctly, slot–slot or slot–"not before".

## Sanity check: mutation testing of the model

Ten plausible bugs were injected into the model, one at a time, in a scratch copy. Every one
breaks the proofs (the build fails):

- the early-stop threshold off by one;
- "not before" winners counted as 1;
- `mid = (lo + hi) >> 1` in the binary search;
- `_below` instead of `_upTo` in the first word;
- `g < lowest` instead of `g <= lowest`;
- `minHorizon ≥ 0` instead of `> 0`;
- lateness tested as `>` instead of `>=`;
- `fls` instead of `ffs` in `_takenAtOrAfter`;
- the summary bit cleared on the wrong condition;
- `belowWins` set with `<` instead of `==`.

## Files

| File | Contents |
|---|---|
| `MomentPool/Bits.lean` | uint256 helpers, masks, `fls`/`ffs` and their specs |
| `MomentPool/Bitmap.lean` | bitmap, invariant, `markTaken`/`clearTaken` (Theorem 1) |
| `MomentPool/Search.lean` | the two searches and their loops (Theorem 2) |
| `MomentPool/Count.lean` | finite counting (`countBelow` = `List.countP` over `List.range`) |
| `MomentPool/BinarySearch.lean` | `_laterBoughtBefore` (Theorem 3) |
| `MomentPool/Winners.lean` | `_pickWinners` model, spec, `Pool.WF`, Theorem 5, the walk |
| `MomentPool/Correctness.lean` | Theorem 4 and corollaries |
| `MomentPool/EarlyStop.lean` | the early stop is a pure optimisation |
| `MomentPool/Reachable.lean` | state machine, invariant, `WF` for reachable states, end-to-end theorem |
| `MomentPool/Examples.lean` | kernel-checked concrete runs, and a non-vacuity witness |
