# 02. Claude Fable 5.2, xhigh: contracts review, 2026-11-30

An AI review of the contracts (`src/`, the deploy script), kept as the reviewer wrote it (local paths removed). Line numbers point at the code as it was at the time of the review, not the current code.

- **Result:** 1 medium
- **What changed:** Late tickets (`voidLate`, later skipped by `finalize` itself); transfers frozen from proof to finalization; stricter constructor

---

No critical or high issues: I could not break the winner search, the accounting, the claim path or the transfer rule. The findings are one conditional design gap, one gap in the transfer rule's protection, and a few things that only matter under other configs.

The existing suite passes (61 tests), as do the 7 fork tests against the real Seaport, WETH and EIP-2935 contract. My throwaway tests are in a scratchpad copy of the repo; nothing in the repo was touched.

## Findings

### 1. Medium (design, conditional): a ticket bought after the crossing block is known can win the pot
- **Where:** [MomentPool.sol:247](a scratch copy) and `salesOpen` at [MomentPool.sol:182](a scratch copy).
- **What's wrong:** sales only stop at the first proof, so a buy in the crossing block itself, or any block before the proof, gets a slot exactly `minHorizon` after the moment. That wins outright whenever no existing ticket is within 7 days of the moment on either side. The README's known limitations mention post-crossing buys but treat the 7-day rule as sufficient.
- **Scenario:** Alice holds `CROSSING - 8 days`, Bob holds `CROSSING + 30 days`, and the pot has a 50 ETH seed. In the crossing block, Mallory buys `slotAt(CROSSING + 7 days)`, then proves and finalizes. Mallory paid 0.19 ETH and claimed 50.19 ETH; Alice gets nothing.
- **Limits:** it needs a thin market around the moment. Honest holders can close sales by proving in the next block, but the builder of the crossing block can always include their own buy.
- **Fix:** store the purchase time in the token's ERC721 extra data. During the 24h proof window, let anyone void a slot bought at or after `crossingTime` (clear its bitmap bit, refund it). Do not skip such tickets in a loop inside `finalize`: a few thousand cheap adjacent slots would then push it past the transaction gas cap. The minimum is to document the consequence plainly and have the frontend prove in the first block after the crossing.
- **Status:** confirmed (`test_snipe_buyInTheCrossingBlock`).

### 2. Low: known losers trade freely until someone calls `finalize()`
- **Where:** [MomentPool.sol:449](a scratch copy).
- **What's wrong:** the rule only applies once `finalized` is set. A ticket that is already certain to lose stays transferable from the crossing block through the 24h window, and for as long after as nobody finalizes. Holders of losers have no reason to call it.
- **Scenario:** Bob has a standing WETH offer on slot S. The crossing block lands far from S. S's owner fills Bob's offer immediately and Bob holds a worthless ticket. The mirror case is a stale cheap listing of the slot that just won.
- **Fix:** freeze transfers from the first proof (and from the deadline when there is no proof) until finalization. The gap before the proof can't be closed on-chain, so the frontend should give offers short expiries.
- **Status:** confirmed (`test_losingTicketMovesBetweenProofAndFinalization`).

### 3. Low (other configs only): a slot that ties with "not before" tickets gets one share per ticket
- **Where:** [MomentPool.sol:333](a scratch copy).
- **What's wrong:** with a deadline on a slot time, a slot below the target can be exactly as far as the deadline. The split is then per ticket, not per guess.
- **Scenario:** one slot ties with nine "not before" tickets; the slot owner gets a tenth of the pot, not half.
- **Launch config:** this can't happen, but only because the deadline is 1 second off the slot grid, so the two distances can never be equal. Moving the deadline by 23 seconds would enable it, and the README's "a tie only happens with two slots" would stop being true.
- **Fix:** decide the intended split and add a test, or reject slot-aligned deadlines in the constructor.
- **Status:** confirmed (`test_slotTiesWithLaterTickets_splitIsPerTicket`).

### 4. Info: `finalize` gas grows with season length and the constructor doesn't bound it
- **Where:** loops at [MomentPool.sol:348](a scratch copy) and [MomentPool.sol:366](a scratch copy).
- **What's wrong:** the search reads one storage word per 65,536-slot group, about 2,300 gas each. Launch config has about 31 groups, and the worst case measured 152k to 170k, matching the README. At 9,000 groups it measured 20.8M, over the 16.7M transaction cap, which would lock every pot.
- **Scenario:** that takes about 180 years of 12s slots, or about 15 years of 1s slots, so it only matters if the contract is reused.
- **Fix:** bound the group count in the constructor.
- **Status:** confirmed (`test_finalizeGas_scalesWithSeasonLength`).

