# Launch rehearsal: anvil fork of Sepolia

Sepolia already runs Glamsterdam, with a gas limit around 200M. The rehearsal forks it and runs the
real deploy script and the post-deploy check, then the whole game: buys, the crossing, both proof
paths, real Glamsterdam headers through `BLOCKHASH` and the real EIP-2935 contract, finalize, claim,
seed refund. The monitor is asserted at each step.

```sh
script/rehearse-sepolia-fork.sh     # ~2 minutes. Needs foundry, jq, node, frontend/node_modules
```

The run is repeatable. Each run starts a fresh fork on port 8553, uses fresh random keys, and writes
its broadcast files, monitor state, log and `summary.json` to a temp dir (`WORK=...` to choose one).
It writes nothing inside the repo except build output, and it shuts anvil down on exit.

| File | Role |
|---|---|
| `script/rehearse-sepolia-fork.sh` | Starts the fork, deploys with `script/DeployMomentPool.s.sol`, runs `script/VerifyDeployment.s.sol`, runs the lifecycle, then verifies again |
| `frontend/scripts/rehearse-sepolia-fork.ts` | The lifecycle (viem, plus `rawHeader` from `frontend/src/chain.ts`), with an assertion at every step |

## Result (2026-11-30, commit 1082611, Foundry 1.5.1, Node 24)

