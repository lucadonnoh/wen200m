# 05. Claude Fable 5.2, xhigh: contracts review, 2026-11-30

An AI review of the contracts (`src/`, the deploy script), kept as the reviewer wrote it (local paths removed). Line numbers point at the code as it was at the time of the review, not the current code.

- **Result:** lows
- **What changed:** `NO_PROOF_DELAY`, gas notes, stricter deploy guard

---

**Verdict:** no critical, high or medium findings. Two lows and four info items, ranked below. The late-ticket logic, `proveCrossingNow`, the owner-only rule against approval-based venues, the bitmap search and the claim accounting all held up.

Baseline in a scratch copy: 75 pass offline, 83 pass with `MAINNET_RPC_URL=https://eth.drpc.org`. The scoped files in the repo are byte-identical to the copy I reviewed, and nothing in the repo was touched.

## Findings

### 1. Low: a stale listing in an escrow-type venue still sells the winner at finalization (confirmed)

- **Where:** `src/MomentPool.sol:552-556` (`_beforeTokenTransfer`), `README.md:147-149`.
- **What's wrong:** the owner-only rule kills approval-based orders (Seaport, conduits, operators). A ticket deposited in an escrow-type venue is owned by the escrow, so the escrow's hand-over to a buyer is an owner-direct move and passes. The freeze also blocks the escrow's hand-back, so the lister cannot pull the listing between the proof and finalization.
- **Scenario:**
  1. Alice lists her slot in a fixed-price escrow at 0.01 ETH before the crossing.
  2. The crossing is proven and her slot is the winner. Her `cancel` reverts with `NotTransferable`.
  3. 24h later a sniper does `finalize()` + escrow `buy` + `claim` in one transaction and takes the 5.001 ETH pot for 0.01 ETH.
- **Fix:** no clean on-chain fix; blocking contract-held moves after finalization would strand winners inside escrows. Document it next to the existing README line ("a contract holding an unclaimed winner can move it itself") and have the site warn. The same class covers pre-signed smart-account or EIP-7702 intents, where the account itself is `msg.sender`; that part is reasoned, not run.

### 2. Low: a pile of late slots can push `finalize()` past the per-transaction gas cap; `voidLate` always rescues it (confirmed)

- **Where:** `src/MomentPool.sol:389` (skip loop), `:349-361` (`voidLate`), `README.md:97-98` and `:150-152`.
- **What's wrong:** the binding limit is the EIP-7825 per-transaction cap of 16,777,216 gas, not the block gas limit. Each late slot the loop passes costs real gas.

| Measurement (cold storage, `--isolate`) | Gas |
|---|---|
| `finalize()`, launch config, no late slots | 165,507 |
| Per late slot, contiguous | about 2,960 |
| Per late slot, one per 256-slot word | about 5,765 |
| `voidLate`, per slot | 27,217 |
| 512-group config, no late slots | 1.24M to 1.29M |
| 512-group config, a late slot in each of 511 groups | 4.19M |

- **Scenario:** about 2,880 late slots at one per word, or about 5,600 contiguous, put `finalize()` over the cap.
  - It needs a thin market: late slots sit at least 7 days above the target, and the loop stops at the first in-time slot above it.
  - The attacker pays about 1.4 ETH at the base price and about 550 ETH at the capped price, all of which goes to the pot.
  - In my run, 3,800 late slots made `finalize()` fail at 16,777,216 gas. Voiding them took 103.4M gas over 10 calls, after which `finalize()` cost 165,507 and the honest ticket won.
- **Can it get stuck:** no. Every slot the loop skips passes `voidLate`'s check, an earlier proof never makes a late ticket in-time, and `finalize()` has no deadline.
- **Fix:**
  - Correct the README: "at most about 200k" only holds without late slots, and the limit that matters is the 16.78M transaction cap.
  - Make sure the site can build `voidLate` batches (about 600 ids fit in one transaction).
  - Optional: a resumable `finalize`.

### 3. Info: the case for a `block.gaslimit` check on buys only (reasoned)

- **Where:** `src/MomentPool.sol:224-262`, `README.md:121-127`.
- **Argument:** you ruled this out because the limit can dip, so the check can't close sales. Agreed, but on buys it does a different job: it turns "silently late, money kept" into a revert in every qualifying block.
- **Scenario:** the crossing block's builder orders pending honest buys ahead of `proveCrossingNow()`. Each one is late and its price (up to 0.19 ETH) stays in a pot the builder may be about to win.
- **Fix:** `if (block.gaslimit >= threshold) revert SalesClosed();` in the three buy functions; leave transfers alone. It also shrinks finding 2, since late slots could then only be created in dip blocks. The catch is that unit tests run at forge's 2^30 block gas limit, so the test setup would need a lower limit.

