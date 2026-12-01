# MomentPool in Coq: money flow and lifecycle

A Coq / Rocq model of `src/MomentPool.sol` (commit `1082611`) as a labelled
transition system, with machine-checked proofs, over **all traces**, of the
pool's money and lifecycle safety properties. An inductive invariant carries
the proofs. Verification only: the Solidity is unchanged.

| File | Contents |
|---|---|
| `Prelude.v` | generic lemmas on maps, lists and sums |
| `Model.v` | configuration, state, one constructor of `step` per entry point, `reachable` |
| `Invariant.v` | the inductive invariant `Inv` and its preservation by every step |
| `Theorems.v` | the properties, stated over `reachable` states |
| `Examples.v` | two concrete traces (a win and claim, a no-win seed refund): the model is not vacuous |
| `Assumptions.v` | prints the axioms each main theorem depends on (none) |
| `check.sh` | type-checks everything with native `coqc`, or in the official Docker image |

## How to check

```sh
brew install rocq                         # or any Coq >= 8.20 / Rocq 9.x on PATH
./formal/coq/check.sh                     # native coqc if found, else Docker
COQ_MODE=docker ./formal/coq/check.sh     # coqorg/coq:8.20 (override with COQ_IMAGE)
```

`check.sh` compiles `Prelude`, `Model`, `Invariant`, `Theorems` and `Examples` in
order, fails on any `Admitted`/`admit`, then runs `Assumptions.v`. That prints
`Closed under the global context` for each of the 40 listed results: no `Admitted`
and no axioms. Checked on Dec 1 2026 with **Rocq 9.3.0** (native, Homebrew,
`COQ_MODE=native`) and **Coq 8.20.1** (`coqorg/coq:8.20`, `COQ_MODE=docker`). Both
runs print 40 × `Closed under the global context`. Expect deprecation warnings
(`From Coq`, `Nat.div_le_upper_bound`, `Local Notation`); they are harmless.

The checks are guarded so a runaway proof search can't exhaust memory:

- every `.v` file sets `Default Timeout 300`, so no single command runs past 300 s of wall time;
- each `coqc` gets `COQ_CPU_LIMIT` CPU seconds (default 600, via `ulimit -t`) and is
  killed if it uses more than `COQ_MEM_MB` of memory (default 3000);
- the Docker run caps the container at `COQ_MEM_MB` of memory and 2 CPUs.

A normal full check uses about 11 s of CPU. The slowest command is one `Qed`, at about 6 s.

## The model

### Steps

A `step s a s'` is one successful top-level transaction. A reverting call
changes nothing, so it is simply not a step. The premises of each constructor are the
function's `require`/`revert` checks; the post-state is its effects.

