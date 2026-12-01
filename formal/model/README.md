# Differential test: README model vs `MomentPool`

An independent executable model of "wen 200M?", written from the repo's `README.md` alone, run
against the real contract on a local anvil. Thousands of random games compare model and chain after
every step. The contract is never modified.

```
formal/model/
  src/model.ts      the model (pure TypeScript state machine, no chain code)
  src/driver.ts     random games + comparison against anvil; replay; repro mode
  src/repros.ts     minimal sequences, one per discrepancy class
  src/rpc.ts        batched JSON-RPC client, seeded PRNG (sfc32)
  src/summarize.ts  merges the per-worker summaries
  src/report.ts     prints the coverage/results tables below from results/
  history/model.v0-readme-only.ts   the model exactly as written before the contract was opened
  run.sh            builds the contract into .build/, starts anvil(s), runs the driver
  mutants.sh        harness sensitivity: mutated copies of the contract (in .build/ only)
  results/          summaries and every game that showed a discrepancy (replayable)
```

## How the model was built

1. **README only.** `src/model.ts` was written from the Rules, Lifecycle, Trading tickets and Known
   limitations sections of `../../README.md`, before `src/MomentPool.sol` was opened. That version
   is frozen in `history/model.v0-readme-only.ts`. Each choice the README leaves open is marked `[I#]`
   in the code (list below).
2. **Then the contract and ABI**, only to call functions and to classify discrepancies. Contract
   reverts are mapped to the model's rule names (`ERRMAP` in `driver.ts`). When a call breaks
   several rules at once, the model returns all of them and the contract may report any one, so
   check order isn't counted as a discrepancy.
3. **Evidence-driven revisions.** Each change was classified as either a **model bug** `[M#]`,
   fixed outright, or a README **ambiguity or omission** `[D#]`. For a `[D#]`, model v1 adopts the
   contract's reading, while `new Model(cfg, { readme: ["D4"] })` (or `--readme D4`, or
   `--model v0`) restores the README-only reading. That's how each repro shows its discrepancy.
   - D1–D10 and M1–M3 were found by random games, against model v0 or v1.
   - D11–D13 need equal block timestamps or a crossing off the slot grid, which random games
     produce only in free mode and rarely. They were spotted while reading the contract to
     classify the others, then confirmed by directed sequences (R9–R11). Results below say
     whether random games also hit them.
   - D14–D15 come from the constructor suite.

The model is plain bigint arithmetic. The price is `basePrice * 2^((min(t, cap) - start) / period)`,
computed in floating point on the fractional exponent, and compared within 1e-9 relative. When a
buy succeeds, the pool keeps the on-chain price; the driver checks it against the model's within
that tolerance and then books the exact amount, so every other balance check is exact to the wei.

### Interpretations made from the README (v0)

