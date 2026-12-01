# TLA+ model of `MomentPool` (lifecycle and timing)

A TLA+ state machine of `src/MomentPool.sol` at commit `1082611`, model-checked exhaustively with
TLC within small bounds. It covers buying, proving, voiding, finalizing, claiming, refunds,
transfers and time. The contract was not changed.

**Result: no violation of any property in the contract as written**, in any run (table below). One
README wording gap was found (F1): forced ETH is also stuck when every ticket is late. Five model
mutants, each removing one guard, are each caught by the property that guard protects, so the
properties are not vacuous. A sixth, which drops the 24h `minHorizon` floor, is not caught: no
property here depends on that floor. Every interesting situation (ties, a skipped late slot, replaced
proofs, a window stretched past the proof cutoff and so on) is shown to be reachable.

| File | What it is |
|---|---|
| `MomentPool.tla` | the spec: state, actions (one per contract function), properties, the state-merging `View` |
| `MomentPoolProbes.tla` | reachability probes: negated situations that TLC must report as reachable |
| `MC_*.cfg` | TLC configurations (bounds and which properties to check), one per run below |
| `run.sh` | runs TLC on one config, in a temporary directory (nothing is written here) |
| `probes.sh`, `mutants.sh` | run every reachability probe / every model mutant and summarise |

## What is modelled

The state mirrors the contract's own storage: `ticketsSold`, `laterSold`, `seedOf`,
`crossingTime`, `finalizeAt`, `finalized`, `target`, the result of `_pickWinners`
(`bestDistance`, `winningSlotBelow/Above`, `belowWins`, `aboveWins`, `laterWins`, `laterCounted`,
`winnerCount`), `payout` and `claimed`. It also holds the ERC-721 owner and purchase time of each
ticket, the bitmap (as the set of marked slots) and the pool's ETH balance. On the chain side it
holds the current block time, which blocks qualify (gasLimit >= threshold) and the oldest block
still in the history window. Ghost variables (money in and out, claim and refund counts, the pot at
the first claim, ETH forced in after it) serve only the properties.

Each action is one *successful* call: a call that would revert is simply not enabled, so each guard
in the action is one `revert` in the Solidity. Calls are atomic (all ETH-sending functions are
`nonReentrant` and follow checks-effects-interactions). Calls in the same block are a sequence of
actions without a `Tick` between them.

### Time abstraction

Time is integer and on a slot grid, like mainnet's block timestamps. One unit is half a slot
(`SLOT = 2`), so block times are even and the deadline can sit off the grid (odd), as the
constructor requires. Only the order of the constants is kept, not their real sizes:

| Contract | Real value | Model (every config but `MC_horizon`) | `MC_horizon` |
|---|---|---|---|
| `slotSeconds` | 12 s | 2 | 2 |
| `genesisTime` / `startTime` | | 0 / 2 | 0 / 2 |
| `minHorizon` | 7 d (constructor min 24 h) | 4 (= 24 h, the minimum) | 10 (> 30 h, like launch) |
| `FINALIZATION_DELAY` | 24 h | 4 | 4 |
| history window, no empty slot | 8191 slots, ~27.3 h | `WMIN` = 6 | 6 |
| `NO_PROOF_DELAY` | 30 h | 8 | 8 |
| `deadline` | Aug 31 2027 (off grid) | 11 | 17 |
| end of time (`MaxT`) | | 22 | 28 |

So `slot < FIN < WMIN < NOPROOF`, `minHorizon >= FIN` and the deadline is off the grid, as on
mainnet. With deadline 11 and `minHorizon` 4, buys happen at times 2, 4 and 6, the buyable slots
are 3, 4 and 5 (times 6, 8 and 10), and a crossing can be any block from 2 to 10. Time stops at
`MaxT`: the latest moment `finalize()` can first become possible, which is the last block that
accepts a first proof (18) plus 24h, so 22. Stopping there loses nothing: from `MaxT` on, every
time guard is settled (sales closed, transfers frozen until finalization, first proofs refused,
`finalize()` allowed), and the window can still drop every block. Staying at `MaxT` forever
therefore covers every later time.

