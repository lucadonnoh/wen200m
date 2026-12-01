# 04. Claude Fable 5.2, xhigh: contracts review, 2026-11-30

An AI review of the contracts (`src/`, the deploy script), kept as the reviewer wrote it (local paths removed). Line numbers point at the code as it was at the time of the review, not the current code.

- **Result:** 1 medium, lows
- **What changed:** Only owner-initiated moves after finalization (stale listings can't fill); `proveCrossingNow()`

---

# Review of wen200m (working tree, uncommitted changes included)

No critical or high issues. The four changes since the last review are correct: the `VOID_GRACE` extension, `refundSeed` keyed on `winnerCount`, the exact 512-group bound, and the tokenURI status and `bought` attribute. I found one medium, two low hardening items on limitations the brief lists as not fixable on-chain (both largely are), and some info notes.

The repo is untouched; I only ran `forge build` and `forge test` there. Throwaway tests live in a scratch copy (paths at the end).

## Findings

### 1. Medium: a winner's old Seaport listing becomes fillable the moment `finalize()` runs

- **Where:** [MomentPool.sol:514-517](../src/MomentPool.sol#L514) (`transferable`) and [MomentPool.sol:523-526](../src/MomentPool.sol#L523) (hook).
- **What's wrong:** the freeze suspends orders; it doesn't kill them. After finalization the only tickets that move again are the unclaimed winners, which are now worth the pot. They move through any approval or order made before the result.
- **Scenario:**
  1. Alice lists her slot for 0.01 ETH in January. The site's orders last 120 days ([seaport.ts:17](../frontend/src/seaport.ts#L17)).
  2. The crossing is proven in February and her slot is the closest. The winner is computable off-chain for the whole freeze.
  3. At `finalizeAt`, a bot sends one transaction: `finalize()`, then `fulfillOrder(listing)`, then `claim()`.
  4. Alice gets 0.01 ETH and the bot gets the pot.
- **Also affected:** every listed "not before" ticket when no crossing is proven. Mirror case: a stale WETH bid above the share can be hit by the winner.
- **The site makes it worse:** frozen tickets render no buttons ([main.ts:1154](../frontend/src/main.ts#L1154)) and their orders are filtered out ([seaport.ts:169](../frontend/src/seaport.ts#L169)). Alice can't see or cancel the listing from the site during the one window in which she must.
- **Fix:** after finalization allow only owner-initiated moves, in the hook: `if (finalized && msg.sender != from) revert NotTransferable();`.
  - This keeps the escape hatch for wallets and escrows and drops old approvals and orders.
  - It costs "sell an unclaimed winner on Seaport" (second half of `test_seaport_afterFinalization_onlyUnclaimedWinnersSell`). If you want that feature, add a per-token owner opt-in set after finalization.
  - On the site: show and allow cancelling your own orders while frozen, and prompt on proof.
- **Status:** confirmed on a mainnet fork against the real Seaport 1.6. A 5.0017 ETH pot was taken for 0.01 ETH.
- **Severity note:** it needs the owner not to cancel for 24h or more, so call it low if you count that as user error. I kept medium because the loss is the whole pot and the UI hides the listing.

### 2. Low: `finalize()` could reject late tickets itself

- **Where:** [MomentPool.sol:370-400](../src/MomentPool.sol#L370) and [MomentPool.sol:336-349](../src/MomentPool.sol#L336).
- **What's wrong:** a late ticket still wins if nobody calls `voidLate` before finalization. This is documented, but it is enforceable on-chain.
- **Scenario:** thin market with a seeded jackpot. The attacker buys the slot 7 days out in the block after the crossing. Nobody clicks "void" within the window, the attacker finalizes and takes the jackpot.
- **Fix:**
  - **Slots:** a late slot always sits above the target (guess ≥ boughtAt + minHorizon > crossing). In `_pickWinners`, while the candidate above has `boughtAt >= t`, clear it and search again. Or simply revert with "void it first".
  - **"Not before" tickets:** ids are issued in purchase order, so the late ones are a suffix. Binary-search the first late id and count only the ids below it.
  - `voidLate` stays as the batch tool. Voiding then has no deadline.
- **Trade-off:** someone piling many late slots just above the target makes `finalize` need `voidLate` batches first. That is a liveness cost, not a wrong winner.
- **Status:** reasoned, not prototyped.

### 3. Low: `block.gaslimit` closes most of the gap between the crossing block and its proof

- **Where:** [MomentPool.sol:207-210](../src/MomentPool.sol#L207), [MomentPool.sol:514-517](../src/MomentPool.sol#L514), [MomentPool.sol:312](../src/MomentPool.sol#L312).
- **What's wrong:** the contract can read the current block's gas limit but doesn't. Buys and transfers succeed inside a block that itself qualifies.
- **Scenarios:**
  - The crossing block's builder buys in that block.
  - A bot fills a listing on the winning slot in the crossing block, before any proof.
  - An honest buy lands in a 200M block, gets voided, and the money is lost.
- **Fix:**
  - Add `block.gaslimit < threshold` to `salesOpen()` and to the pre-finalization branch of `transferable()`.
  - Add a header-free `proveCrossingNow()` that records the current block when `block.gaslimit >= threshold`, with the same start and deadline checks. It works in the crossing block itself and doesn't depend on the header format.
- **Caveat from live data:** the per-block check is not sticky, which is why `proveCrossingNow()` matters. On Sepolia, already at its 200M target, only 68 of the last 120 blocks were at 200,000,000. The rest sat between 199.41M and 199.99M, and none were above.
- **Testing note:** forge's default `block.gaslimit` is 2^30 and I found no cheatcode for it in this forge-std. You would need `block_gas_limit` in `foundry.toml` or an overridable getter.
- **Status:** reasoned. Confirmed that `block.gaslimit` equals the header's gasLimit on a Sepolia fork at block 12,237,863.

### 4. Info: the `finalizeAt` extension is bounded at about 9h18m past the normal 24h

- **Where:** [MomentPool.sol:319-327](../src/MomentPool.sol#L319).
- **Bound:** each earlier proof needs a strictly earlier block still inside the 8191-block window. The last one can land at most 8188 blocks after the first proof.
- **Worst case:** first proof + 33h17m36s (119,856 s), plus 12s per missed slot. The number of successive proofs doesn't matter.
- **Can't be skipped:** after any accepted proof, `finalizeAt >= now + 6h`.
- **Proof after `finalizeAt` but before `finalize()`:** it still lands and re-locks for 6h, inside the same bound.
- **No-proof path:** a first proof can arrive until about deadline + 27.3h, so finalization is at most about deadline + 51h.
- **Casts:** the uint64 casts are safe.
- **Status:** confirmed with a window-enforcing history mock.

### 5. Info: stale docs

- [MomentPool.sol:264](../src/MomentPool.sol#L264): `seed()` NatSpec still says "Refundable only if no tickets are ever sold".
- [MomentPool.sol:88](../src/MomentPool.sol#L88): `finalizeAt` is "set by the first proof", but later proofs can now move it.
- [README.md:108](../README.md#L108): "drifts later by 12s per block". Qualifying blocks aren't contiguous (see finding 3), so it jumps to the next qualifying block.

### 6. Info: test gaps

- `MockHistory` has no window, so the bound in finding 4 is untested.
- There is no live post-Glamsterdam `verify` test.
- Nothing covers finding 1.

### 7. Info: deploy script

- [DeployMomentPool.s.sol:25](../script/DeployMomentPool.s.sol#L25): `startTime` is the simulation block's timestamp, a few seconds before inclusion. This is harmless. A `--resume` much later would bake in an old start.
- Consider `require(block.gaslimit < 200_000_000)` as the direct form of the chain guard.
- Nothing bricks: the deadline is off-grid (remainder 1), the season spans 30 groups, and the cap exponent is 5.94.

## Checked and fine

- **Refunds and claims:**
  - Mutually exclusive: `winnerCount == 0` means no ticket passes `isWinner`.
  - No double refund.
  - Seeds added after the proof go to winners, or come back when nobody can win.
  - Refunds are always covered by the balance.
- **Voids:**
  - A void stays valid when the crossing moves earlier.
  - extraData survives transfers.
  - `winnerCount`, `isWinner`, `claim` and `laterVoided` agree.
  - A batch can't be griefed by front-running.
- **Winner search:**
  - Bounds and word/group boundaries are right, and the summary-bit invariant holds through `_clearTaken`.
  - Ties just share, even when the target is off-grid.
  - My fuzz against brute force with voids passed 20,000 runs.
- **`finalize` gas:** about 1.29M at 512 groups with cold storage, and 177k for the launch config's worst case.
- **Claims:**
  - The payout snapshot can't be zero or over-pay.
  - Forced ETH is harmless.
  - A sold winner can't be claimed by the seller around the sale.
  - Reentrancy is blocked.
- **Transfer rule:**
  - Every path goes through the hook, and `from == address(0)` can't skip it.
  - Frozen at exactly `deadline`; approvals still work while frozen.
  - All four payable ERC721 functions refuse ETH.
- **HeaderLib:**
  - Field indices are correct and malformed RLP reverts.
  - On live forks of mainnet and post-Glamsterdam Sepolia, `verify` passes at +1, +256, +257 and +8191 blocks, and returns `OutOfWindow` at +8192 and in the same block.
  - The repo's Sepolia fixture verifies through both paths.
- **Pricing and buying:**
  - `price()` can't revert at runtime.
  - Horizon, deadline and cap boundaries, `buyMany` duplicates and refund maths are right.
- **Constructor:** I found no accepted config that breaks the search or the maths.
- **tokenURI:** JSON and SVG parse for all five statuses and for a name with quotes, backslash, `<`, `&` and newline.
- **Suites:**
  - The repo suite passes: 79 of 79 with the fork tests.
  - Invariants pass at 1,500 runs × depth 150, and the fuzz tests at 20,000 runs.
  - Slither reports only timestamp and costly-loop notes.

## Scratch tests

- a scratch copy
- a scratch copy
- a scratch copy