| id | README text | v0 reading |
|---|---|---|
| I1 | "doubles every 7 days, rising a little every block, until Jan 30, 2027" | continuous `2^(dt/period)` from launch, flat after the cap |
| I2 | sales: "Open", "Sales stop" at the proof | open while unproven and `now + minHorizon < deadline` |
| I3 | "slots at least 7 days after you buy and before the deadline" | `slotTime >= now + minHorizon` and `slotTime < deadline` |
| I4 | "`buyMany` skips (and refunds) slots someone already owns" | value must cover the free slots only |
| I5 | (silent) a batch that buys nothing | succeeds, refunds everything |
| I6 | "not before" ticket window | same as slots (`salesOpen`) |
| I7 | "token ids from `LATER_BASE` = 2^64" | first id is `LATER_BASE` |
| I8 | "tickets move freely until the first proof (or the deadline, without one)" | free while `now < deadline` and unproven |
| I9 | "after it only an unclaimed winner moves, and only by its owner directly" | owner itself, not approved/operator |
| I10 | "allowed 24h after the first proof" / "finalizes at deadline + 30h" | inclusive; an earlier header doesn't move it |
| I11 | "anyone can `seed()` extra ETH" | positive amounts, until finalization |
| I12 | "ETH forced in … before the first claim goes to the winners" | pot = balance at the first claim, payout = pot / winners |
| I13 | "a qualifying header from before the deadline" | applies to `proveCrossingNow` too |
| I14 | "submit an **earlier** qualifying header" | earlier = lower block number; not earlier reverts |
| I15 | "from then on the pool refuses a *first* proof" | first proof refused at `now >= deadline + 30h` |
| I16 | `voidLate` takes late slots out | all-or-nothing; every id must be an un-voided late slot |
| I17 | "or every 'not before' ticket bought in time if they're closer" | they win only if strictly closer |
| I18 | "Each winning ticket's current owner calls `claim`" | owner only; once |
| I19 | "refunded … only if no ticket can win" | after finalization with zero winners; whole seed to `to`, `to != 0` |
| I20 | (silent) approvals during the freeze | always allowed (approvals aren't moves) |

Late = "bought at or after the proven block" (by block number in v0). `isTaken`, `slotTime`,
`transferable` (for the owner), `isWinner` and `claimed` follow directly.

### What the differential test changed

| id | kind | what the contract does (the README is silent or ambiguous) | repro |
|---|---|---|---|
| D1 | README omission | nothing sells before `startTime` (`salesOpen` false, `SalesClosed`) | R3 |
| D3 | README ambiguity | the first "not before" id is `LATER_BASE + 1` | R1 |
| D4 | README ambiguity | `buyMany` needs `price × slots.length` (taken ones included) and refunds the taken ones | R5 |
| D5 | README omission | `seed()` with 0 ETH succeeds | R2 |
| D6 | README omission | `voidLate` ignores "not before" ids, existing or not | R7 |
| D7 | README ambiguity | `buyMany` reverts `EmptyBatch` when empty and `SlotTaken` when every slot is taken | R6 |
| D8 | README omission | a qualifying block from before `startTime` can't be proven (`BeforeStart`) | R4 |
| D9 | README ambiguity | sales are open at `now + minHorizon == deadline`: a "not before" ticket still sells | R8 |
| D10 | README omission | `voidLate` skips slots already voided (and repeats) | R7 |
| D11 | README ambiguity, not on mainnet | a slot and the "not before" tickets equally close share the pot | R11 |
| D12 | README wording, not on mainnet | late = bought at a timestamp ≥ the crossing timestamp, not "at or after the proven block" | R9 |
| D13 | README wording, not on mainnet | "earlier" proof = earlier timestamp, not earlier block | R10 |
| D14 | README omission | the constructor also rejects zero threshold, base price, doubling period or slot length; a cap outside [start, deadline]; `deadline <= start + minHorizon`; `genesis > start`; and a cap so far that `expWad` would overflow | ctor suite |
| D15 | README imprecision | the season limit counts the 65,536-slot groups it touches (≤ 512), not slots: a misaligned season with fewer than 512 × 65,536 slots can still be rejected | ctor suite |
| M1 | model bug | a transfer of a missing ticket fails the transfer rule too (the contract reports `NotTransferable`) | — |
| M2 | model bug | `buyMany` skips an owned slot before checking its range ("skips slots someone already owns") | — |
| M3 | model bug | after finalization, a move by the owner naming another `from` isn't "by its owner directly" (`NotTransferable`) | — |

D11–D13 need two blocks with the same timestamp, or a timestamp off the slot grid. Neither can
happen on mainnet (post-Merge timestamps are `genesis + 12k` and strictly increasing), so on the
deployment target they match the README. They would matter on a chain where they can happen
(anvil, some L2s), or with a wrong `genesisTime`.

No discrepancy was classified as a contract bug.

### Directed scenarios (must agree with v1)

`./run.sh --repro all` also runs eight hand-written sequences for paths that random games reach
rarely. All of them agree with the model. With `--trace`, a run prints each step and the final
winners, so you can see each one takes its intended path:

| | path |
|---|---|
| S1 | first proof at deadline + 30h − 1 accepted; an earlier block replaces it after deadline + 30h; `finalizeAt` stays 24h after the first proof (1 s early reverts) |
| S2 | first proof at exactly deadline + 30h → `ProofWindowClosed`; finalization without a proof; the "not before" ticket wins; transfers free at deadline − 1, frozen at the deadline |
| S3 | two slots tie around the moment; forced ETH before the first claim is shared, after it stays; post-finalization moves: operator ✗, owner ✓ (safe transfer), loser ✗, claimed ✗; double claim ✗; no seed refund with winners |
| S4 | early crossing, late pile above it (one voided), an in-time slot beyond the pile beats an in-time "not before" ticket; a late "not before" ticket can't win |
| S5 | winner search with the moment inside an empty 65,536-slot group: the slot below is in the previous group, the one above in the next |
| S6 | every ticket late (an earlier proof replaces a `proveCrossingNow`): no winner; seed refund once (zero address ✗, again ✗); late money stays |
| S7 | four transactions in the crossing block (automine off): a buy ordered before `proveCrossingNow` is late; `buyLater` and `buy` after it revert `SalesClosed` |
| S8 | a "not before" ticket whose purchase mines the crossing block is late and isn't counted when the "not before" tickets win |

## The harness

- **Node.** anvil 1.5.1 on port 8551 (extra workers on 8571, 8572, …; 8545 is left to the demo),
  with base fee 0. Every action sets its block's timestamp with `evm_setNextBlockTimestamp`.
  Reverting transactions are still mined (explicit gas), and their reason is decoded from
  `debug_traceTransaction`.
- **Headers.** anvil 1.5.1 has no EIP-2935 contract, so `MockHistory` (test/utils/HeaderUtils.sol)
  is etched at the EIP-2935 address. Before each `proveCrossing`, the driver writes the real anvil
  block hash into it with `anvil_setStorageAt`, but only if the block is within 8191 blocks of the
  proving block, which emulates the real window (`BLOCKHASH` covers the last 256 natively). Header
  RLP is rebuilt from `eth_getBlockByNumber` and checked to hash to the block hash. Invalid proofs:
  non-qualifying blocks, tampered fields (hash mismatch), future block numbers, blocks pushed out
  of the window by mining 8,190+ blocks.
- **Each game:** revert to a base snapshot, then deploy a fresh pool with a random valid config:
  - slot length (12s, or 2/5/7s in free mode);
  - start before, at or after the deploy;
  - minimum horizon 24h–7d, sales window 2h–30d, doubling period 1h–7d;
  - cap anywhere in the season, threshold just above anvil's gas limit;
  - genesis chosen so the season's slot numbers straddle a 256-slot word or a 65,536-slot group
    boundary in 60% of games.
- **Modes:**
  - **mainnet** (65%): every block timestamp sits on the slot grid and strictly increases;
  - **free:** arbitrary timestamps, occasionally equal to the previous block's, and crossings aimed
    at off-grid tie points.
- **Actors:** five players, an operator and a stranger (anvil accounts 1–7), and the zero address.
- **Actions** (weights depend on the phase; time jumps are scaled to the sales window and aimed at
  boundaries: start ± 1, `deadline − minHorizon` ± 1, deadline ± 1, cap ± 1, `finalizeAt` ± 1,
  deadline + 30h ± 1):
  - buys: `buy` / `buyMany` / `buyLater` with excess, exact, exact − 1 wei, under, and free-slots-only
    payment; slots clustered around the planned crossing, at range edges, taken slots, neighbours of
    owned slots, word and group edges, garbage;
  - `seed`, including 0;
  - gas limit raises and drops (dips between qualifying blocks); mining 1–6, ~256 or ~8,190 blocks;
  - proofs: `proveCrossing` (earlier, later, non-qualifying, tampered, future, out of window) and
    `proveCrossingNow` (aimed at exact hits and slot–slot or slot–deadline midpoints);
  - `voidLate` with late, in-time, missing, "not before" and repeated ids;
  - `finalize`, `claim` (winners, losers, missing ids, non-owners, with ETH), `refundSeed`
    (to anyone, or the zero address);
  - `transferFrom` / `safeTransferFrom` by the owner, the approved address, an operator or a
    stranger, with a wrong `from`, to the zero address, or with ETH; `approve`, `setApprovalForAll`;
  - forced ETH (a `SELFDESTRUCT` in a creation transaction, or `anvil_setBalance`); plain ETH sends.
- **After every step:**
  - success/revert and the mapped error;
  - the exact ETH delta of the pool and of every actor (gas included);
  - `salesOpen`, `price` (1e-9), `crossingTime`, `crossingBlock`, `finalizeAt`, `finalized`,
    `target`, `winnerCount`, `payout`, `ticketsSold`, `laterSold`;
  - `seedOf` and `balanceOf` for every actor;
  - for every ticket: `ownerOf`, `isLate`, `voided`, `transferable`, `isWinner`, `claimed`,
    `getApproved`;
  - `isTaken` for recently tried slots.

  At the end of each game it also compares `guessOf`, `boughtAt`, the `tokenURI` status (won,
  claimed), and `isApprovedForAll` for every pair. A state discrepancy ends the game, since model
  and chain have diverged; a wrong-error discrepancy is recorded and the game goes on.
- **Reproducible:** game `n` uses seed `n`. Every game with a discrepancy is saved with its config
  and concrete steps, and `--replay` reruns it on any fresh node (all times shift by the node's
  start time, which leaves the game unchanged).

## Coverage

Runs (`results/<run>/summary.json`; `node_modules/.bin/tsx src/report.ts` regenerates this):

| run | model | games | steps | transactions (reverted) | games without discrepancy |
|---|---|---|---|---|---|
| v0 (seeds 1–280) | v0, README only | 280 | ≥ 5,993 | — | 28 |
| v0b (seeds 20000–20079) | v0, README only | 80 | 1,043 | 990 (605) | 23 |
| v1 (seeds 10000–10299) | v1, first revision | 300 | 10,565 | 10,047 (6,361) | 255 |
| v2 (seeds from 100000, 4 workers) | final | 506 | 19,703 | 18,715 (12,011) | **506** |
| dense (seeds from 200000, 3 workers, `--dense`) | final | 631 | 31,317 | 30,030 (17,544) | **631** |

That's 1,797 games and about 68,600 steps in all, 1,137 of them on the final model with no
discrepancy. The v0 node died, and its total is counted from the games it saved. An earlier
attempt at the final run was killed by the tool's 30-minute background limit before writing its
totals. It saved no discrepancy and isn't counted.

**What the final-model games reached** (v2 + dense):
- settlement: 1,137 finalized, 685 with a proof, 452 without; 315 earlier proofs replacing a
  later one; 180 games with late tickets (133 finalized past unvoided late slots), 69 with voids;
- winners: 20 two-slot ties, 77 exact hits (slot time = moment), 269 won by "not before" tickets,
  199 with no winner;
- calls: 876 games with claims (1,031 claims), 109 seed refunds, 982 `SELFDESTRUCT` forced-ETH transfers (plus balance overrides);
  4,324 `buy`, 1,384 `buyMany`, 1,325 `buyLater`;
- every reachable custom error, 31 kinds, including `BeforeStart`, `OutOfWindow`, `NotCanonical`,
  `ProofWindowClosed`, `NotEarlier`, `EmptyBatch` and `NoSuchTicket`.

Never triggered:
- unreachable from EOAs or by design: `AccountBalanceOverflow`, `BalanceQueryForZeroAddress`,
  `Reentrancy`, `TokenAlreadyExists`, `TransferToNonERC721ReceiverImplementer`;
- left to other suites: `BadConfig` (the constructor suite below) and `BadRlp` (headers here are
  always well-formed RLP).

**Constructor suite** (`--ctor 300`): 300 configs, each a random valid one with one perturbation.
- Agree: the README's three rules (horizon < 24h, horizon = 24h, deadline on the grid), slot
  length 0, and every unperturbed config.
- Disagree, all D14/D15: configs the README calls valid but the constructor rejects. That's
  zero threshold, base price or doubling period; a cap outside the season; the deadline at
  `start + minHorizon`; genesis after the start; an expWad overflow; and 5 of 23 long seasons
  just under 512 × 65,536 slots that touch 513 groups (D15).

## Results

**No contract bug found.** Every discrepancy falls into one of these:
- a README ambiguity or omission (D1, D3–D15), where the contract's reading is defensible and
  now documented in the model;
- a model bug (M1–M3), fixed in the model;
- error precedence when several rules fail at once.

Minimal sequences: `./run.sh --repro all` (R1–R11 for the D items, S1–S8 must agree). Each R
sequence shows its discrepancy under the README-only reading and agrees under v1:

```
R1-later-ids                   README reading: view:ownerOf             v1: agrees
R2-seed-zero                   README reading: seed:chain-accepts       v1: agrees
R3-sales-wait-for-start        README reading: view:salesOpen           v1: agrees
R4-proof-before-start          README reading: prove:chain-rejects      v1: agrees
R5-buymany-pays-for-skipped    README reading: buyMany:chain-rejects    v1: agrees
R6-buymany-nothing-to-buy      README reading: buyMany:chain-rejects    v1: agrees
R7-voidlate-skips              README reading: void:chain-accepts       v1: agrees
R8-sales-close-inclusive       README reading: buyLater:chain-accepts   v1: agrees
R9-late-by-timestamp           README reading: view:isLate              v1: agrees
R10-earlier-by-timestamp       README reading: prove:chain-rejects      v1: agrees
R11-slot-ties-not-before       README reading: view:winnerCount         v1: agrees
S1 … S8                        —                                        v1: agrees
```

Random games found D1–D10 and M1–M3. Model v0 shows D1, D3, D4, D5, D6 and D7; model v1 shows
D8, D9, D10 and M3. Random games never showed D11–D13. Equal timestamps and off-grid crossings
are rare in free mode, and the v0 games usually stopped at an earlier discrepancy first.

**README fixes worth making:**
1. "Not before" ids are `LATER_BASE + 1, + 2, …`, not "from `LATER_BASE`". (D3)
2. `buyMany`: send `price() × slots.length`, taken ones included; the taken ones are refunded. A
   batch that buys nothing reverts (`SlotTaken`, or `EmptyBatch` when empty). (D4, D7)
3. There is a launch time (`startTime`): nothing sells before it, and blocks before it can't be
   proven. (D1, D8)
4. When sales close: at the first proof, or once `now + minHorizon > deadline`. At exactly
   `deadline − minHorizon` a "not before" ticket still sells. (D9)
5. `voidLate` ignores "not before" ids and slots already voided. (D6, D10)
6. `seed()` accepts any amount, including 0, until finalization. (D5)
7. Ties: the contract shares the pot when the "not before" tickets are *as close as* the best
   slot, while Lifecycle says "if they're closer". The claim that a slot and the "not before"
   tickets can never tie holds only while block timestamps sit on the slot grid (mainnet, with
   the right `genesisTime`). (D11)
8. "Bought at or after the proven block" and "an **earlier** header" are implemented with
   timestamps. That's the same on mainnet, but saying "timestamp" would be exact. (D12, D13)
9. Constructor: list every check, and state the season limit as "touching at most 512 groups of
   65,536 slots". (D14, D15)

### Is the harness sensitive? (mutants)

`./mutants.sh` builds six mutated copies of the contract into `.build/mutants/` (the repo's
`src/` is never touched) and runs dense random games plus the repro and scenario set against each:

| mutant (one-line change) | random games (30 dense each) | repros / scenarios that disagree |
|---|---|---|
| `late-strict`: `isLate` uses `>` instead of `>=` | 2 games (`view:isLate`) | R9, S7 |
| `sales-strict`: `salesOpen` uses `<` instead of `<=` | 2 games (`view:salesOpen`) | R8 |
| `void-any`: `voidLate` drops the `NotLate` check | 4 games (`void:chain-accepts`) | S4 |
| `payout-live`: the payout is recomputed at every claim | 3 games (`claim:eth-flow`) | S3 |
| `operator-after-final`: approved operators can move winners after finalization | 1 game (`transfer:chain-accepts`) | S3 |
| `later-count-incl`: a "not before" ticket bought at exactly the crossing time counts as in time | 0 games | S8 (written after this mutant survived) |

So all six are caught, but the last only by a directed scenario. Random games rarely put a
"not before" purchase in the crossing block itself. That gap was closed by S8, not by the generator.

## How to rerun

```sh
cd formal/model
./run.sh                                         # 300 games, seed 1, one anvil on :8551
WORKERS=4 ./run.sh --games 2000 --seed 1 --out results/run   # 4 anvils, seeds split between them
./run.sh --model v0 --games 50 --out results/v0  # the README-only model (shows D1–D13)
./run.sh --replay results/v2/game-12345.json      # replay a saved game, printing each step
./run.sh --repro all                              # R1–R11 (README reading vs v1) and directed S1–S8
./mutants.sh 30                                   # six mutants × 30 dense games + the repro set
node_modules/.bin/tsx src/report.ts               # coverage/results tables from results/
./run.sh --games 1 --seed 42 --trace              # one game, with a line per transaction
./run.sh --games 500 --dense                      # denser games: ~10 tickets each, more late tickets and ties
./run.sh --ctor 300                               # constructor suite: README config rules vs the constructor
node_modules/.bin/tsc -p .                        # type-check
```

`run.sh` compiles `src/MomentPool.sol` and `test/utils/HeaderUtils.sol` into `.build/`, so it doesn't
touch the repo's `out/`. It uses `frontend/node_modules` (viem, tsx) through a symlink. Ports:
`PORT` (default 8551), plus `EXTRA_PORT_BASE + i` for worker `i` (default 8571, …).

## Limitations

- The 8191-block window is emulated in the mock, so its exact edge is a property of the harness.
  What the test exercises is the contract's use of it: `BLOCKHASH` first, then the history contract,
  `OutOfWindow` and `NotCanonical`.
- Error names are compared through a mapping. When several rules fail at once, any one of them is
  accepted.
- The price is checked within 1e-9 relative (the repo's own `MomentPool.diff.t.sol` checks 1e-12).
- Receivers are EOAs. Contract receivers (`safeTransferFrom` callbacks, ETH-refusing claimants),
  reentrancy and Seaport aren't modelled.
- Gas limits (`finalize` walking large late piles) aren't measured.
