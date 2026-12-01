# 07. Claude Fable 5.2, xhigh: contracts review, 2026-11-30

An AI review of the contracts (`src/`, the deploy script), kept as the reviewer wrote it (local paths removed). Line numbers point at the code as it was at the time of the review, not the current code.

- **Result:** lows
- **What changed:** Voids create no storage; Sepolia rehearsal

---

# Review: wen 200M? (`MomentPool`, `HeaderLib`, deploy script)

**No critical, high or medium findings.** The new `ProofWindowClosed` rule is correct and closes the race unconditionally. I found one low issue and three info notes; the low one is about gas assumptions, not contract logic.

Nothing in the repo was edited. `forge test` gives 77 passed / 8 skipped offline and 85 passed with the RPC.

## Findings

### 1. Low: `voidLate` gas figures and the 500-id batch assume today's pricing

- **Where:** [README.md:100-106](../README.md#L100), [README.md:149](../README.md#L149), [MomentPool.sol:370](../src/MomentPool.sol#L370) (`voided[id] = true`), and the site's `VOID_BATCH = 500` at [main.ts:445](../frontend/src/main.ts#L445) (out of scope, but that's where the constant lives).
- **What's wrong:** each void writes a new storage slot. On Sepolia, which already runs Glamsterdam at a 200M limit, a new slot costs about 111k gas, against 22k on mainnet today. If mainnet reaches 200M under the same rules, every `voidLate` call will run at that price.
- **Measured (confirmed):**

  | | Today's rules (forge, cold storage) | Sepolia, real pool bytecode via `eth_estimateGas` |
  |---|---|---|
  | `voidLate` per id | 26.8k to 29.1k | about 114k |
  | `voidLate(500)` | 13.4M to 14.5M (80 to 87% of the 16.78M cap) | about 57M |
  | `buyMany` per extra slot | about 28k (README figure, not re-measured) | 118k, or 229k when it opens a new 256-slot word |
  | `finalize()` per late slot skipped | 3.0k to 5.8k | not run there; cold reads still cost about 2.1k |

- **Failure scenario:** a pile of roughly 2,900 to 5,600 late slots pushes `finalize()` past the cap. The site offers "Clear 500", which needs about 57M gas. The Sepolia RPC I used refuses simulations above 50M (`gas required exceeds: 50000000`), so `simulateContract` errors and the rescue button fails when it's needed. Under today's rules the same batch sits close enough to the 16.78M cap that a wallet padding the gas limit by 20% or more would push it over.
- **Impact:** settlement is delayed, not locked. Anyone can call `voidLate` directly with a smaller batch, and the pile costs the attacker far more than the rescue.
- **Fix:**
  - Don't hard-code 500. Size the batch from an estimate, or start near 100 and halve on failure.
  - Mark the README gas numbers as today's pricing.
  - Optional contract change (needs your re-audit): for slot ids, use the cleared bitmap bit as the "already voided" marker and drop the `voided` write. A void then creates no state. `isWinner` doesn't need `voided`, since a late ticket is never selected.
- **Status:** gas numbers confirmed; the wallet-padding point is reasoned.

### 2. Info: the deploy script can't deploy to Sepolia at all

- **Where:** [DeployMomentPool.s.sol:10](../script/DeployMomentPool.s.sol#L10) (comment), [DeployMomentPool.s.sol:26](../script/DeployMomentPool.s.sol#L26) (guard).
- **What's wrong:** the comment gives Sepolia as the case for `ALLOW_ANY_CHAIN=true`, but the gas guard has no override. With the flag set, the script reverts `TooCloseToThreshold(199999809)`.
- **Why it matters:** forge's local EVM doesn't model Glamsterdam gas, so Sepolia is the only place to rehearse the real rules, and the script blocks it.
- **Fix:** take the threshold from an env var for non-mainnet chains, or reword the comment.
- **Status:** confirmed.

### 3. Info: "~27.3h" is today's mainnet figure

- **Where:** [MomentPool.sol:58-61](../src/MomentPool.sol#L58), [README.md:35](../README.md#L35), [README.md:125](../README.md#L125).
- **What I measured:** the last 8,191 blocks span 27.38h on mainnet (0.27% missed slots) and 29.23h on Sepolia (6.58% empty slots).
- **Why it matters:** the pre-rule race at deadline + 30h was close to reachable under Glamsterdam, so `ProofWindowClosed` is doing real work. No code change needed.
- **Related doc drift:** [MomentPool.sol:31-33](../src/MomentPool.sol#L31) says earlier headers are accepted "for the next FINALIZATION_DELAY". The code and README accept them until `finalize()` is called.
- **Status:** confirmed.

### 4. Info: `transferable()` returns true for ids that don't exist

- **Where:** [MomentPool.sol:554-557](../src/MomentPool.sol#L554).
- **What's wrong:** before finalization the view returns true for any id. It's cosmetic: the transfer itself still reverts `TokenDoesNotExist`.
- **Fix:** add `_exists(tokenId) &&` if the site relies on the view.
- **Status:** confirmed.

## The three `ProofWindowClosed` questions

- **Is a valid crossing lost that shouldn't be?** No.
  - At normal slot rates the history window (about 27.4h) expires before deadline + 30h, so the rule never binds.
  - It binds only above roughly 9% empty slots, and then it still leaves 30h, more than the normal window.
  - A first proof at exactly deadline + 30h is refused and `finalize()` passes in that block.
  - `proveCrossingNow` is already stopped by `AfterDeadline`.
- **Can a replacement after deadline + 30h cause harm?** No.
  - `finalizeAt` is written only in the first-proof branch, so a replacement can't delay finalization (confirmed).
  - A replacement only moves the target to an earlier real block.
  - Tickets have been frozen since the first proof, and voided tickets stay late because the crossing only moves earlier.
- **Is "no block admits both" unconditional?** Yes. Both checks compare the same `block.timestamp` against the same constant, one with `<` and one with `>=`. A 1,000-run fuzz over deadline − 2d to deadline + 90h found exactly one of the two possible in every block, in either order.

## Checked and fine

**Confirmed by running**
- Winner search matches brute force over 5,000 fuzz runs with late slots across words and groups, random voids, and a replacement proof that makes more tickets late.
- Header proofs work on live post-Glamsterdam Sepolia with the real pool bytecode (`eth_call` with state override):
  - A 200M block 300 back is accepted through EIP-2935.
  - Blocks at −3 and −200 (BLOCKHASH) and at −5000 and −8191 (EIP-2935) pass the canonical check.
  - −8192 gives `OutOfWindow`, and a one-bit-corrupted header gives `NotCanonical`.
  - The 23-field header and the 8,191 window are unchanged, and timestamps are still on the 12s grid.
- Seeds added after the proof are refunded when every ticket is late; the late money stays.
- The deploy script reverts without an RPC and passes against mainnet (limit 60M, final price about 0.197 ETH).
- `tokenURI` is valid JSON and well-formed SVG in every state, including a name with quotes, backslash, `<>` and a newline.
- Slither reports only timestamp, equality and costly-loop notes, as the README says.

**Reasoned**
- **Payout:** nothing leaves the pool between finalization and the first claim, so the snapshot can't be lowered. The payout is at least 1 wei, so it's set once. Refunds and claims are mutually exclusive on `winnerCount`.
- **Forced ETH:** only `payout` reads the balance. Seed refunds use recorded amounts.
- **Late tickets:**
  - A late slot can never be on the below side, since a guess is at least `minHorizon` after its purchase.
  - `voided` is always a subset of late.
  - The first `laterCounted` "not before" ids are never voided.
- **Bitmap:** the summary-bit invariant holds through mark and clear, so `fls`/`ffs` never see zero. Search bounds at the first and last group are right, including the no-proof case.
- **Transfers:**
  - All three transfer entry points go through the hook.
  - `msg.sender == from` holds through `safeTransferFrom`.
  - Claimed winners can't move.
  - No reentrancy path changes state usefully during refunds, claims or receiver callbacks.
- **`HeaderLib`:** the bytes are fixed by the hash, so lenient decoding isn't exploitable. A missing history contract, a zero hash and future block numbers all revert.
- **Pricing and constructor:** the exponent bound is checked at the cap and is monotone below it. The 512-group bound and the off-grid deadline are correct, and the launch deadline is 1 mod 12.

## A data point for the buys-only `block.gaslimit` decision

On Sepolia, 200 of the last 400 blocks were at or above 200M; the rest dipped just under. A per-buy check would let about half of post-crossing buys through in that regime, which supports the README's reasoning that a proof is the only firm stop.

Throwaway tests and scripts are in a scratch copy (`copy/test/Review.t.sol`, `copy/test/Review2.t.sol`, `est.py`, `hdr.py`).
