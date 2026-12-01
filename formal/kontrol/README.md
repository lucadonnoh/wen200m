# Kontrol proofs for MomentPool (money safety)

Symbolic-execution proofs, run by [Kontrol](https://github.com/runtimeverification/kontrol)
(KEVM), of the money-handling properties of `src/MomentPool.sol` at commit `1082611`. They run on
the **compiled runtime bytecode**. That bytecode is byte-identical to the repo's own `forge build`
output (solc 0.8.30, prague, optimizer 200, metadata included; checked by sha256 of
`deployedBytecode`). The contract was not changed.

| File | |
|---|---|
| `MomentPoolKontrol.t.sol` | the harness: `setUp` and every `prove_*` proof (plus a small re-entering receiver) |
| `foundry.toml` | compiler settings for the work directory (the same as the repo's) |
| `run.sh` | builds and proves in a throwaway work directory with the Kontrol Docker image |
| `results/` | `kontrol list` / status output for the runs reported below |

## Results (Kontrol 1.0.255, Dec 1 2026)

**Status: 1 of the 22 property proofs is complete (proven). 4 were started and timed out with no
counterexample on the paths explored so far. 17 are written but were not run.** No property
failed. Reason: under Docker on Apple Silicon, KEVM runs under Rosetta (the image is amd64-only),
on a Docker VM shared with other agents' jobs. Each symbolic step serializes a ~0.9 MB
configuration (the symbolic storage map plus both contracts' bytecode), so a proof advanced by
roughly one KCFG node every few minutes. The build alone took 2.5-16 minutes depending on load.
The harness is ready to run to completion on a native x86-64 Linux box (or with `kup` natively);
see "How to rerun".

| # | Property | Proof | Result |
|---|---|---|---|
| — | deployment with the launch config | `setUp` | **passed** (14 nodes, 1m26s) |
| 4 | `refundSeed(address(0))` always reverts | `prove_refund_zeroRecipientReverts` | **proven** (`kontrol list`: `ProofStatus.PASSED`, 38 nodes, 0 pending/failing/stuck/vacuous, 4m25s) |
| 3 | `winnerCount != 0` ⇒ every `refundSeed` reverts | `prove_refund_revertsWithWinners` | **timed out** (69 nodes explored, 10 frontier nodes left, 0 failing) |
| 3 | `winnerCount == 0` (and J) ⇒ every `claim` reverts | `prove_claim_revertsWithoutWinners` | **timed out** (49 nodes, 11 frontier, 0 failing) |
| 1 | a successful `claim(id)` sets `claimed[id]`, and a second `claim(id)` by anyone reverts | `prove_claim_atMostOnce` | **timed out** (25 nodes, 3 frontier, 0 failing) |
| 5 | claim step preserves I1 | `prove_claim_preservesSolvency` | **timed out** (14 nodes, 2 frontier, 0 failing) |
| 5 | refund step preserves I2 | `prove_refund_preservesSolvency` | not run (queued behind the four above) |
| 4 | refund pays exactly `seedOf[caller]` to `to` and zeroes it | `prove_refund_exact` | not run |
| 2 | claim pays exactly `payout`; a non-zero payout never changes | `prove_claim_paysExactlyPayout` | not run |
| 1 | a re-entering winner never gets a second payment | `prove_claim_noReentrantDoubleClaim` | not run |
| 5 | `seed`, `buy`, `buyLater` steps preserve I2 | `prove_seed_/buy_/buyLater_preservesSolvency` | not run |
| 2,5 | after finalization, `buy`, `buyMany`, `buyLater`, `seed`, `finalize`, `proveCrossing`, `proveCrossingNow` and `voidLate` revert | `prove_closed_*` (8 proofs) | not run |
| 2 | `transferFrom` leaves balance, payout, winnerCount, seedOf and claimed alone | `prove_transferFrom_keepsMoneyState` | not run |
| 2,5 | the payable ERC-721 functions refuse ETH | `prove_erc721_refusesEther` | not run |

`results/kontrol-list.txt` has Kontrol's own status for each saved proof (`PENDING` = timed out).
"Timed out" means the run ended (container time limit) before every path was explored. The
explored paths had no failing node, but that is **not** a proof. Kontrol saves each proof's graph
in `$KONTROL_WORK/out/proofs`, and a rerun resumes from it.

One thing **is** established independently of Kontrol, by inspecting the same bytecode:
**ETH can leave the pool only through one routine.** The runtime code has exactly two `CALL`s,
and no `SELFDESTRUCT`, `CALLCODE`, `DELEGATECALL` or `CREATE`/`CREATE2`. The value-carrying `CALL`
(pc `0x2596`, Solady `safeTransferETH`, reverting with `ETHTransferFailed()`) is entered from
exactly three jump sites (`PUSH2 0x258e` at pcs `0x1032`, `0x1477` and `0x2462`), which match the
three source call sites: `claim`, `refundSeed` and `_refund` (the excess refund in `buy`,
`buyMany` and `buyLater`). The other `CALL` (pc `0x2fc9`, Solady's `onERC721Received` check) has a
hard-coded value of 0 (`PUSH0`). So no other function, `finalize()` included, can lower the
balance.

## How the proofs are set up

* `setUp()` deploys the pool with the launch config (the same as `test/utils/PoolFixture.sol`).
* Each proof then calls `kevm.symbolicStorage(address(pool))`: **every storage slot of the pool
  becomes an unconstrained symbolic value**, and `vm.deal` gives the pool a symbolic balance `bal`.
  The proof therefore starts from an arbitrary state, which covers every state reachable after any
  history of transactions. Only the `vm.assume`s written in the proof narrow it down. The
  immutables (deadline, prices, slot math) live in the bytecode, so they keep the launch values.
* The call under test is a low-level call, so a revert is an ordinary outcome: "if it succeeds,
  then ..." properties put their assertions under `if (ok)`, and "it reverts" properties assert
  `!ok`. A proof passes only if **every** symbolic execution path satisfies its assertions.
* Callers that receive ETH are fixed EOAs (`CLAIMER`, `RECIPIENT`, `SEEDER`, `BUYER`), so a
  balance delta measures exactly what the pool paid. Callers that only need to fail (a second
  claimer, a caller of a function that must revert) are symbolic addresses.
* A caller that sends value is funded first. So when a call is expected to revert, the revert comes
  from the pool, and not from the caller being unable to pay.

## Properties, exact statements

`bal` is the pool's balance before the call, `S` is arbitrary pool storage, and
`J := payout != 0 ⇒ winnerCount != 0`.

1. **At most one payment per ticket.**
   * `prove_claim_atMostOnce(id, bal, second)`: for any `S`, `bal` and `id`: if `claim(id)` by
     `CLAIMER` succeeds, then `claimed[id]` is true, and a following `claim(id)` from **any**
     address `second` reverts.
   * `prove_claim_noReentrantDoubleClaim(id, bal)`: the ticket owner is a contract whose
     `receive()` calls `claim(id)` again while it is being paid. If the outer claim succeeds,
     `claimed[id]` is set and the inner claim did not succeed.
2. **Fixed payout.** `prove_claim_paysExactlyPayout(id, bal, claimerBal)`: if `claim(id)`
   succeeds, the claimer's balance grows by exactly `payout'` (the stored payout after the call),
   the pool's balance drops by exactly `payout'`, and if `payout != 0` before the call, then
   `payout' == payout`. "Never changes once non-zero" for every **other** function follows from
   the `prove_closed_*` proofs and the bytecode facts below.
3. **Claims and refunds exclude each other.**
   * `prove_claim_revertsWithoutWinners(id, bal, caller)`: if `winnerCount == 0` (and, by J,
     `payout == 0`), then `claim(id)` reverts for every `id` and every caller.
   * `prove_refund_revertsWithWinners(bal, caller, to)`: if `winnerCount != 0`, then
     `refundSeed(to)` reverts for every caller and every `to`.
4. **Refund correctness.**
   * `prove_refund_exact(bal, caller, toBal)`: if `refundSeed(RECIPIENT)` by any `caller`
     succeeds, then the old `seedOf[caller]` was non-zero, `RECIPIENT` got exactly that amount, the
     pool lost exactly that amount, and `seedOf[caller]` is now 0.
   * `prove_refund_zeroRecipientReverts(bal, caller)`: `refundSeed(address(0))` always reverts.
5. **Inductive solvency.** Two ghost variables, both symbolic inputs to the proofs:
   * `paid`: the number of successful claims so far. Every successful claim sets `claimed[id]` for
     a winning `id` that was unset (proof 1), and nothing else sets it, so `paid` equals the number
     of winning ids with `claimed` set.
   * `seedSum`: the sum of `seedOf[a]` over all addresses.

   The invariant is `I := I1 ∧ I2`, with

   ```
   I1 :  paid <= winnerCount
         ∧ J
         ∧ (payout != 0  ⇒  balance >= (winnerCount - paid) * payout)
   I2 :  (!finalized ∨ winnerCount == 0)  ⇒  balance >= seedSum
   ```

   This is the task's I, made precise: I1 is "balance covers unpaid winners × payout once payout
   is set", and I2 is "balance covers every seed while nobody can win". After finalization with
   `winnerCount == 0`, nobody can ever win. Before finalization the seeds aren't yet spoken for,
   but they are covered too, which is what makes I2 inductive across `finalize()`.

   Two counting facts link the ghosts to storage. They are assumed in the pre-state, and are pure
   arithmetic about finite sets, not about the contract:
   * (C1) if `id` is a winner and `claimed[id]` is false, then `paid < winnerCount`. The
     `winnerCount` winners include `id`, which is not among the `paid` claimed ones. This leans on
     `winnerCount` being the number of ids `isWinner` accepts, which `finalize()` establishes and
     the repo's invariant test `invariant_winnersAreExactlyTheClosest` checks. It is not proven
     here.
   * (C2) `seedOf[a] <= seedSum` for every `a` (one term of a sum of non-negative terms).

   Steps proven (each from arbitrary storage satisfying `I`, C1/C2 and the size bounds):
   * `prove_claim_preservesSolvency(id, bal, paid)`: after a successful `claim(id)`, `I1` holds
     with `paid + 1`, and `winnerCount` is unchanged. (`I2` is untouched: by property 3, a claim
     only succeeds when `winnerCount != 0`, and it requires `finalized`, so I2's premise is
     false.)
   * `prove_refund_preservesSolvency(bal, caller, seedSum, toBal)`: after a successful
     `refundSeed`, the pool is finalized with `winnerCount == 0` (so I1 is vacuous), it paid
     exactly the old `seedOf[caller]`, and `balance' >= seedSum'`, where
     `seedSum' = seedSum - seedOf[caller] + seedOf'[caller]`.
   * `prove_seed_preservesSolvency`: `seed()` adds exactly `msg.value` to `seedOf[SEEDER]` and to
     the balance, and leaves payout and winnerCount alone, so I2 is kept (and I1, since a seed
     needs `!finalized`).
   * `prove_buy_preservesSolvency` and `prove_buyLater_preservesSolvency`: at a fixed time inside
     the sale (`T0 + 3 days + 17s`, where `price()` is a constant), a successful buy keeps exactly
     `price()` of whatever is sent, and leaves `seedOf[a]` (any `a`), payout, winnerCount and
     finalized unchanged. The balance only grows, so I is kept.
   * `prove_closed_*`: once `finalized`, `buy`, `buyMany`, `buyLater`, `seed`, `finalize`,
     `proveCrossing`, `proveCrossingNow` and `voidLate` all revert, for any caller, value and
     arguments.

   The other transitions:
   * **ETH can leave the pool through only one routine.** The runtime bytecode has exactly two
     `CALL` opcodes, and no `SELFDESTRUCT`, `CALLCODE`, `DELEGATECALL` or `CREATE*`. One `CALL`
     (at pc `0x2596`) is Solady's `safeTransferETH`, reached from three jump sites: `claim`,
     `refundSeed`, and `_refund` (the excess refund in `buy`/`buyMany`/`buyLater`). The other
     (pc `0x2fc9`) is Solady's `onERC721Received` check, with a hard-coded value of 0 (`PUSH0`).
     So every other function, `finalize()` included, can only keep or raise the balance.
   * `finalize()` moves no ETH and runs only when `!finalized`. When it runs, `payout == 0` (by
     J and `payout != 0 ⇒ finalized`), so I1's payout clause is vacuous. I2's premise either
     stays true with the same balance and seedSum, or turns false.
   * Forced ETH (selfdestruct, block rewards) only raises the balance, which keeps I.
   * Re-entrancy: each step proof starts from arbitrary storage, so a nested call is covered
     whenever I holds at the moment of the nested call. `claim` and `refundSeed` do all their
     storage writes before their one external call, and read nothing after it, so at that moment
     the state is already the post-state, and I already holds. The nested call also can't
     re-enter `claim`/`refundSeed` (`nonReentrant`; see `prove_claim_noReentrantDoubleClaim`).

## Assumptions (all proofs)

* **Size bounds:** the pool's balance, every caller's balance, `msg.value`, `payout` and
  `seedSum` are `< 2^128` wei (all the ETH in existence is below 2^87 wei). `winnerCount < 2^64`.
* **Hashing:** Kontrol's standard keccak lemmas, i.e. keccak is injective and never equals a
  concrete number. So Solidity mapping slots never collide with each other or with fixed slots.
* **The ghosts and counting facts C1/C2** above. C1 rests on `finalize()` computing
  `winnerCount` as the size of the winner set. That is the repo's fuzzed invariant, not proven
  here.
* **Recipients** of claim/refund payments in the step proofs are plain EOAs. A contract recipient
  only adds a nested call (see "Re-entrancy"), plus the re-entrancy proof for claim.
* `buy`/`buyLater` are proven at one fixed timestamp (so the exp-based price is a constant), and
  `buyMany` only in the "reverts after finalization" form.

## How to rerun

```sh
formal/kontrol/run.sh            # build, then prove everything in run.sh's PROOFS list
formal/kontrol/run.sh build
formal/kontrol/run.sh prove prove_claim_atMostOnce prove_refund_exact
formal/kontrol/run.sh show prove_claim_atMostOnce   # inspect one proof's KCFG
```

`run.sh` copies `src/`, `lib/` and the harness into `$KONTROL_WORK` (default
`$TMPDIR/wen200m-kontrol`), so nothing is written inside the repo. It uses the image
`runtimeverificationinc/kontrol:ubuntu-jammy-1.0.255` (amd64; it runs under Rosetta on Apple
Silicon), sets `KPROFILE_TELEMETRY_DISABLED=true`, and proves with `--network none`. Only the
first build needs the network, to fetch solc 0.8.30.

Every container is capped (`KONTROL_MEMORY`, default 6g, no extra swap; `KONTROL_CPUS`, default
4), killed after `KONTROL_TIMEOUT` seconds (default 3600), and named (`KONTROL_NAME`), so it can
be stopped by name without touching anything else on a shared Docker VM. `KONTROL_DETACH=1` runs
it in the background, with the log in `$KONTROL_WORK/logs/<name>.log`. Proving uses
`--optimize-performance $KONTROL_FRONTIER`: no rewrite logging, no stack checks, 120 s SMT timeout,
and parallel branches per proof. Rerunning resumes saved proofs; add
`KONTROL_ARGS=--reinit` to start over.

To finish the remaining proofs, run them on a native x86-64 Linux machine (or a
`kup install kontrol` toolchain) with a few hours of budget, for example
`KONTROL_TIMEOUT=14400 KONTROL_WORKERS=4 formal/kontrol/run.sh`. If a proof then reports a
failing node, `run.sh show <name>` prints the failing path and its counterexample.