| `action` | Solidity | Premises (reverts) | Effect |
|---|---|---|---|
| `ATick t` | a new block | `now ≤ t` | `now := t` |
| `ABuy caller v slot` | `buy` 231-237, `_buySlot` 278-290 | `salesOpen` (214-217), `price(now) ≤ v`, `slot < LATER_BASE` (uint64), `now+minHorizon ≤ slotTime(slot) < deadline`, slot not minted | mint at `p = price(now)`; balance `+= p` (`msg.value` in, excess refunded in the same call) |
| `ABuyMany caller v slots` | `buyMany` 243-255 | `salesOpen`, nonempty, uint64 slots, `p·len ≤ v`, ≥ 1 bought, every new slot passes the guess checks | `buyLoop`: existing/duplicate slots skipped, others minted at `p` |
| `ABuyLater caller v` | `buyLater` 259-268 | `salesOpen`, `p ≤ v` | `laterSold++`, mint id `LATER_BASE + laterSold` |
| `ASeed a v` | `seed` 272-276 | not finalized | `seedOf[a] += v`, balance `+= v` |
| `AForce v` | SELFDESTRUCT / coinbase / withdrawal, or ETH at the address before deploy | — (any time) | balance `+= v` |
| `AProveCrossing ts` | `proveCrossing` 319-323, `_recordCrossing` 332-349 | not finalized, `startTime ≤ ts < deadline`; first proof: `now < deadline + NO_PROOF_DELAY`; later: `ts < crossingTime` | `crossingTime := ts`; first proof: `finalizeAt := now + FINALIZATION_DELAY` |
| `AProveCrossingNow` | `proveCrossingNow` 327-330 | same, with `ts = now` | same |
| `AVoidLate ids` | `voidLate` 364-376 | a proof exists, not finalized, each id `< LATER_BASE` exists and is late | the ids join `voided` (bitmap bits cleared) |
| `AFinalize W` | `finalize` 392-404 | not finalized; with a proof `finalizeAt ≤ now`, without `deadline + NO_PROOF_DELAY ≤ now`; `W` satisfies the oracle's contract | `finalized`, `target`, `winners := W`, `winnerCount := length W` |
| `AClaim caller id` | `claim` 537-547 | finalized, `id ∈ winners` (`isWinner`), `owner(id) = caller`, not claimed, no division by zero, amount ≤ balance | `claimed[id]`, `payout := amount` where amount = `payout` or `balance / winnerCount` if `payout = 0`, balance `−= amount` |
| `ARefundSeed caller to` | `refundSeed` 553-561 | `to ≠ 0`, finalized, `winnerCount = 0`, `seedOf[caller] > 0`, amount ≤ balance | `seedOf[caller] := 0`, balance `−=` it |
| `ATransfer caller from to id approved` | `transferFrom`/`safeTransferFrom` 573-604, Solady `_transfer`, `transferable` 579-582, `_beforeTokenTransfer` 590-594 | token exists, `owner = from`, `to ≠ 0`, caller is `from` or approved, `transferable(id)`, after finalization `caller = from` | `owner[id] := to` |

`reachable s` means: `s` is reached from a deployment `init t0 b0` (any time,
any ETH already at the address) by any finite sequence of steps.

### State

`now`, `balance`, the minted ids with `owner`, `boughtAt` (Solady extra data)
and `laterSold`, `seedOf`, `crossingTime` (0 = none), `finalizeAt`,
`finalized`, `target`, `winners`/`winnerCount`, `payout` (0 = unset),
`claimed`, `voided`. Ghost fields record history only: price paid per
ticket, every seeder, total seeded per address, forced ETH before and after
the first claim, the balance the first claim read (`g_snap`), and a log of
every claim and seed-refund payment (`g_log`). Ghosts never influence a step's
premises or any real field. They only record history for the theorems to talk about.

### Why one atomic step per transaction is faithful

