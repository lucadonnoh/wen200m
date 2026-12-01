# Monitoring

`monitor.mjs` watches a deployed `MomentPool` and raises alerts. It is one file with **no
dependencies**: Node 18+ and its built-in `fetch`, nothing to install. It is self-hosted and free:
any public or own RPC, and alerts go to stdout plus an optional webhook (Discord, Slack, ntfy.sh or
plain JSON).

The pool has no admin, so nothing here can *act* on the contract. The monitor tells people when one
of the permissionless calls (`proveCrossing`, `proveCrossingNow`, `voidLate`, `finalize`, `claim`,
`refundSeed`) is needed, and confirms the pot is intact.

## What it watches

| Level | Alert | Fires when | What to do (see docs/LAUNCH.md) |
|---|---|---|---|
| critical | `UNPROVEN CROSSING` | a block with `gasLimit >= threshold` (timestamp in `[startTime, deadline)`) exists, still in the 8191-block history window, and nobody has proven a crossing. Repeats every `REMIND_MINUTES` with the blocks left | Prove it now: the site's Prove button, `proveCrossing(header)` (`frontend/scripts/header-rlp.ts`), or `proveCrossingNow()` landing in a qualifying block |
| critical | `EARLIER BLOCK PROVABLE` | a crossing is proven, but an earlier qualifying block is still in the window (e.g. someone used `proveCrossingNow()` a few blocks late, or picked a convenient later block) | Submit `proveCrossing(header of the earlier block)` before `finalizeAt` |
| critical | `MISSED` | the first qualifying block left the window without any proof | Prove the earliest one left right away, then tell players (README, known limitations) |
| critical | `SOLVENCY` | balance < (all ticket prices + seeds) - (claims + seed refunds), or after finalization balance < what the unclaimed winners (or seeders) are owed | Incident: should be impossible (the invariant tests check exactly this). docs/LAUNCH.md, incident response |
| critical | `finalize() is due but needs N gas` | `finalize()` is callable but its gas estimate fails or is >= `FINALIZE_GAS_WARN` (default 10M; the per-tx cap is 16,777,216) | Void the late pile first: `--list-late`, then `voidLate` in batches |
| critical | `RPC head is Ns old`, `monitor pass failed` | the RPC stalled, or a pass threw | Fix the RPC; the monitor is blind meanwhile |
| warn | `CrossingProven`, `Finalized`, `Claimed` | the event | Announce; check it matches what the monitor saw |
| warn | `LARGE BUY`, large `Seeded` | one transaction buys >= `LARGE_BUY_ETH` worth or >= `LARGE_BATCH` tickets; a seed >= `LARGE_SEED_ETH` | Nothing required: whales are part of the game |
| warn | `Gas limit ... is X% of the threshold` | the chain's gas limit passes 90, 95, 98, 99 and 99.5% of the threshold (once each) | Get the on-call rota ready to prove |
| warn | `finalize() is callable` | it is due (24h after the first proof, or deadline + 30h without one) and fits in gas | Anyone calls `finalize()` |
| warn | `N late slot(s) ... still in the winner search` | >= `LATE_PILE_WARN` slots were bought at/after the proven block and not voided | `voidLate` them if they sit close above the target |
| warn | `Indexed N Bought events but ticketsSold() is M` | the event index disagrees with the contract | Wrong `DEPLOY_BLOCK` or a reorg: delete the state file to rebuild |
| info | `Bought`, `Seeded`, `SeedRefunded`, `Voided`, `finalize() opens at`, unclaimed winners, refundable seeds, forced ETH (balance above the books) | | |

Events and the solvency check are read `CONFIRMATIONS` blocks behind the tip (default 2), from one
consistent block. The crossing check reads every header up to the tip, with no delay: an early
alarm on a block that later reorgs out is better than a late one.

## Run it

```sh
export RPC_URL=https://ethereum-rpc.publicnode.com,https://<your own node>   # fallbacks, tried in order
export POOL=0x...           # the pool
export DEPLOY_BLOCK=...     # the block it was deployed in (events are indexed from here)
node monitoring/monitor.mjs              # loop, one pass every POLL_SECONDS
node monitoring/monitor.mjs --once       # one pass, then exit: 0 = fine, 2 = a critical condition holds, 3 = the pass failed
node monitoring/monitor.mjs --list-late  # late slots still in the winner search, as voidLate batches (see below)
```

The first pass indexes every pool event since `DEPLOY_BLOCK` (chunks of `LOG_CHUNK` blocks) and
reads up to 8191 recent headers. After that each pass is a handful of requests. State (event
totals, the qualifying blocks seen, which alerts were sent) is kept in `state-<pool>.json` next to
the script (git-ignored). Delete it to rebuild from scratch.

### Settings

