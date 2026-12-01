# 01. Claude Fable 5.2, xhigh: contracts review, 2026-11-29

An AI review of the contracts (`src/`, the deploy script), kept as the reviewer wrote it (local paths removed). Line numbers point at the code as it was at the time of the review, not the current code.

- **Result:** 2 medium
- **What changed:** Winners are now found on chain at finalization (no submission window)

---

# Review of MomentPool, HeaderLib and the deploy script

No critical or high findings. I found no way to forge a header, double-pay, block another winner's claim, or brick the launch deployment. The two medium findings are both in the winner-search step, where `submit` decides who gets paid.

"Confirmed" means I ran it in a throwaway project outside the repo: a scratch copy (18 tests pass, including one mainnet fork test). The repo itself is untouched apart from `forge build` output.

Paths below are relative to a scratch copy.

## Findings

### 1. Medium, confirmed: co-winners that are not individually submitted get nothing
- **Where:** `src/MomentPool.sol:287-304` (`submit`), `:306-308` (`isWinner`), `:319` (payout).
- **What's wrong:** a ticket only wins if it is itself submitted inside the window. The README (line 17) says "Everyone holding it splits the pot". Co-winners also have no reason to submit each other, since each omission raises their own share.
- **Scenario:** Alice, Bob and Carol each hold a "not before" ticket and no crossing happens. After `finalize()`, only Alice's ticket is submitted. Three days later Alice claims the whole pot (`3 * PRICE`). Bob's `claim` reverts `NotWinner` although his distance is 0. The same applies to a two-slot tie.
- **Fix:** treat "not before" tickets as one class. When any of them is submitted with `d <= bestDistance`, record a `laterRound = bestRound` and add `laterSold` to `winnerCount`; `isWinner` then checks `laterRound` for ids ≥ `LATER_BASE`. At minimum add `submitMany(uint256[])` and correct the README. A tie submit costs about 27k execution gas, so batching is cheap.

### 2. Medium, confirmed: anyone can start the 3-day window with a junk ticket, and a non-closest ticket can take the whole pot
- **Where:** `src/MomentPool.sol:289-290`, `:313`.
- **What's wrong:** the window starts at the first submission of any ticket, and nothing on-chain checks that the best ticket was ever submitted. The winner must act (or be acted for) within about 4 days of the proof, at a moment an adversary picks.
- **Scenario:** Alice holds the exact crossing slot. Mallory holds a slot 100 days away and there is a 5 ETH seed. Mallory calls `finalize()` and `submit(junk)` in one transaction. Nobody submits Alice's ticket for 3 days. `submit(best)` then reverts `WindowClosed`, Mallory claims 5.001 ETH, and Alice's `claim` reverts `NotWinner` with distance 0.
- **Fix:** the cheap option is a much longer `SUBMISSION_WINDOW` (14–30 days costs only delay) plus a frontend or keeper that auto-submits the best ticket. The trustless option is a bitmap of taken slots written at buy time, so `submit` can verify no taken slot lies closer to the target and no window is needed.

### 3. Low, reasoned: the 24h correction period does nothing once the true first block is older than 8191 blocks
- **Where:** `src/MomentPool.sol:240-253`, `src/lib/HeaderLib.sol:41-49`.
- **What's wrong:** this is the sharper form of the README's known limitation. A prover can wait until their preferred block is the oldest one still in the history window (`block.number - 8191`) and prove it then. Every earlier qualifying header is already unprovable, so the recorded moment is locked the instant it is proven.
- **Scenario:** the crossing is at C0 and nobody proves it for 27.3h. From then on the earliest provable moment drifts 12s later per block. Bob holds C0+2d and Alice holds C0−1d. If Alice sleeps past C0+0.5d+27.3h, Bob proves the oldest in-window block after the midpoint and wins. The README's "those guesses are at least 7 days off" is therefore not a guarantee for tickets bought after an unproven crossing.
- **Fix:** the parent-hash walk the README already mentions (field 0 is `parentHash`), anchored and chunked across transactions. Otherwise state the drift explicitly in the README. Not executed because `MockHistory` does not model the window.

### 4. Low, confirmed: a post-deadline proof delays finalization by up to 24h, once
- **Where:** `src/MomentPool.sol:245-246`, `:259-265`.
- **What's wrong:** a header with `timestamp >= deadline` cannot change the target, but as the first proof it still sets `finalizeAt = now + 24h`.
- **Scenario:** there is no crossing before the deadline. At `deadline + 24h - 1`, someone proves a block stamped `deadline + 23h`. `finalize()` reverts `NotFinalizable` until `deadline + 48h - 1`, and the target is still the deadline. A second proof does not extend it again.
- **Fix:** `if (h.timestamp >= deadline) revert` in `proveCrossing`. Nothing is lost, and the clamp in `finalize` becomes dead code.

### 5. Low: `buyMany` is griefable and has a practical size limit
- **Where:** `src/MomentPool.sol:188-198`.
- **What's wrong:** one taken slot reverts the whole batch, so buying a single slot in someone's range ahead of them kills their transaction (reasoned). Gas is about 28k per slot, so roughly 590 slots, about 2h of coverage, fit under the 16,777,216 per-transaction gas cap (gas measured at n = 100 and 300; the cap figure is from my recollection of EIP-7825).
- **Scenario:** Alice sends 300 slots. Mallory front-runs with one of them at the ticket price. Alice's transaction reverts `SlotTaken` and she pays gas for nothing.
- **Fix:** add an optional skip-taken mode that refunds skipped slots, and have the frontend chunk batches.