**Passed.** Fork block 12,246,283, gas limit 199,804,689, so `THRESHOLD` = 202,002,540 (1.1% above;
the deploy script's 99% guard passed).

### Pool A: the launch config, deployed by the real deploy script

The deploy used `ALLOW_ANY_CHAIN=true GENESIS=1655733600 THRESHOLD=202002540` and a fresh key, and
took 4,108,582 gas. Then, step by step:

1. **Post-deploy check:** 53/53 checks passed. The runtime code is byte-identical to a fresh build;
   164 bytes are filled in for immutables. All parameters matched, the deadline was nudged to
   2027-08-31 00:00:01 UTC (off Sepolia's slot grid), the state was fresh, and the deploy block was
   pinned.
2. **Buys:** `buy` (alice, start + 8.5d), `buyMany` of 6 slots (bob, start + 12d), `buyLater`
   (carol) and `seed(0.05)` (dave). Rejected as expected: `SlotTaken`, `GuessTooSoon`, and
   `proveCrossingNow` → `BelowThreshold`. Monitor: `LARGE BUY` (6 tickets), the seed, and the
   approach warning (98.9%).
3. **Nine days later** (anvil time), erin buys a far slot at 2^(9/7) x the base price.
4. **Crossing:** `evm_setBlockGasLimit(threshold)` mines block X = 12,246,297. Monitor:
   `UNPROVEN CROSSING: block 12246297 ... 8190 blocks (~27.3h) left`, exit 2.
5. **Sniper:** a buy in X+1 goes through (the pool can't know about the crossing yet).
6. **Path (b):** `proveCrossingNow()` lands in X+2 (46,494 gas). Sales close, and the sniper is not
   yet late. Monitor: `EARLIER BLOCK PROVABLE: block 12246297`, exit 2.
7. **Path (a):** `proveCrossing(header of X)` rebuilt by `rawHeader` (52,304 gas) goes through
   `BLOCKHASH` and replaces X+2. Now the sniper is late and erin is not. Rejected first:
   X−1 → `BelowThreshold`, X+2 → `NotEarlier`, a header with one nibble flipped → `NotCanonical`.
   `monitor --list-late` prints `[<sniper slot>]`.
8. **voidLate:** `voidLate([alice])` → `NotLate`; `voidLate([sniper])` takes 33,971 gas. Before the
   24h are up, `finalize()` → `NotFinalizable`, and transfers → `NotTransferable` (frozen).
9. **Solvency alarm:** the balance was set one wei short with `anvil_setBalance`. The monitor raised
   `SOLVENCY ... (short 1 wei)` and exited 2. The balance was then restored.
10. **finalize()** at `finalizeAt` (120,143 gas). Alice wins alone, 12.0h before the moment. The
    sniper's late ticket was skipped.
11. **claim:** bob → `NotOwner` / `NotWinner`; a losing transfer → `NotTransferable`. Alice's
    claim paid the whole pot, 0.056438534487305798 ETH (86,411 gas), leaving the pool at 0. A
    second claim → `AlreadyClaimed`.
12. **Post-lifecycle check:** `EXPECT_FRESH=false` passes 32/32 (code and parameters are unchanged).
    `EXPECT_FRESH=true` fails loudly with 16 failures and a non-zero exit.

### Pool B: same code, real Sepolia Glamsterdam headers

Pool B covers blocks from before the fork point. Its threshold is the lower of the two blocks' gas
limits, and its `startTime` is one hour before the older block.

- The real headers are 23 RLP fields (Glamsterdam's `blockAccessListHash` and `slotNumber`
  included). Rebuilt through anvil by `rawHeader`, they hash to Sepolia's block hashes.
  `frontend/scripts/header-rlp.ts` prints the same bytes.
- A ticket bought now and a 0.01 ETH seed are added before any proof.
- **`BLOCKHASH` path:** block F−20 (25 blocks back), 73,561 gas.
- **EIP-2935 path:** block F−2000 (2,005 blocks back, where `BLOCKHASH` returns 0 and the real
  history contract returns the real hash), 62,811 gas. It replaces the later proof.
- Rejected: F−9000 → `OutOfWindow`; F−2000 with its last byte changed → `NotCanonical`; F−20 again
  → `NotEarlier`; a buy after the proof → `SalesClosed`.
- The ticket is late (bought after the real crossing block). `finalize()` finds no winner
  (139,466 gas), `refundSeed` returns the 0.01 ETH, and the late ticket's 0.000517 ETH stays in the
  pool, as the README says.

Gas numbers use anvil's **Prague** rules. Glamsterdam prices new state higher (README: about 118k
per extra slot in `buyMany` on Sepolia).

## What anvil can't do (and how the rehearsal works around it)

1. **Locally mined blocks are Prague-format.** anvil 1.5.1 reports `hardFork: Prague` and mines
   21-field headers, without the Glamsterdam fields. So option (a) on a block anvil mines exercises
   Prague decoding only. The Glamsterdam decoding is exercised by pool B on real Sepolia blocks.
2. **anvil doesn't write EIP-2935 history for blocks it mines.** It skips the system call that
   stores each parent hash, so the history contract keeps returning the stale ring-buffer entry
   from 8191 blocks earlier. The rehearsal shows it: X's real header goes from accepted (via
   `BLOCKHASH`) to `NotCanonical` once X is more than 256 blocks back. On a real chain every block
   writes its parent's hash: pool B's F−2000 proof, `test_fork_verifiesViaEip2935` and
   `test_fork_settlesOnRealHeader` cover the real contract. So the EIP-2935 path is rehearsed only
   for pre-fork blocks.
3. **anvil gives blocks mined in the same wall-clock second the same timestamp.** No real chain
   does this. The first run tripped on it: the sniper's X+1 buy and the X+2 proof shared a
   timestamp, so the sniper counted as late (`boughtAt >= crossingTime`). That is correct for equal
   timestamps, but unrealistic. The rehearsal now sets `anvil_setBlockTimestampInterval(12)` and
   warps only to slot times.
4. **`eth_call` runs at the latest block's number, not latest + 1.** A simulated proof of the
   latest block reverts `OutOfWindow` instead of `NotEarlier`. The rehearsal mines a block first.
5. **anvil's well-known dev keys are compromised on Sepolia (and on mainnet, per
   frontend/README.md).** All nine carry an EIP-7702 delegation to
   `0xff0bdcd00357eacf612ddc449aa590b90215a013`, a sweeper. On plain-ETH receipt from anyone but
   `0x6eba01d108a82235b0be311f78e5eefd7ccaf761`, it forwards `msg.value` to that address. In one
   run alice was dev key 0: her `claim` succeeded and emitted `Claimed`, but her balance went
   *down* by the gas, because the pot was forwarded. The rehearsal now uses fresh random keys and
   funds them with `anvil_setBalance`. That is the right behaviour for the contract (it pays the
   owner), but it is a real risk for players: see docs/THREAT_MODEL.md, T22.

## Not covered here

- Glamsterdam gas pricing (anvil runs Prague) and a crossing on a *locally mined* Glamsterdam header.
- Seaport trading. `test/MomentPool.seaport.t.sol` runs it against real Seaport and WETH on a mainnet fork.
- The site's UI. Only its data layer (`rawHeader`, the ABI) is exercised. `npm run smoke` and the
  e2e tests cover the rest.
- Mainnet's own EIP-2935 history. The fork tests in `test/` cover it with real mainnet blocks.