Every function that sends ETH (`buy*`'s excess refund, `claim`, `refundSeed`)
finishes all its state changes before the send (checks-effects-interactions),
and does nothing after it but emit an event. Code the recipient runs during
the send therefore sees exactly the post-state of the outer call, so a
re-entrant call is equivalent to the next step in the trace. The model is
more permissive than the contract: it ignores the `nonReentrant` lock, which
can only remove behaviours. Solady's `safeTransferFrom` callback also runs after the
ownership change. Mints use no callback. Forced ETH can only arrive between steps.

`buyMany` is proved to equal a sequence of single `buy`s at the same price
and time (`buyLoop_buys`). The pool receives `msg.value` up front and refunds
the excess at the end, but nothing external runs in between.

### Abstractions and assumptions

* **Winner search (oracle).** `_pickWinners` and the bitmap are not modelled.
  `AFinalize W` accepts **any** `W` with `winners_spec`: `W` has no duplicates,
  every member is an existing ticket bought before `target` ("in time"), and
  `W` is nonempty when some in-time ticket exists. `isWinner(id)` is `id ∈ W`,
  and `winnerCount = |W|`. The theorems hold for every such `W`, which is stronger than for one
  fixed oracle. `winners_exist` shows such a `W` always exists, so the
  assumption is not vacuous. This is the contract the code is written to meet
  (README, comments in `_pickWinners` lines 406-451). `winnerCount` counts exactly
  the ids `isWinner` accepts. A slot at or before the target can't be late
  (`guess ≥ boughtAt + minHorizon`). `best == none` only when no in-time ticket
  exists. **The search itself (bitmap, binary search, closeness) is not verified
  here**, and since any in-time set is allowed, no theorem says *which* tickets win.
  `voided_never_in_time` checks the one link the model can: `voidLate` only removes
  tickets that are late for the final target, so the bitmap the search reads still
  holds every in-time slot.
* **Prices.** `price : nat -> nat` is abstract, with `basePrice ≤ price t`
  for all `t` (`wf_price`), and `1 ≤ basePrice` (constructor line 168). This
  is the one numeric fact taken on trust about Solady's `expWad`/`mulWad`
  (`price()` is `basePrice`, `maxPrice`, or `mulWad(basePrice, expWad(x))` with
  `x ≥ 0`).
* **`startTime ≥ 1`** (`wf_startTime`). `crossingTime == 0` encodes "no
  proof" and a proof's timestamp is `≥ startTime`. The constructor doesn't
  enforce it. The deploy script sets `startTime = block.timestamp`.
* **`minHorizon ≥ 1`** (constructor line 172: `≥ 24h`).
* **Headers and gas limits.** The proof steps accept any qualifying block the
  environment names: HeaderLib verification, the history window and the
  gas-limit check are abstracted. The header's timestamp is not tied to `now`.
  This over-approximates, which is sound for every theorem here.
* **Numbers.** Amounts and times are unbounded `nat`s. Solidity's checked
  arithmetic only reverts on values far beyond real balances and timestamps.
  `LATER_BASE`, `FINALIZATION_DELAY` (24h) and `NO_PROOF_DELAY` (30h) are
  parameters. No theorem depends on their values, only that slot ids are below
  `LATER_BASE`.
* **ERC-721 approvals.** Abstracted as the `approved` flag of `ATransfer`, so any
  operator may be approved. `_beforeTokenTransfer` returns early when
  `from == address(0)` (line 591, meant for mints). A transfer can't use that path:
  Solady's `_transfer` then requires `ownerOf(id) == from`, and an existing token's
  owner is never 0. So the model applies the transfer rule to every transfer.
* **ETH transfers to recipients.** A recipient that reverts makes the whole
  transaction revert, which is a non-step. The liveness theorems show the step is *enabled*:
  the pool has the balance and every check passes.
* **Not modelled:** gas (including `finalize()`'s cost over a pile of late
  slots), `tokenURI` and other views, `crossingBlock`, `ticketsSold`, events.

### Not vacuous (`Examples.v`)

With a small concrete configuration (`cfg_wf` shows it satisfies `WF`), two
explicit traces are reachable:

* `winner_trace`: deploy, buy slot 50, a proof at t=30, finalize at t=35 with
  `[50]` winning, and its owner claims the 1-wei pot.
* `refund_trace`: deploy with 5 wei already at the address, seed 3 wei, finalize
  at deadline + NO_PROOF_DELAY with no winner, and the seeder takes the 3 wei back.
  The 5 wei stay.

`winner_trace_solvent` applies `solvency` to the first.

## The theorems (all `Qed`; in `Theorems.v` unless noted)

### The inductive invariant (`Invariant.v`)

`Inv s` holds at deployment (`inv_init`) and is preserved by every step
(`inv_step`), so it holds in every reachable state (`inv_reachable`). Its
key parts, with `pot = Σ price paid + Σ seedOf + forced ETH before the first claim`:

* **tickets:** minted ids are distinct. Slot ids are `< LATER_BASE` and "not before" ids are
  `LATER_BASE+1 .. LATER_BASE+laterSold`, which is why the unchecked mint
  never overwrites a ticket. Each ticket paid `≥ basePrice` and was bought while sales
  were open.
* **seeds:** for each address, either `seedOf = total seeded` and no refund
  was paid, or `seedOf = 0` and exactly one refund of the total was paid.
* **before finalization:** no winners, no payments, nothing claimed.
* **after finalization:** `winners` meets the oracle contract for `target`,
  `winnerCount = |winners|`, `target = crossingTime` (or `deadline` without a proof).
* **claims:** `claimed[id]` holds exactly for the claim log's ids. Those ids
  are distinct winners, and every claim paid `payout`. A refund implies `winnerCount = 0`.
* **money before the first claim:** `balance = pot`, `payout = 0`.
* **money after the first claim:** `g_snap = pot`,
  `balance + Σ claims = g_snap + forced ETH after the first claim`,
  `payout = g_snap / winnerCount ≥ basePrice`.
* **proofs:** a proof's time is in `[startTime, deadline)` and
  `finalizeAt < deadline + NO_PROOF_DELAY + FINALIZATION_DELAY`.

### 1. Solvency

* `solvency`: in every reachable state, `obligations s ≤ balance s`, where
  the obligations are `Σ seedOf` before finalization, `Σ seedOf` once finalized
  with no winner, `unpaid × (balance / winnerCount)` before the first claim,
  and `unpaid × payout` after it (`unpaid` = winners not yet claimed).
* `claim_amount_covered`: whenever an unclaimed winner exists,
  `winnerCount ≠ 0` and `basePrice ≤ amount ≤ balance` for the amount `claim` would pay.
* `refund_amount_covered`: with no winner, every `seedOf[a] ≤ balance`.

### 2. Each winning ticket is paid at most once

* `claims_at_most_once`: the log has no ticket id twice.
* `claims_only_winners`: every claimed id is a winner.
* `claims_pay_the_payout`: every claim paid exactly `payout`.
* `total_claimed_le_snapshot`: Σ claims ≤ `g_snap`.
* `snapshot_is_first_claim_balance`: `g_snap` is the balance seen by the
  first claim, and only a claim can be the first claim.

### 3. Refunds and claims are exclusive; refunds are exact

* `claims_refunds_exclusive`: no trace contains both a claim and a seed refund.
* `refund_is_own_seed_once`: for each address, the log holds either no
  refund or exactly one, of exactly the total it seeded (and > 0).
* `seeded_ghost_step`: that total moves only on `seed()`, by `msg.value`.

### 4. The payout snapshot is nonzero

* `payout_ge_basePrice`, `payout_pos`: after the first claim, `payout ≥ basePrice ≥ 1`.
* `payout_zero_iff_no_claim`: with winners, `payout = 0` iff no claim was made yet,
  so 0 is a sound "unset" marker.
* `balance_covers_winners_before_first_claim`, `snapshot_covers_winners`:
  `winnerCount × basePrice ≤` the balance the first claim reads (each winner
  is a distinct ticket that paid `≥ basePrice`, and no ETH leaves before the first claim).

### 5. Liveness, as safety

* `finalize_due_bounded`: the time from which `finalize()` is allowed
  (`finalizeAt`, or `deadline + 30h` without a proof) is never later than
  `deadline + 30h + 24h`, whatever anyone does.
* `finalize_enabled`, `finalize_live`, `finalize_live_uniform`: from any
  reachable non-finalized state, at any time `T ≥` that bound (in particular any
  `T ≥ deadline + 54h`), a block at `T` followed by `finalize()` succeeds.
* `claim_live`: every unclaimed winner can be claimed by its current owner,
  right now, and pays `≥ basePrice`.
* `refund_live`: with no winner, every seeder with `seedOf > 0` can refund now.
* `money_accounted`: once finalized, the balance is exactly
  - no winner: `Σ seedOf + money paid for tickets + forced ETH`, and every
    ticket is late (or none was sold, when there was no proof);
  - winners, before the first claim: `winnerCount` equal shares plus dust `< winnerCount`;
  - after the first claim: `unpaid × payout + (g_snap mod winnerCount) +
    ETH forced in after the first claim`, with the dust `< winnerCount`.
* `settled_with_winners`: once every winner claimed, only dust and ETH
  forced in after the first claim remain.
* `settled_without_winners`: once every seed is refunded in a pool nobody won, only
  late tickets' money and forced ETH remain.

These match the README's "stuck for good" list: unclaimed shares, rounding
dust (< 1 wei per winner), ETH forced in after the first claim, late tickets'
money when nobody wins, and ETH forced in when no ticket can win. That last
case covers "no tickets were sold" and, slightly more broadly than the README
says, "every ticket was late".

### 6. Timing

* `no_moment_for_both`: no state admits both a first proof and a no-proof finalization.
* `no_first_proof_after_window`: once `deadline + 30h` has passed without a
  proof, no later state ever has one.
* `crossing_step`: a first proof happens before `deadline + 30h` and sets
  `finalizeAt = now + 24h`. Afterwards the crossing only moves earlier and
  `finalizeAt` never changes. `crossing_only_earlier` lifts this to any trace.
* `result_frozen`: after finalization, `finalized`, `target`, `winners`,
  `winnerCount`, `crossingTime` and the minted set never change, and
  `finalize()` cannot run again.
* `voided_never_in_time`: every slot `voidLate` removed is late for the final target.

### Transfers

* `transfer_rule`: before finalization a ticket moves only with no proof and before
  the deadline. After it, only an unclaimed winner moves, and only by its owner.
* `owners_frozen_between_proof_and_finalization`: from the first proof to
  finalization, no owner changes.
* `transfers_move_no_money`: transfers touch neither the balance, the
  payment log, `seedOf`, `claimed`, `payout` nor the winners.

## Findings

No trace violates a property above. Notes from the modelling:

1. `crossingTime == 0` doubles as "no proof yet". This is sound only because a proof's
   timestamp is `≥ startTime > 0`. The constructor doesn't require
   `startTime > 0` (`genesisTime ≤ startTime` allows 0). No real chain can
   produce such a proof (headers must be recent, and `proveCrossingNow` uses
   the current block), so it is not exploitable.
2. The README's stuck-ETH list names forced ETH "when no tickets were ever sold".
   Forced ETH in a pool where every ticket was late is equally stuck (it is
   not a seed and nobody wins). `money_accounted` states the exact split.
3. `payout == 0` is a sound "unset" marker only because every ticket costs at
   least 1 wei: `basePrice ≥ 1` (constructor) and `price() ≥ basePrice`
   (`wf_price`). The second fact is assumed here, not proved. It rests on Solady's
   `expWad` returning at least `1e18` for `x ≥ 0`. Solady's own tests pin
   `expWad(0) == 1e18`, and the project's invariant test asserts
   `price() >= basePrice()` (`test/MomentPool.invariant.t.sol:233`).

## Modelling gaps (what is *not* proved)

- The winner search itself (`_pickWinners`, the bitmap walk, `_laterBoughtBefore`):
  only its contract (`winners_spec`) is assumed. The theorems hold for every winner
  set that contract allows, so nothing here says the *closest* ticket wins.
- `price() ≥ basePrice` (Solady `expWad`/`mulWad` rounding) is assumed (`wf_price`).
- Header verification, the EIP-2935 window and the gas-limit check are abstracted
  as "the environment may name any qualifying block".
- Gas: `finalize()` is modelled as always fitting in a block. The README's
  `voidLate` story for late piles is outside the model.
- Unbounded naturals: no `uint` overflow (it would only revert, on absurd values).
- A recipient that reverts on ETH (claim to a contract owner, refund `to`) makes
  that call revert. Liveness means the call is *enabled*, not that every recipient
  accepts ETH; the README documents moving a winner to an address that can receive.
- Reentrancy is covered by the CEI argument above (atomic steps, any interleaving),
  not by modelling EVM call frames.