### 5. Info: the constructor accepts `minHorizon = 0`
- **Where:** [MomentPool.sol:146](a scratch copy).
- **What's wrong:** `minHorizon` is the only floor on how close a post-crossing ticket can be (finding 1). At 0, a buy in the block after the crossing is 12 seconds away.
- **Fix:** require a minimum, for example at least `FINALIZATION_DELAY`.
- **Status:** reasoned.

### 6. Info: ETH that can never leave
- **Where:** [MomentPool.sol:419](a scratch copy) and [MomentPool.sol:428](a scratch copy).
- **What's wrong:** beyond the documented case (ETH forced in after the first claim), three more are permanent:
  - ETH forced in when no tickets were sold;
  - a winner's share that is never claimed;
  - rounding dust below `winnerCount` wei.
- **Fix:** none needed without an admin; add them to the README.
- **Status:** confirmed for forced ETH (`test_forcedEth_*`), reasoned for the rest.

### 7. Info: the transfer rule sits in `transferFrom`, not `_beforeTokenTransfer`
- **Where:** [MomentPool.sol:447](a scratch copy).
- **What's wrong:** it is correct with the pinned Solady, where both `safeTransferFrom` variants call the public `transferFrom`. A Solady update or a later internal `_transfer` call would bypass it.
- **Side effect:** any contract holding a losing ticket (escrow, vault, loan) will revert when it tries to return it, which can block a batched withdrawal.
- **Fix:** move the check into `_beforeTokenTransfer` for `from != address(0)`.
- **Status:** reasoned.

### 8. Info: the deploy script has no gas-limit sanity check
- **Where:** [DeployMomentPool.s.sol:16](a scratch copy).
- **What's wrong:** the chain allowlist stands in for "the limit isn't already over the threshold".
- **Fix:** add `require(block.gaslimit < 200_000_000)`, which states the real condition and also covers `ALLOW_ANY_CHAIN`.
- **Status:** reasoned.

## Checked and fine
- **Bitmap search:** a dense differential fuzz against brute force passed 1,000 runs. It clusters slots on word, group and season edges, puts the deadline exactly on a group boundary, and queries past `_lastSlot`. `_firstSlot` and `_lastSlot` are correct bounds, and the summary bits always match the words.
- **Winners and payout:** whenever a ticket was sold there is at least one winner, and `winnerCount <= ticketsSold`. The payout therefore can't round to 0 (each ticket paid at least `basePrice`). If it did, there would still be no double pay.
- **Claims:** no double pay, and reentrancy is blocked. `claimed` is set before the send, so a seller who claims ahead of a buyer's fill makes the transfer revert and the buyer keeps their ETH. A receiver claiming inside `onERC721Received` works.
- **Transfer rule:** losing and claimed tickets can't move through any of the three transfer functions, whether called by the owner, an operator or an approved address. Approvals on dead tickets are inert, and no other entry point is exposed.
- **State machine:** I found no stuck state. The proof window can't be shortened or restarted, only an earlier block replaces a proof, and blocks at or after the deadline are rejected.
- **HeaderLib:** the decoder is correct on well-formed RLP and fails closed otherwise; the hash check makes canonical encoding sufficient. Field indices are right. On a mainnet fork the history contract serves exactly blocks N-8191 to N-1, agrees with `BLOCKHASH`, and reverts cleanly outside that range.
- **Pricing and buying:** price is continuous at `capTime` and can't revert at runtime once the constructor passes. Horizon and deadline boundaries behave as the README says. `buyMany` handles duplicates and taken slots, and costs about 29k gas per adjacent slot or 51k when each slot opens a new word (roughly 575 or 325 slots under the transaction cap).
- **Refunds:** these follow checks-effects-interactions.
- **ETH entry:** there is no `receive` or `fallback`, and the payable ERC721 functions refuse ETH.
- **Constructor and script:** launch dates and the genesis constant are correct, and a deploy after Jan 30, 2027 reverts.

The tests are in Review.t.sol (a scratch file, not kept) and ReviewFork.t.sol (a scratch file, not kept). Run them from that `copy` directory with `forge test --match-path test/Review.t.sol`.
