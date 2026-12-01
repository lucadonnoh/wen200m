# 03. Claude Fable 5.2, xhigh: contracts review, 2026-11-30

An AI review of the contracts (`src/`, the deploy script), kept as the reviewer wrote it (local paths removed). Line numbers point at the code as it was at the time of the review, not the current code.

- **Result:** lows
- **What changed:** Seeds refundable when no ticket can win; exact 512-group bound

---

No critical, high or medium issues: the review found three low-severity issues and a few info items. Nothing in the repo was edited; only `forge build` / `forge test` ran there, and git status is clean.

The offline suite passes 68/68. The fork suites were run from a scratch copy with identical `src/`, so the "75" figure was not re-run verbatim: the 5 MomentPool and Seaport fork tests pass, and the 2 HeaderLib fork tests pass once repaired (info item 5).

## Findings

### 1. Low: if every sold ticket is voided, the whole pot is locked for good
- **Where:** [MomentPool.sol:370](../src/MomentPool.sol#L370) (early return with no winners), [MomentPool.sol:480](../src/MomentPool.sol#L480) (`ticketsSold != 0` blocks refunds), [MomentPool.sol:325](../src/MomentPool.sol#L325) (`voidLate`).
- **What's wrong:** voided tickets still count in `ticketsSold`. With no live ticket, `winnerCount` is 0, so nobody can claim, and seeders can't refund.
- **Scenario:** a pool holds 10 ETH of seeds and no tickets when the crossing block lands. Someone buys one slot before the proof; it is proven and voided (the site's "Void them" button does this), then finalized. Result: 10.19 ETH locked, `claim` reverts `NotWinner`, `refundSeed` reverts `NothingToRefund`.
- **Why it matters beyond the lock:** in the same state without the void, the late ticket takes all the seeds. So `voidLate` gives seeders no good move here.
- **Likelihood:** it needs zero tickets bought before the crossing, which is unlikely for the launch pool.
- **Fix:** let `refundSeed` pay when `winnerCount == 0` instead of `ticketsSold == 0`. This is safe: seeds are closed after finalization and nothing else leaves in that state. Optionally refund voided buyers in that state too. Update the README's "refunded only if no tickets are ever sold".
- **Confirmed:** `test_F1_allTicketsVoided_potIsStuck`, `test_F1b_…`.

### 2. Low: the void window does not move when the crossing moves earlier
- **Where:** [MomentPool.sol:312](../src/MomentPool.sol#L312) (`finalizeAt` set only by the first proof), [MomentPool.sol:343](../src/MomentPool.sol#L343).
- **What's wrong:** a ticket bought between the true crossing T0 and the first proven block T1 only becomes voidable once T0 is proven. If that happens near `finalizeAt`, the void races a permissionless `finalize()`.
- **Scenario:** a sniper buys at T0+12s, then opens the window by proving T1 = T0+1h, so `voidLate` reverts `NotLate`. T0 is proven in the last block of the window and `finalize()` lands in the same block. The late ticket wins over an honest ticket 9 days off.
- **Limit of the attack:** the sniper cannot force this. An honest holder who proves T0 early has the full 24h. It bites when the earlier proof comes late and the void isn't in the same block.
- **Fix:** on an earlier proof, set `finalizeAt = max(finalizeAt, block.timestamp + grace)` with a grace of 1–2h. This is bounded, because earlier proofs stop once the block leaves the 8191-block window. Alternatively, add a prove-and-void entry point.
- **Confirmed (mechanics):** `test_F2_…`.

### 3. Low: the freeze starts at the first proof, not at the crossing
- **Where:** [MomentPool.sol:502](../src/MomentPool.sol#L502).
- **What's wrong:** the README says "a ticket that just lost can't be sold into a stale offer". That only holds after someone proves.
- **Scenario:** from the crossing block until the proof tx (at least one block, and the gas limit's approach is visible long before), a holder who knows they lost can still fill a standing WETH offer. A late, voidable ticket can be sold the same way.
- **Mirror case:** a stale listing of the winning ticket can be filled cheaply before the proof, and again right after finalization.
- **Fix:** the contract cannot know the crossing without a proof, so this is a README and frontend fix. Use short Seaport `endTime`s, prompt users to cancel orders, and show `boughtAt` to buyers.
- **Confirmed:** `test_F3_ticketsMoveBetweenCrossingAndProof`.

### 4. Info: `voidLate` only covers buys at or after the crossing block
- **Where:** [MomentPool.sol:332](../src/MomentPool.sol#L332).
- **What's wrong:** a buy one block earlier has almost the same information, because the gas limit moves at most 1/1024 per block. It is not voidable and lands the same ~7 days out.
- **Consequence:** the previous review's thin-market finding is narrowed, not closed, as the README implies. `minHorizon` and market depth are the real defence.
- **Reasoned.**

### 5. Info (tests): two fork tests assert nothing, and the 512-group bound is untested
- **Vacuous fork tests:** [HeaderLib.t.sol:140](../test/HeaderLib.t.sol#L140) and line 147 have `if (!_fork(..)) vm.skip(true); return;`, so the `return` is unconditional. solc warns "Unreachable code" on lines 143, 150 and 151. With the braces fixed, both pass on the fork.
- **Group bound:** [MomentPool.t.sol:784](../test/MomentPool.t.sol#L784) uses `slotSeconds = 1`, which the off-grid check rejects before the bound is reached.
- **The bound itself works:** 513 groups are accepted and 514 rejected. The README and comment say "at most 512".
- **Confirmed.**

### 6. Info: a voided ticket's metadata says "in play" until finalization
- **Where:** [MomentPool.sol:548](../src/MomentPool.sol#L548).
- **What's wrong:** the status ignores `voided` before finalization, and the metadata has no `boughtAt` attribute. A buyer before the proof can't see from the token that a ticket is late.
- **Confirmed:** `test_U_voidedTicketShowsInPlay`.

### 7. Info: smaller notes
- **Stale comment:** [MomentPool.sol:86](../src/MomentPool.sol#L86) says bits are "only ever set". `_clearTaken` now clears them. The search depends on "summary bit set exactly when the word is non-zero", which does hold.
- **No expiry on buys:** `buy*` has no "valid until" argument. A transaction that lands after the crossing mints a voidable ticket and its payment is forfeited.

## Checked and fine
- **Voids:**
  - A ticket bought before the crossing can't be voided, because any proven crossing is at or after the true one.
  - The crossing moving earlier only adds voidable tickets.
  - Double voids, repeats in a batch, nonexistent ids and "not before" ids all behave.
  - The purchase time survives transfers, so a resold late ticket stays voidable.
  - `winnerCount`, `payout`, `isWinner` and `claim` agree after voids.
  - Clearing a slot never drops a summary bit that still has slots under it.
  - A void costs about 25k gas, far less than the buy it cancels.
- **Winner search:**
  - Word and group boundaries, `_firstSlot` / `_lastSlot`, and target = deadline are all correct.
  - Worst-case `finalize()` at the bound measured 1.26M gas.
  - With the launch deadline (offset 1 mod 12, so odd), a slot can't tie the "not before" tickets for any integer target.
  - An off-grid tie on another chain is shared consistently.
- **Settlement:**
  - No double pay; `payout` is at least 1 wei, so the zero sentinel is safe.
  - The snapshot can't be pushed down.
  - A seller who claims first makes the buyer's fill revert.
  - Reentrancy is covered.
  - A proof landing after deadline + 24h but before `finalize()` is legitimate.
- **Transfer rule:**
  - Nothing moves during the freeze: `transferFrom`, both `safeTransferFrom`s, approved and operator callers, `from = 0` and dirty address bits all revert.
  - A claimed or losing ticket can't move after finalization.
  - Minting, claiming and a winner's sale are not blocked.
  - Tickets move at deadline − 1 and are frozen at the deadline.
- **HeaderLib:**
  - Malformed RLP only reverts.
  - On a mainnet fork, block N − 8191 is served and N − 8192 reverts `OutOfWindow`.
  - The BLOCKHASH to EIP-2935 hand-over at 256/257 blocks works.
- **Pricing and buying:**
  - `expWad(0)` is exactly 1e18.
  - The price is monotone second by second after start and capped at `maxPrice`.
  - `buyMany` refunds are exact with duplicates and taken slots.
- **Constructor and script:**
  - Bad configs revert, and I found no accepted config that bricks a deployment.
  - The script's timestamps are right (Aug 31 and Jan 30, 2027 UTC).
  - The script reverts if run after the cap date.
  - Runtime size is 17.5 KB.

The PoC tests are in the scratch copy; `Edge.t.sol` and the fork tests need `MAINNET_RPC_URL`.

Files are in a scratch copy
- Review.t.sol
- Review2.t.sol
- Edge.t.sol
