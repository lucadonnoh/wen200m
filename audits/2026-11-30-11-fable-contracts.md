# 11. Claude Fable 5.2, xhigh: contracts review, 2026-11-30

An AI review of the contracts (`src/`, the deploy script), kept as the reviewer wrote it (local paths removed). Line numbers point at the code as it was at the time of the review, not the current code.

- **Result:** lows, info
- **What changed:** Boundary tests for the early stop, cold-storage gas tests, Sepolia genesis in the deploy script

---

**Verdict:** no critical, high or medium findings. The early stop in `_pickWinners` cannot drop a winner or a tie, and `refundSeed(to)` is sound. Five low/info items follow. The suite passes as described (83 offline, 91 with the fork), and the repo is untouched.

## Findings

**1. Low (design argument): the natural prover is paid to delay the proof.** Reasoned.
- **Where:** [MomentPool.sol:214](../src/MomentPool.sol#L214) (`salesOpen`, used by all three buy paths), [README.md:138](../README.md#L138).
- **What:** the README says holders near the moment "have every reason to prove it immediately". They have reason to prove within about 27h, not immediately: every late buy adds to the pot they will take.
- **Scenario:** the limit reaches 200M and stays there. The closest holder waits about 20h before proving. Every direct or bot buy in that time is late, at up to 0.19 ETH each, and goes to that holder. Losing holders gain from the delay too, since they can still sell into stale offers.
- **Fix:** add `if (block.gaslimit >= threshold) revert SalesClosed();` to the buy paths. It need not be sufficient to be useful: it only blocks buys that are late the moment that block is proven, and it also blocks the sniper who buys in a qualifying block. Otherwise, correct the README sentence and run a keeper that calls `proveCrossingNow()`.

**2. Low (site): the 2,000 clearing threshold sits close to the gas cliff.** Confirmed by measurement with cold storage.
- **Where:** [main.ts:444](../frontend/src/main.ts#L444), [README.md:101](../README.md#L101).
- **What:** the walk costs about 6.2k gas per late slot when each sits in its own word, and about 3.3k when dense.

  | Late slots walked | `finalize()` gas |
  |---|---|
  | 1,000 sparse | 6.27M |
  | 2,000 sparse | 12.43M |
  | 3,000 sparse | 18.60M (over the 16.78M cap) |
  | 5,000 dense | 16.75M |

- **Scenario:** 1,999 sparse late slots with nothing closer below. The site shows no "Clear them" button, and `finalize()` needs about 12.4M. That is above the site's own 12M padding budget, and a wallet padding by 1.35x or more builds an invalid transaction.
- **Fix:** decide from `estimateContractGas(finalize)`, as the void batching already does, or lower the count to about 1,500. Re-measure on Sepolia; these are today's prices.

**3. Info: the stop boundary is not pinned by any test.** Confirmed.
- **Where:** [MomentPool.t.sol:879](../test/MomentPool.t.sol#L879).
- **What:** the mutant `slotTime(hi) - t + 12 >= bound` stops one slot early and drops a tie. It passes all 72 offline MomentPool tests, invariants included.
- **Fix:** add two cases. A late slot at `bound - 12` followed by an in-time slot at `bound` must tie. A late slot exactly at `bound` followed by an in-time slot one further must not. Both are `test_A` and `test_B` in the scratch file below.
- **Related:** the gas assertions at lines 681 and 855 measure warm storage. Call `vm.cool(address(pool))` first.

**4. Info: the Sepolia rehearsal uses mainnet's genesis.** Reasoned from the two fixture timestamps.
- **Where:** [DeployMomentPool.s.sol:41](../script/DeployMomentPool.s.sol#L41).
- **What:** Sepolia block times are 0 mod 12 and the mainnet slot grid is 11 mod 12. On Sepolia no slot can equal a block time, so an exact hit and a two-sided tie can never be rehearsed.
- **Fix:** read the genesis time from env off mainnet (Sepolia: 1655733600).

**5. Info: "not before" tickets never stop the walk.** Confirmed.
- **Where:** [MomentPool.sol:415](../src/MomentPool.sol#L415), [README.md:103](../README.md#L103).
- **What:** every slot is before the deadline, so `slotTime(hi) - t < dLater` always. Only `dLo` can trigger the stop. With only "not before" tickets in time, the whole pile is walked (300 sparse slots cost 2.03M).
- **Fix:** none needed in code; it is harmless. Drop "or among the 'not before' tickets" from the comment and the README.

## Checked and fine

- **Early stop:**
  - A 20,000-run differential fuzz against brute force found no mismatch. It covers dense ties, off-grid targets, two proofs, voids and the no-proof path.
  - The boundary cases pass: `bound == none`, target at the deadline, the last slot and group, and a first slot above that is in time but farther.
  - There is no underflow, because `hi >= s + 1`.
  - `best`, `winnerCount` and `isWinner` agree in every case.
- **Worst-case gas:** unchanged when nothing below is closer (the table above). With something closer below, about 100k whatever the pile.
- **`refundSeed`:**
  - It follows checks-effects-interactions and is `nonReentrant`.
  - It is exclusive with `claim`: `winnerCount == 0` exactly when no ticket is a winner.
  - `to` set to the pool reverts and keeps the seed.
  - The balance always covers all seeds.
- **Late tickets:**
  - The binary search is monotone.
  - Voids stay valid when an earlier proof replaces the crossing.
  - The bitmap summary invariant holds.
- **Transfers:**
  - Every public path goes through the hook.
  - `from == address(0)` cannot bypass it.
  - Operators are blocked after finalization.
- **Proofs:**
  - A first proof and a no-proof finalize are mutually exclusive by timestamp.
  - `proveCrossingNow` marks same-block earlier buys late.
- **HeaderLib:**
  - The hash binds the header to its own block number.
  - The EIP-2935 range and empty-return cases are handled.
  - Real mainnet and Sepolia Glamsterdam headers decode.
- **Pricing and constructor:**
  - The price is monotone and capped.
  - The launch config spans 31 groups.
  - The deadline is 1s off the grid.
- **Deploy script:**
  - Simulated against mainnet, it passes the guard at 60M.
  - Run locally, it reverts `TooCloseToThreshold`.
  - Runtime size is 18,269 bytes.
- **tokenURI:** no user-controlled text reaches the SVG, and the name is JSON-escaped.

Throwaway tests, outside the repo:
- Diff.t.sol (a scratch file, not kept)
- Edge.t.sol (a scratch file, not kept)