### 4. Info: no-proof finalization can race a valid proof (confirmed)

- **Where:** `src/MomentPool.sol:371-373`, `README.md:115`.
- **What's wrong:** from deadline + 24h, `finalize()` (target = deadline, "not before" wins) and a proof of a qualifying block from the last ~3.3h before the deadline are both valid; whichever lands first decides the winner.
- **Scenario:** a crossing at deadline − 2h that nobody has proven by deadline + 24h. `finalize()` first gives the "not before" ticket the win; the proof first gives the slot ticket the win.
- **Fix:** document that the effective window is 24h for crossings near the deadline, or finalize the no-proof path at deadline + 28h.

### 5. Info: deploy script guard (confirmed and reasoned)

- **Where:** `script/DeployMomentPool.s.sol:23`, `:30`.
- **Confirmed:** without `--rpc-url` the script always reverts with `AlreadyCrossed(1073741824)`, because forge's local block gas limit is 2^30. Against mainnet the simulation passes: gas limit 60M, price 0.0005 ETH, max price 0.198 ETH, about 5.3M deploy gas, 22,818 bytes of code.
- **Reasoned:** the guard lives only in the script, so a deploy by any other route skips it. `startTime` is the simulated block's timestamp, so the few blocks before the deploy lands are provable. Neither matters at 60M.
- **Fix:** optionally require a margin, such as `block.gaslimit < THRESHOLD * 99 / 100`.

### 6. Info: small mismatches that could mislead integrators (reasoned)

- `src/MomentPool.sol:110` vs `:590`: the public `voided(id)` getter is true only after an explicit `voidLate`, while `tokenURI` shows "void" for every late ticket. Indexers should read `isLate`.
- `:254`: the `GuessTooSoon` check in `buyLater` is unreachable, because `salesOpen()` already covers it.
- `:396`: the comment says "all voided" where it means "all late".
- `:153`: the comment says "e.g. 10 days" for a 7-day doubling period.

## Checked and fine

- **Late tickets can't win, in-time tickets aren't skipped.** A 20,000-run differential fuzz passed against brute force on winners, `winnerCount`, `isLate`, `transferable` and payouts. It used late and in-time slots interleaved above the target, a later proof replaced by an earlier one, and random voids after each.
- **Late slots only above the target.** Holds for every accepted config: a late slot has guess >= boughtAt + minHorizon > target, and the constructor forces minHorizon >= 24h.
- **Boundaries.** boughtAt == target is late everywhere (`isLate`, `voidLate`, skip loop, binary search). Covered: a buy earlier in the same block as `proveCrossingNow`, `laterSold == 0`, every ticket late, and a "not before" ticket one block before the crossing.
- **`proveCrossingNow`.** It can only record the current block. After any proof it reverts `NotEarlier`, and an earlier header still replaces it. The start and deadline checks are shared with header proofs. `block.gaslimit` is the header's value in a real transaction; simulation quirks affect only the caller.
- **Owner-only rule.** `approve`, `setApprovalForAll`, both `safeTransferFrom` variants, Seaport and conduits are all blocked after finalization. `transferFrom(address(0), …)` cannot use the hook's mint shortcut. A contract holding a winner can still claim it or move it.
- **Bitmap search.** `_markTaken` and `_clearTaken` keep the summary bit exact, the search bounds match the first and last buyable slots, and word and group edges are correct.
- **Claims and seeds.** The payout snapshot is never zero, there is no double pay, `refundSeed` and `claim` are mutually exclusive, the balance always covers seed refunds, and reentrancy is closed.
- **HeaderLib.** Field positions are right for real mainnet and Glamsterdam headers. Malformed input reverts. The EIP-2935 window is exactly `[n-8191, n-1]`, and missing code or a zero hash is rejected.
- **Pricing and constructor.** No overflow path survives the constructor, the deadline is off the slot grid (remainder 1), and the 512-group bound is exact.
- **tokenURI.** All five statuses decode as valid JSON with a valid SVG.

My throwaway tests are in the scratch copy, not the repo:
- a scratch copy (run with `--isolate` for the gas numbers)
- a scratch copy