### 6. Info, confirmed: ETH can enter through Solady's payable `approve` / `transferFrom` / `safeTransferFrom`
- **Where:** `lib/solady/src/tokens/ERC721.sol:202,252,313,330`; README line 67 lists only `SELFDESTRUCT`.
- **What's wrong:** ETH attached to these calls bypasses `seed()`. Before the first claim it joins the pot; after it, it is stuck forever.
- **Scenario:** 1 ETH attached to a `transferFrom` after the first claim stays in the pool permanently.
- **Fix:** override these functions to reject `msg.value`, or document it.

### 7. Info, confirmed: a claimed ticket looks identical to an unclaimed one and stays transferable
- **Where:** `src/MomentPool.sol:312-322`, `:344`.
- **What's wrong:** `tokenURI` shows neither winner nor claimed status.
- **Scenario:** a seller lists a winning ticket and front-runs the sale with `claim()`. The buyer receives a spent ticket.
- **Fix:** put winner and claimed status in the metadata and the frontend.
- **Related:** a winning token parked in the pool itself or in a contract that cannot receive ETH leaves its share stuck. That is self-inflicted and does not block other winners.

### 8. Info: deploy script
- **Where:** `script/DeployMomentPool.s.sol:16`.
- **What's wrong:** there is no `block.chainid == 1` guard, and `startTime` is the simulation block's timestamp, slightly before the deploy block (harmless).
- **Scenario:** running it against Sepolia, which is already at 200M, deploys a pool that can be proven and closed immediately.
- **Fix:** `require(block.chainid == 1)` and log `maxPrice()` after deploy.
- **Not a brick risk:** it fails safely with `BadConfig` if run after 2027-01-30 or without `--rpc-url`. Deployment uses 3.27M gas and the runtime is 14,419 bytes.

### 9. Info, reasoned: fork assumptions baked into an immutable contract
- **Where:** `src/lib/HeaderLib.sol:17-20`, `src/MomentPool.sol:168-170`.
- **What's wrong:** the contract assumes 12s slots, a keccak-of-RLP block hash, and field positions 8/9/11/15.
- **Scenario:** if a fork before settlement changes header hashing or the `gasLimit` field, the crossing becomes unprovable and "not before" wins by default. A slot-time change would break "token id = beacon slot" and make 6s ties common.
- **Fix:** none in code; state it in the README.

### 10. Info, confirmed: `salesOpen()` stays true after sales have effectively ended
- **Where:** `src/MomentPool.sol:163-165`.
- **What's wrong:** it returns true after `deadline - 7 days`, and even after the deadline, although nothing can be bought.
- **Fix:** frontend only, or add the horizon check to the view.

## Checked and fine

- **State machine:**
  - No submit before finalize, and no claim before the window ends.
  - Submit and claim are disjoint at `t == submissionEnd`.
  - Proofs are rejected after finalize.
  - `finalizeAt` is set only once, and replacement is earlier-only.
  - A window can only be opened by a successful submit, so `winnerCount >= 1` whenever claims are possible.
- **Settlement edge cases:**
  - A crossing before `startTime` is rejected.
  - A crossing at or after the deadline clamps to the deadline.
  - With no tickets, seeds are refundable and `submit` cannot be called.
  - With only "not before" tickets, they win at any distance.
  - Round logic handles ties and replacement correctly.
- **Funds:**
  - Claims are per-token pulls, so no winner can block another.
  - No double pay: `claimed` flag, `nonReentrant`, and `winnerCount` frozen at claim time.
  - The `payout == 0` re-snapshot path cannot overpay.
  - Dust under `winnerCount` wei stays behind.
  - With no submission at all, funds are not stuck, because anyone can submit later.
- **Transfers between submit and claim:** the current owner claims; an approved operator cannot.
- **HeaderLib decode:**
  - Fuzzed garbage and mutated headers only ever revert with `BadRlp` or empty data (calldata slice out of bounds).
  - Fields over 32 bytes and list-typed integer fields are rejected.
  - Leading zeros and non-canonical long-form lengths are accepted. That is harmless, because the lookup uses the header's own number and the bytes must be the exact preimage of that block's hash.
  - Truncation, trailing bytes and oversized lengths are rejected.
- **EIP-2935 on a mainnet fork:**
  - `n-1`, `n-256`, `n-257` and `n-8191` return hashes matching the RPC.
  - `n-8192`, `n`, `n+1`, `0` and `uint256.max` revert `OutOfWindow`.
  - A revert, empty return or zero hash from the history contract is handled.
- **Pricing:**
  - `expWad` input is about 5.94 for the launch config.
  - `price()` cannot revert at runtime if the constructor passed, and stays ≤ `maxPrice` (fuzzed).
  - `capTime == startTime` gives a flat price.
  - Absurd configs revert in the constructor, with `MulWadFailed` or `ExpOverflow` rather than `BadConfig`.
- **Buying:**
  - A duplicate slot in one batch reverts the whole batch.
  - A guess exactly at `now + 7d` is allowed; one slot earlier is rejected.
  - The deadline is 1s past a slot boundary, so the last slot is `deadline - 1` and "not before" tickets never tie with slot tickets.
  - `uint64` casts are lossless, and slot ids cannot collide with "not before" ids.
  - Refunds follow checks-effects-interactions under `nonReentrant`. The unguarded functions make no external call except the history staticcall.
- **tokenURI:** no user text reaches the SVG, the name is JSON-escaped, and it reverts for nonexistent ids.
- **Script values:** deadline and cap decode to 2027-08-31 and 2027-01-30 00:00 UTC, and genesis is correct.