**Qualifying blocks** are nondeterministic. Each new block may qualify or not, and the chain can
already hold qualifying blocks at deploy. A block can dip back below the threshold after one that
qualified. **The history window** is the variable `histFloor`: blocks from `histFloor` up to
the block before the current one can be proven by header. It is guaranteed to cover the last
`WMIN` (8191 slots, every slot full). Otherwise it may lag arbitrarily, because empty slots stretch
8191 blocks over more time. It never moves backwards. An empty slot is a `Tick` with no calls in it.

### Abstractions and bounds

- **Bitmap search:** abstracted to "latest / earliest marked slot" (set max and min). The
  word/group walk of `_takenAtOrBefore/After` is not modelled; the repo covers it with brute-force
  fuzzing. The rest of `_pickWinners` is modelled step by step: `s`, `dLo`, the binary search
  of `_laterBoughtBefore` as written, `bound`, the late-skipping loop with its early stop, `best` and
  the counting.
- **Headers:** a header proof is "a qualifying block, earlier than the current one, still in the
  window". RLP decoding and hashing (HeaderLib) are not modelled.
- **Price:** 1 wei before time 4, then 2 wei (it only rises). Overpayment is refunded in the same
  call, so the pot keeps exactly `price()`. `buyMany` is a sequence of `buy` in one block.
- **Approvals:** one `Operator` address that every owner approved with `setApprovalForAll` (like
  Seaport). This over-approximates for the safety properties. A per-token `approve` goes down the
  same path in `_beforeTokenTransfer` (`msg.sender != from`), so it is not modelled separately.
- **Actors** are EOAs that accept ETH. `safeTransferFrom` receiver callbacks and reentrancy are
  not modelled; all calls are atomic.
- **Gas** is not modelled (the late-pile `finalize()` gas limit that `voidLate` addresses).
- **Bounds:** 2 actors (3 in `MC_actors3`); 2–3 tickets in total, of which at most 1–2 are
  "not before"; 1–2 seeds and 1–2 forced deposits of 1 wei each; at most 2 usable qualifying
  blocks at once (see `UsefulQual`).
- **State merging (safety runs only):** `SYMMETRY` over actors, and a TLC `VIEW` that merges states
  differing only in things no future step or property reads. After finalization these are the clock,
  the window, `finalizeAt` and the qualifying blocks (`Tick`, `Expire` and proofs are disabled
  then). Before it, the view keeps only the qualifying blocks that some proof could still use, and
  drops `histFloor`, whose only effect is through those. The liveness run uses neither.

## Properties and results

All runs used TLC 2026.11.28 (the rolling `v1.8.0` release of `tla2tools.jar`, SHA-256
`df7cef5d37bcca879817424c001696e07fd094d68a72690449af3045fd972469`) with 4–8 workers on a 12-core
Apple Silicon machine that other jobs were loading heavily (load average ~300). Times are
wall-clock under that load. Every run was exhaustive (0 states left on the queue). TLC's estimate
that a fingerprint collision hid a state is at most 9×10⁻⁵ (run L) and at most 2×10⁻⁶ in the
others.

"All safety" means the 24 invariants and 4 action properties in the table below. W and M turn
transfers off, so they check 22 invariants: they skip `TransfersFreeBefore` and
`UnclaimedWinnerMovable`, which need transfers to be possible.

