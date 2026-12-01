# 06. Claude Fable 5.2, xhigh: contracts review, 2026-11-30

An AI review of the contracts (`src/`, the deploy script), kept as the reviewer wrote it (local paths removed). Line numbers point at the code as it was at the time of the review, not the current code.

- **Result:** lows
- **What changed:** No first proof after deadline + `NO_PROOF_DELAY`

---

# Review: wen 200M? (`MomentPool`, `HeaderLib`, deploy script)

**Verdict: no critical, high or medium findings.** Two lows and two infos. The repo is untouched; everything ran in a scratch copy. All 84 tests pass, fork tests included.

## Findings

### 1. Low: `NO_PROOF_DELAY` is a time bound on a block-count window, so the race reopens at 9% empty slots

- **Where:** [MomentPool.sol:61](../src/MomentPool.sol#L61), [MomentPool.sol:376](../src/MomentPool.sol#L376), [MomentPool.sol:335](../src/MomentPool.sol#L335), and the claim at [README.md:36](../README.md#L36).
- **What's wrong:** EIP-2935 serves block B in blocks B+1 to B+8191. `block.number` only advances on produced blocks, so empty slots stretch the window in time. 30h is 9000 slots; the window covers them once 810 are empty.
- **Scenario:**
  1. The last block before the deadline crosses 200M and nobody proves it for 30h.
  2. At least 810 of the 9000 slots after the deadline are empty (9.0%).
  3. In the first block at or after deadline + 30h, both `finalize()` and `proveCrossing(header)` are valid.
  4. If `finalize()` lands first, the "not before" tickets win and the true crossing is shut out. If the proof lands first, the slot wins. Transaction order decides the pot.
- **Later proofs:** the same condition lets a first proof land hours after deadline + 30h if nobody has called `finalize()`. I proved one at +40h with 32% empty slots.
- **Plausibility:** low. I measured mainnet at 0.28% empty slots over the last day, 0.30% over 30 days and 0.43% over about a year, so 9% for 30h is 20 to 30 times baseline. It would take a major client bug lasting over a day. From memory, not checked: the worst multi-hour incident I know of (Dec 2025) missed about 250 slots, against the 810 needed. After Glamsterdam, withheld ePBS payloads also count as empty slots, as far as I understand it. A crossing earlier than the last block needs even more empty slots.
- **Nothing else depends on the old 24h:**
  - `finalize()` is the only user of the constant, and the frontend reads `NO_PROOF_DELAY` from the contract.
  - `minHorizon >= FINALIZATION_DELAY` is unrelated; the search only needs `minHorizon > 0`.
  - The post-deadline freeze just lasts 6h longer, and seeds stay open until `finalize()`.
  - A proof between +24h and +30h sets `finalizeAt` to proof time + 24h. By then no earlier block is provable, so it is only a delay.
- **Fix:** in `_recordCrossing`, reject a first proof once `block.timestamp >= deadline + NO_PROOF_DELAY` (replacements of an existing proof stay allowed). Then no block admits both calls and the README sentence holds unconditionally. Otherwise, soften the README to "unless about 9% of slots are empty".
- **Status:** confirmed, against the real EIP-2935 bytecode fetched from mainnet. 809 empty slots gives `OutOfWindow`; 810 gives the race in both orders.

### 2. Low (design, the item you're weighing): add the buys-only `block.gaslimit` check

- **Where:** [MomentPool.sol:212](../src/MomentPool.sol#L212), used by `buy`, `buyMany` and `buyLater`.
- **What's wrong:** a purchase has no expiry and no gas-limit check, so an honest buy that lands in or after the crossing block is late at mint and its ETH stays in the pot.
- **Scenario:** the limit reaches 200M at block X and stays there. Alice's 100-slot cart, signed minutes earlier at the cap price, lands in X+2 before anyone proves. She pays about 19 ETH for tickets that can never win.
- **Fix:** revert with `SalesClosed` when `block.gaslimit >= threshold`. It costs 2 gas. The README's objection (the limit can dip) only means the check is not sufficient alone; it complements the proof. Late tickets could then only be minted in dip blocks, which also removes most of the late-pile surface.
- **Test impact:** forge's default block gas limit is above 200M, so the suite would need `block_gas_limit` in `foundry.toml` and `vm.blockGasLimit` in the `proveCrossingNow` tests.
- **Status:** reasoned.

### 3. Info: the deploy guard and `startTime` are fixed at simulation time, not on-chain

- **Where:** [DeployMomentPool.s.sol:24](../script/DeployMomentPool.s.sol#L24) and [DeployMomentPool.s.sol:31](../script/DeployMomentPool.s.sol#L31).
- **What's wrong:** the 1% guard runs in the script and `startTime` is baked into the constructor arguments. Nothing re-checks when the transaction is mined.
- **Scenario:** the limit is at 197.9M and climbing, and signing or inclusion takes more than about 10 blocks. The pool deploys after the crossing with `startTime` before it, is provable at once, and never sells a ticket. No user funds are at risk; it is a dead pool.
- **Fix:** optionally revert in the constructor when `block.gaslimit >= threshold`. That makes the guard atomic and has the same test impact as finding 2.
- **Status:** confirmed for the script's behaviour. Against mainnet (60M today) the simulation passes. Without `--rpc-url` it always reverts with `TooCloseToThreshold(1073741824)`, which is worth a line in the script comment.

### 4. Info: no test exercises the reason for `NO_PROOF_DELAY`

- **Where:** [HeaderUtils.sol:81](../test/utils/HeaderUtils.sol#L81) and [MomentPool.t.sol:322](../test/MomentPool.t.sol#L322).
- **What's wrong:** `MockHistory` answers for any block number, so the 8191-block window is never enforced. The regression test for this change would pass even if the window were longer than 30h.
- **Fix:** etch the real 2935 bytecode, write the hash with a prank from the system address, and assert `OutOfWindow` at deadline + 30h. My throwaway version is at a scratch copy (the scratchpad may be cleared).
- **Status:** confirmed.

## Checked and fine

- **State machine:**
  - `finalize()` cannot revert except on gas.
  - There is no double pay: winners are distinct, `claimed` is set before the send, and a claimed ticket cannot move.
  - `payout` is snapshotted once and nothing but claims removes ETH afterwards.
  - `refundSeed` and `claim` are mutually exclusive on `winnerCount`.
  - `seed()` closes at finalization.
- **Late tickets:**
  - Late slots are strictly above the target, so skipping only on the upper side is right.
  - Lateness only grows as the crossing moves earlier, so a void is never wrong.
  - A voided "not before" ticket always has an index above `laterCounted`.
  - The binary search predicate is monotone, including several buys in the crossing block.
- **Bitmap search:**
  - The 255 and 0 bit edges, word and group boundaries, a target in the first or last group and `hi + 1` past the last slot all behave.
  - The summary-bit invariant holds through `voidLate`.
- **Gas, measured with cold storage:**

  | Case | Gas |
  |---|---|
  | `finalize`, launch config, no late slots | 142k execution |
  | Each late slot, adjacent | about 3.0k |
  | Each late slot, one per 256-slot word | about 5.8k |
  | `finalize` with 3000 late slots, one per word | 17.4M (over the 16.78M cap) |
  | `voidLate`, 500 ids | 13.4M to 14.5M |
  | `voidLate`, 600 ids, one per word | 17.45M (over the cap) |
  | `finalize`, 512-group season, empty walk | 1.29M |

  These match the README, and the site's batch of 500 fits.
- **Transfer rule:**
  - Passing `from = address(0)` reaches the hook's mint branch but Solady's owner check rejects it.
  - Dirty address bits are rejected by the ABI decoder.
  - Both `safeTransferFrom` overloads go through the overridden `transferFrom` once.
  - The boundaries at deadline − 1, the deadline and deadline + 30h − 1 are correct.
  - After finalization operators and approvals are dead.
- **`proveCrossingNow` and `HeaderLib`:**
  - The casts are safe.
  - The current block can never be earlier than a proven one.
  - Field positions match Prague and Glamsterdam headers.
  - Lenient RLP is harmless because the bytes are fixed by the hash.
  - An address with no code or a zero hash gives `OutOfWindow`.
- **Pricing and buying:**
  - `expWad` and `mulWad` cannot overflow below the cap.
  - Refunds are exact.
  - `buyMany` skips taken and repeated slots.
  - Removing `GuessTooSoon` from `buyLater` is equivalent to the `salesOpen()` check.
- **Constructor and script:** the 512-group bound is exact, the deadline is 1s off the slot grid, and both hard-coded dates are correct.
- **`tokenURI`:** the name is JSON-escaped, the status logic is consistent with `isLate` and `isWinner`, and it reverts for nonexistent ids.