| Env | Default | |
|---|---|---|
| `RPC_URL` | required | comma-separated; the next one is tried when a request fails |
| `POOL`, `DEPLOY_BLOCK` | required | |
| `WEBHOOK_URL` | none | where warn and critical alerts are POSTed |
| `WEBHOOK_FORMAT` | `json` | `discord` (`{content}`), `slack` (`{text}`), `ntfy` (plain text with Title/Priority headers), `json` (`{level,key,message,pool}`) |
| `WEBHOOK_TOKEN` | none | sent as `Authorization: Bearer …`, for a self-hosted ntfy with auth (`tk_…`) |
| `WEBHOOK_TOKEN_FILE` | none | the same, read from a file (keeps it out of the environment) |
| `NOTIFY_INFO` | off | `1` also sends info-level events to the webhook |
| `POLL_SECONDS` | 12 | |
| `REMIND_MINUTES` | 30 | critical alerts repeat this often while they hold |
| `CONFIRMATIONS` | 2 | |
| `LARGE_BUY_ETH`, `LARGE_BATCH`, `LARGE_SEED_ETH` | 1, 25, 1 | |
| `LATE_PILE_WARN` | 500 | |
| `FINALIZE_GAS_WARN` | 10000000 | |
| `APPROACH_PCTS` | `90,95,98,99,99.5` | |
| `STALE_SECONDS` | 180 | 0 disables the RPC freshness check |
| `LOG_CHUNK`, `HEADER_BATCH` | 5000, 50 | lower them for RPCs with tight limits |
| `STATE_FILE` | `monitoring/state-<pool>.json` | |

### Keep it running

Run **two** instances, on different machines with different RPCs: a monitor on a stalled or lying
RPC sees nothing. For example, a systemd service on a home server and a cron job on a cheap VPS.

```ini
# /etc/systemd/system/wen200m-monitor.service
[Unit]
Description=wen 200M? pool monitor
After=network-online.target

[Service]
Environment=RPC_URL=https://<own node>,https://ethereum-rpc.publicnode.com
Environment=POOL=0x...
Environment=DEPLOY_BLOCK=...
Environment=WEBHOOK_FORMAT=ntfy
Environment=WEBHOOK_URL=https://ntfy.sh/<long-random-topic>
Environment=STATE_FILE=/var/lib/wen200m-monitor/state.json
ExecStart=/usr/bin/node /opt/wen200m/monitoring/monitor.mjs
Restart=always
RestartSec=15
DynamicUser=yes
StateDirectory=wen200m-monitor

[Install]
WantedBy=multi-user.target
```

```cron
# every 5 minutes; the webhook gets the alerts, the exit code catches a broken monitor
*/5 * * * * cd /opt/wen200m && RPC_URL=... POOL=0x... DEPLOY_BLOCK=... WEBHOOK_FORMAT=ntfy WEBHOOK_URL=https://ntfy.sh/<topic> node monitoring/monitor.mjs --once >>/var/log/wen200m.log 2>&1; [ $? -eq 3 ] && curl -s -d "wen200m monitor failing" https://ntfy.sh/<topic>
```

ntfy.sh needs no account (anyone who knows a topic name can read and post to it, so use a long
random one, or self-host ntfy). Discord and Slack incoming webhooks are free too.

### Voiding a late pile

```sh
RPC_URL=... POOL=0x... node monitoring/monitor.mjs --list-late --batch 500
# 1234 late slot(s) bought at/after block N and not voided
# [17712345,17712346,...]
cast send $POOL "voidLate(uint256[])" "[17712345,17712346,...]" --rpc-url $RPC_URL --ledger
```

`voidLate` is optional. It only matters when thousands of late slots sit just above the target with
nothing bought in time closer (docs/THREAT_MODEL.md, T13). Check `cast estimate $POOL "finalize()"`
first. The site sizes batches from a gas estimate on its own.

## RPC notes

- publicnode (`ethereum-rpc.publicnode.com`, `ethereum-sepolia-rpc.publicnode.com`) accepted
  batches of 50 header requests when tested (Nov 2026). drpc's free tier rejects batches: the
  monitor falls back to one request per header, which makes the first pass slow (up to 8191
  requests). Use `HEADER_BATCH=10` there, or your own node.
- `eth_getLogs` range limits vary. Lower `LOG_CHUNK` if the first pass fails with a range error.
- The webhook URL is a secret (anyone holding it can post). Keep it in the service environment,
  not in the repo.

## How it was tested

`script/rehearse-sepolia-fork.sh` runs `monitor.mjs --once` at every step of a full lifecycle on an
anvil fork of Sepolia and asserts its output and exit code: a fresh pool (approach warning), buys
(a large `buyMany` batch, a seed, a "not before" ticket), the crossing block mined but unproven
(`UNPROVEN CROSSING`, exit 2), a `proveCrossingNow()` two blocks late (`EARLIER BLOCK PROVABLE`,
exit 2), the earlier header proven (exit 0), `--list-late` printing the sniper's slot, the balance
set one wei short with `anvil_setBalance` (`SOLVENCY`, exit 2), finalize due, finalized, claimed,
and a pool with no winner (`refundSeed` reminder). See docs/REHEARSAL.md.

## Not covered

- A tampered frontend or a hijacked domain. The monitor reads the chain, not the site. Publish the
  pool address and the site's build hash (docs/LAUNCH.md).
- Seaport orders. They never touch the pot. The site's Market section is the place to look.
- Why not OpenZeppelin Monitor: it is a good fit for event and transaction matching, but the two
  checks that matter most here, an unproven qualifying *header* and *solvency*, are a header scan
  and state reads. They would need custom trigger scripts anyway, and one small script is easier
  to audit and run.