| Run | Config | Actors | Tickets (max "not before") | Seeds / forced | Transfers | Checks | Distinct states | Generated | Depth | Time | Result |
|---|---|---|---|---|---|---|---|---|---|---|---|
| T | `MC_transfers.cfg` | 2 | 2 (1) | 1 / 1 | on | all safety | 481,040 | 2,295,577 | 18 | 2 min 57 s | **pass** |
| W | `MC_winners.cfg` | 2 | 3 (2) | 1 / 1 | off | all safety but 2 | 2,824,588 | 12,634,399 | 20 | 10 min 06 s | **pass** |
| F | `MC_full.cfg` | 2 | 3 (2) | 1 / 1 | on | all safety | 2,824,588 | 14,006,599 | 20 | 14 min 08 s | **pass** |
| A3 | `MC_actors3.cfg` | 3 | 2 (1) | 1 / 1 | on | all safety | 551,260 | 2,843,187 | 18 | 4 min 01 s | **pass** |
| M | `MC_money.cfg` | 2 | 2 (1) | 2 / 2 | off | all safety but 2 | 1,448,376 | 7,101,098 | 20 | 6 min 21 s | **pass** |
| H | `MC_horizon.cfg` (`minHorizon` 10, deadline 17) | 2 | 2 (1) | 1 / 1 | on | all safety | 1,222,893 | 6,159,412 | 21 | 5 min 13 s | **pass** |
| L | `MC_live.cfg` (`LiveSpec`, no symmetry, no view) | 2 | 2 (1) | 1 / 0 | on | `EventuallyFinalized`, `EventuallySettled` | 34,692,818 | 70,885,647 | 26 | 1 h 26 min | **pass** |
| RW | `MC_readme_words.cfg` | 2 | 2 (1) | 1 / 1 | on | `StuckAsReadmeWords` (the README's list, read literally) | | | | < 1 s | fails as expected: finding F1 |

F reaches exactly W's states. Any owner a transfer can produce could also have bought the ticket
itself, so transfers add steps (14.0M generated vs 12.6M) but no new states. F checks the transfer
properties on all of them.

### The properties

Invariants are checked in every reachable state, action properties (`[][A]_vars`) on every step,
and liveness properties on every behaviour of `LiveSpec`. Where an invariant uses `ENABLED X`, it
says what a call *would* do in that state, with the guards exactly as in the action.

The README-side reference is written independently of the code: `InTime` is the set of tickets
bought before the target, `ClosestSet` is the closest of them by brute force, and the rules are
restated from the README, not from `transferable()`.

| | Property | Kind | Statement |
|---|---|---|---|
| P1 | `Accounting` | inv | balance = tickets + seeds + forced ETH − claims − refunds |
| P1 | `BalanceCoversObligations` | inv | balance ≥ the seeds still refundable (before finalization, or when nobody won); after the first claim, balance ≥ `payout` × unpaid winners; before it, `balance / winnerCount` ≥ 1 wei, so the share snapshot is never 0 |
| P1 | `PaidAtMostOnce` | inv | every ticket is claimed at most once, only tickets in `ClosestSet` are ever claimed, and claims total `payout` × claims ≤ the pot at the first claim |
| P1 | `RefundsOnlyOwnSeed` | inv | each seeder is refunded at most once and exactly their own seed (refunded + `seedOf` = seeded), and only after finalization with `winnerCount` = 0 and nobody in time |
| P1 | `ClaimsXorRefunds` | inv | never both a claim and a refund |
| P2 | `TargetIsMoment` | inv | target = the earliest proven crossing (in [start, deadline)), or the deadline without a proof |
| P2 | `WinnersAreClosest` | inv | `isWinner(t)` ⇔ t ∈ `ClosestSet`, `winnerCount` = \|`ClosestSet`\|, and at least one winner if anything was bought in time (no in-time ticket missed; ties share) |
| P2 | `LateNeverWins` | inv | `isLate(t)` ⇒ ¬`isWinner(t)` |
| P2 | `TieShape` | inv | README: a tie only happens between two slots equally far away, one on each side; "not before" tickets never tie a slot |
| P2 | `LateSlotsAboveMoment`, `VoidedAreLate`, `LaterIdsInBuyOrder` | inv | what the search relies on: late slots lie after the crossing, only late slots are ever unmarked, and "not before" ids are in purchase order (the binary search's precondition) |
| P3 | `FinalizeAlwaysReachable` | inv | before finalization, time can advance or `finalize()` succeeds; at the end of time `finalize()` succeeds |
| P3 | `WinnerCanAlwaysClaim` | inv | every unpaid winner's owner can `claim` now (the balance is enough) |
| P3 | `SeederCanAlwaysRefund` | inv | with no winners, every seeder with a seed can `refundSeed` now |
| P3 | `StuckOnlyDocumented` | inv | once every winner has claimed (or every seed is refunded when nobody won), the balance is exactly dust + ETH forced in after the first claim, or, with no winners, late-ticket money + forced ETH |
| P3 | `DustBelowWinnerCount` | inv | rounding dust < `winnerCount` wei |
| P3 | `EventuallyFinalized` | liveness | ◇ finalized (under weak fairness of `Tick`, `finalize`, claims and refunds) |
| P3 | `EventuallySettled` | liveness | ◇ (finalized ∧ every winner claimed ∧ (no winners ⇒ every seed refunded)) |
| P4 | `NoFirstProofVsNoProofFinalizeRace` | inv | with no proof, no state admits both a first proof and `finalize()` |
| P4 | `CrossingOnlyMovesEarlier` | action | once set, the crossing never goes back to 0 and only moves to an earlier qualifying block |
| P4 | `FinalizeAtSetOnce`, `ResultFixed` | action | `finalizeAt` is set by the first proof only; the result never changes after finalization |
| P4 | `SalesClosedAfterProof` | inv | after a proof (or finalization), no `buy` or `buyLater` succeeds |
| P4 | `TransfersFrozen` | inv | from the first proof, or the deadline, until finalization, no transfer succeeds, by anyone |
| P4 | `TransfersFreeBefore` | inv | before that, every ticket moves, by its owner and by an approved operator |
| P4 | `AfterFinalOnlyUnclaimedWinnerByOwner` | inv | after finalization, a transfer succeeds only for an unclaimed ticket in `ClosestSet`, and only when its owner calls |
| P4 | `UnclaimedWinnerMovable` | inv | ... and each unclaimed winner can be moved by its owner |
| P4 | `OwnersChangeOnlyByRule` | action | a ticket's owner changes only when the README rule allows it |

### Reachability probes (`MomentPoolProbes.tla`)

Each probe states that something does *not* happen. TLC must find it violated, and the trace it
prints shows the situation is reachable. They run on the `MC_transfers` bounds; `LaterShare` needs
two "not before" tickets and runs on `MC_winners`.

| Probe: reachable situation | Witness |
|---|---|
| `TwoSlotTie`: two slots equally far from the crossing, one on each side, share the pot | 10 states |
| `LaterShare`: two "not before" tickets share the pot (`MC_winners` bounds) | 8 states |
| `LateCloserSkipped`: a late slot closer to the moment than the winner is skipped | 8 states |
| `Replaced` (action): an earlier header replaces an existing proof | 4 states |
| `ReplacedAfterFinalizeAt` (action): a replacement lands at or after `finalizeAt`, before anyone finalizes | 6 states |
| `ReplaceRacesFinalize`: at one moment both `finalize()` and a replacement proof are possible | 5 states |
| `Voided`: a late slot is voided | 4 states |
| `LateSameBlock`: a ticket bought in the crossing block itself is late | 3 states |
| `AllLate`: tickets were sold but all are late, so nobody wins | 6 states |
| `Refund`: a seeder is refunded | 7 states |
| `Dust`: rounding dust is left after the first claim | 11 states |
| `ForcedAfterClaimStuck`: everyone is paid, and ETH forced in after the first claim stays | 9 states |
| `FirstProofAfterDeadline`: the first proof (of a pre-deadline block) lands after the deadline | 7 states |
| `FirstProofAtCutoff`: the first proof lands in the last block before deadline + 30h | 10 states |
| `UnprovenCrossing`: `finalize()` without a proof is possible although a pre-deadline block qualified | 11 states |
| `InWindowAtCutoff`: at deadline + 30h a qualifying pre-deadline block is still in the (stretched) window, but first proofs are closed | 10 states |

### Mutants (is each property able to fail?)

`Mutant` is a model constant; any value but `"none"` removes one guard from the model (never the
contract). Each mutant runs on the `MC_transfers` bounds (`./mutants.sh`). The first five are caught
within seconds; `shortHorizon` is a negative result.

| Mutant | What it removes | Caught by | Trace |
|---|---|---|---|
| `noProofWindow` | `ProofWindowClosed` (first proof at ≥ deadline + 30h) | `NoFirstProofVsNoProofFinalizeRace` | 10 states |
| `noLateSkip` | the "skip late slots" loop in `_pickWinners` | `WinnersAreClosest` | 6 states |
| `operatorAfterFinal` | `finalized && msg.sender != from` in `_beforeTokenTransfer` | `AfterFinalOnlyUnclaimedWinnerByOwner` | 7 states |
| `refundWithWinners` | `winnerCount != 0` in `refundSeed` | `RefundsOnlyOwnSeed` | 9 states |
| `deadlineOnGrid` | the constructor's off-grid deadline check (`DEADLINE = 10`) | `TieShape`: a slot and the "not before" tickets tie. The winners are still exactly the closest (`WinnersAreClosest` holds), so that check only matters for the README's tie claim | 10 states |
| `shortHorizon` | the constructor's `minHorizon >= 24h` (`MINH = 2`, one slot) | not caught: every property still holds (1,221,058 distinct states) | |

## Findings

**No real violation.** TLC exhausted every run with every property holding for the contract as
written (except F1, a README wording issue, not a contract bug). The traces behind the items below
are the probes' witnesses and the `MC_readme_words.cfg` counterexample.

**F1 (docs, informational): forced ETH is also stuck when every ticket is late.** The README's
Known limitations say ETH forced in is stuck "when no tickets were ever sold". It is stuck whenever
nobody can win, which also covers tickets that were all bought late. The contract is consistent:
with `winnerCount == 0` nobody can claim, and `refundSeed` pays only `seedOf`. Only the sentence is
narrower than the behaviour. `StuckOnlyDocumented` (the corrected list) holds, and
`StuckAsReadmeWords` (the literal list) fails with this 7-state trace (`MC_readme_words.cfg`):

| # | Action | State after it |
|---|---|---|
| 1 | initial | `now = 2` (startTime); the current block qualifies; balance 0 |
| 2 | `ForceEth` | balance 1 (forced 1) |
| 3 | `Buy(a1, slot 3)` | in the same block: slot 3 bought at time 2; balance 2 (tickets 1) |
| 4 | `ProveCrossingNow` | same block: `crossingTime = 2`, `finalizeAt = 6`; slot 3 is late (bought at 2 ≥ 2) |
| 5–6 | `Tick`, `Tick` | `now = 6` |
| 7 | `Finalize` | `target = 2`, nobody bought in time, so `winnerCount = 0`. No seeds, so nothing more can happen: 2 wei stuck, 1 of them forced ETH |

(The deploy script refuses to deploy when the gas limit is near 200M, so step 1 would not happen on
mainnet. Any later crossing with all tickets late gives the same result.) Suggested wording: "ETH
forced in when no ticket can win (none sold, or every one bought late)".

**Observations: reachable, by design, and documented.** The checks pass, but a reviewer should know
these behaviours exist:

- **A replacement proof races `finalize()`.** From `finalizeAt` until someone finalizes, both an
  earlier header and `finalize()` can succeed in the same block (`ReplaceRacesFinalize`,
  `ReplacedAfterFinalizeAt`), so the target depends on transaction order. This is the README's
  "until someone finalizes, anyone can submit an earlier qualifying header". The property the
  contract does promise, that a *first* proof never races a finalization *without* a proof, holds
  (`NoFirstProofVsNoProofFinalizeRace`), and the `noProofWindow` mutant shows that
  `ProofWindowClosed` is what makes it hold.
- **The first-proof cutoff can drop a real crossing.** Empty slots can stretch the 8191-block window
  past deadline + 30h, so a qualifying pre-deadline block can still be provable when first proofs
  close, and the pool then finalizes with target = deadline (`InWindowAtCutoff`,
  `UnprovenCrossing`). This is the trade-off the `NO_PROOF_DELAY` comment and README step 3
  describe.
- **The off-grid deadline is what makes the README's tie claim true.** With a deadline on the slot
  grid (`deadlineOnGrid` mutant), a slot and the "not before" tickets can tie. `_pickWinners`
  still pays all of them correctly (`WinnersAreClosest` holds), so the constructor check protects
  the README's sentence, not the payout.
- **The 24h `minHorizon` floor is not what these properties rest on.** With a horizon of one slot
  (`shortHorizon`), every property here still holds: the winner search only needs `minHorizon > 0`
  to keep late slots above the moment. The constructor's floor is about how close to the moment an
  almost-late ticket can guess (README, Known limitations), which this model doesn't measure.

## Correspondence to the Solidity

Each model conjunct cites its revert in a comment in `MomentPool.tla`; here is the summary.

| Model action | Solidity | Guards → revert |
|---|---|---|
| `Buy(a, s)` | `buy(slot)`, `buyMany` (one `_buySlot` per slot) | `SalesOpen` → `SalesClosed` (`salesOpen()`: no crossing, not finalized, `now >= startTime`, `now + minHorizon <= deadline`); `SlotTime(s) >= now + MINH` → `GuessTooSoon`; `SlotTime(s) < DEADLINE` → `GuessAfterDeadline`; `s ∉ minted` → `SlotTaken`. Effects: mint with `extraData = now`, `_markTaken`, `++ticketsSold`, the pot keeps `price()` |
| `BuyLater(a)` | `buyLater()` | `SalesOpen` → `SalesClosed`; id = `LATER_BASE + ++laterSold` |
| `Seed(a)` | `seed()` | `~finalized` → `AlreadyFinalized` |
| `ForceEth` | `SELFDESTRUCT` / coinbase | none |
| `ProveCrossing(b)` | `proveCrossing(header)` → `HeaderLib.verify` → `_recordCrossing` | `~finalized` → `AlreadyFinalized`; `b ∈ qual` → `BelowThreshold`; `b < now` → `OutOfWindow` (`number >= block.number`); `b >= histFloor` → `OutOfWindow` (not in BLOCKHASH / EIP-2935); `b >= START` → `BeforeStart`; `b < DEADLINE` → `AfterDeadline`; first proof: `now < DEADLINE + NOPROOF` → `ProofWindowClosed`, and sets `finalizeAt = now + FIN`; later proofs: `b < crossing` → `NotEarlier` |
| `ProveCrossingNow` | `proveCrossingNow()` → `_recordCrossing` | `~finalized`; `now ∈ qual` (`block.gaslimit >= threshold`) → `BelowThreshold`; then as above with `b = now` |
| `VoidLate(t)` | `voidLate([t])` | `crossing ≠ 0` → `NoCrossing`; `~finalized` → `AlreadyFinalized`; `t < LATER_BASE` (else skipped); `t ∈ minted` → `NoSuchTicket`; `boughtAt[t] >= crossing` → `NotLate`; `t ∈ marked` (else skipped). Effect: `_clearTaken` |
| `Finalize` | `finalize()` → `_pickWinners`, `_laterBoughtBefore`, `_takenAtOrBefore/After` | `~finalized` → `AlreadyFinalized`; with a crossing `now >= finalizeAt`, else `now >= DEADLINE + NOPROOF` → `NotFinalizable` |
| `Claim(c, t)` | `claim(tokenId)` | `finalized` → `NotFinalized`; `IsWinner(t)` (`isWinner`) → `NotWinner`; `owner[t] = c` → `NotOwner`; `t ∉ claimed` → `AlreadyClaimed`; amount ≤ balance (else `safeTransferETH` reverts). `payout` is set by the first claim (`if (amount == 0) amount = payout = balance / winnerCount`) |
| `RefundSeed(c)` | `refundSeed(to)` | `finalized` → `NotFinalized`; `winnerCount = 0 ∧ seedOf[c] ≠ 0` → `NothingToRefund`; `to ≠ 0` (`NoRecipient`) is not modelled, since the recipient doesn't change the pool |
| `Transfer(c, t, to)` | `transferFrom` / `safeTransferFrom` → Solady `transferFrom` → `_beforeTokenTransfer` → `transferable` | `t ∈ minted` → `TokenDoesNotExist`; `Transferable(t)` (`transferable`: finalized ⇒ winner ∧ unclaimed; else exists ∧ no crossing ∧ `now < deadline`) → `NotTransferable`; `finalized ⇒ c = owner` → `NotTransferable`; `c` owner or approved operator → `NotOwnerNorApproved`; `to` is never 0 |
| `Tick`, `Expire` | the chain: a new slot (qualifying or not, or empty), the oldest block leaving the 8191-block window | |

View functions used by the guards: `Price` = `price()`, `SalesOpen` = `salesOpen()`, `IsLate` =
`isLate()`, `IsWinner` = `isWinner()`, `Transferable` = `transferable()`, `Guess` = `guessOf()`,
`PickWinners` = `_pickWinners`, `LaterBS` = `_laterBoughtBefore`, `TakenAtOrBefore/After`,
`HiWalk` = the `while (hasHi && late(hi))` loop.

## How to rerun

```sh
# once: get TLC (any recent release works; this one was used)
curl -L -o tla2tools.jar https://github.com/tlaplus/tlaplus/releases/download/v1.8.0/tla2tools.jar
export TLA2TOOLS=$PWD/tla2tools.jar

cd formal/tlaplus
./run.sh MC_transfers.cfg       # T: everything, transfers on          ~3 min
./run.sh MC_winners.cfg         # W: 3 tickets, 2 "not before"         ~10 min
./run.sh MC_full.cfg            # F: W's bounds, transfers on          ~14 min
./run.sh MC_actors3.cfg         # A3: 3 actors                         ~4 min
./run.sh MC_money.cfg           # M: 2 seeds, 2 forced deposits        ~6 min
./run.sh MC_horizon.cfg         # H: minHorizon > NO_PROOF_DELAY        ~5 min
./run.sh MC_live.cfg            # L: liveness (no symmetry, no view)   ~1.5 h, ~5 GB heap
./run.sh MC_readme_words.cfg    # RW: README's stuck-funds list: FAILS (F1), seconds

./probes.sh                     # every probe on MC_transfers: all REACHABLE except LaterShare
./probes.sh MC_winners.cfg      # LaterShare needs these bounds
./mutants.sh                    # the six mutants
```

`run.sh` takes the worker count as a second argument (default `auto`). Pass Java options through
`JAVA_OPTS`, for example `JAVA_OPTS=-Xmx8g`. The times are from a heavily loaded machine; on an
idle one, expect a fraction of them.

## Limitations

- **Scaled time.** Only the order of the constants is kept. The real gaps (24h, 27.3h, 30h, 7d) are
  one or a few blocks apart in the model, so a behaviour that needs many blocks between two
  thresholds is shown with one. All the contract's timing comparisons are of the form
  `x + constant vs y`, and the model reaches both outcomes of each. But a bug that needed, say,
  `FIN + 2 slots < WMIN` specifically would not show up.
- **Small bounds.** 2–3 actors, 2–3 tickets, 1–2 seeds and forced deposits, at most 2 usable
  qualifying blocks at a time, 3 buyable slots (4 in the `shortHorizon` mutant). Bugs that need more tickets
  (for example several late slots piled above the moment with a far-away winner, or 3+ "not
  before" tickets for the binary search) are outside these bounds. The repo's fuzzing and bounded
  proofs cover the search at larger sizes.
- **Not modelled:** the bitmap word/group walk (abstracted to set max and min), RLP and header
  hashing, gas (including the late-pile `finalize()` gas cap), reentrancy and receiver callbacks,
  per-token `approve` and revoking approvals, owners that are contracts rejecting ETH, reorgs,
  `tokenURI`, and the price curve beyond "it only rises".
- **No honest-prover property.** The model doesn't assume anyone proves the crossing, so it can't
  check "the target is the true first 200M block". That fails by design when nobody proves it
  inside the window (README, Known limitations), and the probes show the model reaches that case.
- **Liveness** is checked with smaller bounds (no forced ETH) and without symmetry or the view,
  which are unsound for temporal properties. It assumes weak fairness: time advances, someone
  calls `finalize()`, owners claim and seeders refund. With bounded time, `FinalizeAlwaysReachable`,
  `WinnerCanAlwaysClaim` and `SeederCanAlwaysRefund` give the same guarantee as safety invariants
  on the larger runs.
- **The view only merges states.** `View` keeps every variable that a property or a future step
  reads (see its comment). One side effect: a state with a qualifying block at or after the
  deadline is merged with the same state without it, since no proof can use that block. The
  safety runs may therefore never evaluate the `AfterDeadline` guard on such a block, and a mutant
  without that guard was not run.
