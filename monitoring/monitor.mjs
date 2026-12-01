#!/usr/bin/env node
// Watches a deployed MomentPool ("wen 200M?") and raises alerts. Zero dependencies: Node 18+ only
// (built-in fetch), so there is nothing to install and no supply chain to trust.
//
//   RPC_URL=https://... POOL=0x... DEPLOY_BLOCK=123 node monitoring/monitor.mjs          # loop
//   RPC_URL=https://... POOL=0x... DEPLOY_BLOCK=123 node monitoring/monitor.mjs --once   # one pass (cron)
//
// See monitoring/README.md for every setting. What it watches:
//   - every pool event: Bought, Seeded, SeedRefunded, CrossingProven, Finalized, Claimed, Voided;
//   - large buys (by value or batch size) and large seeds;
//   - solvency: balance >= everything paid in minus everything paid out, and after finalization
//     balance >= what the remaining winners (or seeders) are owed;
//   - the moment itself: a block with gasLimit >= threshold that nobody has proven yet (with the
//     blocks left in the ~27h EIP-2935 window), or a proven crossing with an earlier provable block;
//   - the gas limit approaching the threshold, finalize() becoming callable (and its gas), piles of
//     late tickets that should be voided first, unclaimed winners, a stale RPC.
// With --once the exit code is 2 while any critical condition holds, so cron or CI can page on it.

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const env = process.env;
const ONCE = process.argv.includes("--once") || env.ONCE === "1";

// ------------------------------------------------------------------ settings

const RPC_URLS = (env.RPC_URL ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const POOL = (env.POOL ?? "").toLowerCase();
const LIST_LATE = process.argv.includes("--list-late");
if (!RPC_URLS.length || !/^0x[0-9a-f]{40}$/.test(POOL) || (env.DEPLOY_BLOCK === undefined && !LIST_LATE)) {
  console.error("Set RPC_URL (comma-separated for fallbacks), POOL and DEPLOY_BLOCK. See monitoring/README.md.");
  process.exit(1);
}
const DEPLOY_BLOCK = BigInt(env.DEPLOY_BLOCK ?? 0);
const STATE_FILE = env.STATE_FILE ?? join(dirname(fileURLToPath(import.meta.url)), `state-${POOL}.json`);
const POLL_SECONDS = Number(env.POLL_SECONDS ?? 12);
const CONFIRMATIONS = BigInt(env.CONFIRMATIONS ?? 2); // logs and solvency are read this far behind the tip
const LOG_CHUNK = BigInt(env.LOG_CHUNK ?? 5000);
const HEADER_BATCH = Number(env.HEADER_BATCH ?? 50);
const LARGE_BUY_WEI = eth(env.LARGE_BUY_ETH ?? "1");
const LARGE_BATCH = Number(env.LARGE_BATCH ?? 25);
const LARGE_SEED_WEI = eth(env.LARGE_SEED_ETH ?? "1");
const LATE_PILE_WARN = Number(env.LATE_PILE_WARN ?? 500);
const FINALIZE_GAS_WARN = BigInt(env.FINALIZE_GAS_WARN ?? 10_000_000); // the per-tx cap is 16,777,216
const REMIND_MINUTES = Number(env.REMIND_MINUTES ?? 30);
const STALE_SECONDS = Number(env.STALE_SECONDS ?? 180); // 0 disables
const APPROACH_PCTS = (env.APPROACH_PCTS ?? "90,95,98,99,99.5").split(",").map(Number);
const WEBHOOK_URL = env.WEBHOOK_URL ?? "";
const WEBHOOK_FORMAT = env.WEBHOOK_FORMAT ?? "json"; // discord | slack | ntfy | json
// Sent as "Authorization: Bearer …" (a self-hosted ntfy with auth). WEBHOOK_TOKEN_FILE keeps it out of the
// environment (and `docker inspect`).
const WEBHOOK_TOKEN = env.WEBHOOK_TOKEN_FILE ? readFileSync(env.WEBHOOK_TOKEN_FILE, "utf8").trim() : (env.WEBHOOK_TOKEN ?? "");
const NOTIFY_INFO = env.NOTIFY_INFO === "1"; // also send info-level events to the webhook

const HISTORY_WINDOW = 8191n; // EIP-2935 serves the last 8191 block hashes (~27.3h at 12s)
const LATER_BASE = 1n << 64n;

// Selectors and topics (cast sig / cast keccak), so no ABI library is needed.
const SEL = {
  threshold: "0x42cde4e8",
  startTime: "0x78e97925",
  deadline: "0x29dcb0cf",
  NO_PROOF_DELAY: "0xa4f6f492",
  crossingTime: "0x33714485",
  crossingBlock: "0x7d653878",
  finalizeAt: "0x95d01104",
  finalized: "0xb3f05b97",
  winnerCount: "0xcaa02e08",
  payout: "0x63bd1d4a",
  ticketsSold: "0x8f15024f",
  salesOpen: "0x729205e7",
  target: "0xd4b83992",
  bestDistance: "0x1db962e6",
  finalize: "0x4bb278f3",
};
const TOPIC = {
  Bought: "0x23d01de2b190a58a338b6ebee6dac510155afb215556cabf7e39824b0b2c5931",
  Seeded: "0x6189b14a5c1490dbeb86a9da875768d98dc98fb398d6b29dd475defaa1ec4ba3",
  SeedRefunded: "0xf1ec916baff4f11a7488b629a3d51e9c7307b906056d5c670662d0e141552d71",
  CrossingProven: "0x232ff98c1db14b48e951928a8aa3779855a2bf26a10a2cf2c633f2c525fede76",
  Finalized: "0x2ad799dfd71037a3c24a84d4643e264823da8fc9b555b9602839aebcc6bd4c4b",
  Claimed: "0x4ec90e965519d92681267467f775ada5bd214aa92c0dc93d90a5e880ce9ed026",
  Voided: "0xa0add9b3f251e0c65ca063f300e2f04bc423f4b29b11f0149bd33d75f0160172",
};
const EVENT_BY_TOPIC = Object.fromEntries(Object.entries(TOPIC).map(([k, v]) => [v, k]));

// ------------------------------------------------------------------ small helpers

function eth(s) {
  const [i, f = ""] = String(s).split(".");
  return BigInt(i) * 10n ** 18n + BigInt((f + "0".repeat(18)).slice(0, 18));
}
function fmtEth(wei) {
  const neg = wei < 0n;
  const w = neg ? -wei : wei;
  const s = `${w / 10n ** 18n}.${(w % 10n ** 18n).toString().padStart(18, "0").slice(0, 6)}`;
  return `${neg ? "-" : ""}${s} ETH`;
}
/** ETH with 6 decimals, plus the exact wei when that rounds away something. */
const fmtExact = (wei) => (wei % 10n ** 12n === 0n ? fmtEth(wei) : `${fmtEth(wei)} (${wei} wei)`);
const hex = (n) => `0x${BigInt(n).toString(16)}`;
const word = (data, i) => BigInt(`0x${data.slice(2 + 64 * i, 2 + 64 * (i + 1)) || "0"}`);
const addr = (topicOrWord) => `0x${topicOrWord.slice(-40)}`;
const iso = (ts) => new Date(Number(ts) * 1000).toISOString().replace(".000Z", "Z");
const hours = (secs) => (Number(secs) / 3600).toFixed(1);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ JSON-RPC with fallbacks

let rpcIndex = 0;
async function post(body) {
  let lastErr;
  for (let attempt = 0; attempt < RPC_URLS.length * 2; attempt++) {
    const url = RPC_URLS[(rpcIndex + attempt) % RPC_URLS.length];
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(20_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      rpcIndex = (rpcIndex + attempt) % RPC_URLS.length;
      return json;
    } catch (e) {
      lastErr = e;
      await sleep(500 * (attempt + 1));
    }
  }
  throw new Error(`all RPCs failed: ${lastErr?.message ?? lastErr}`);
}
let nextId = 1;
async function rpc(method, params) {
  const r = await post({ jsonrpc: "2.0", id: nextId++, method, params });
  if (r.error) {
    const e = new Error(`${method}: ${r.error.message}`);
    e.rpc = r.error;
    throw e;
  }
  return r.result;
}
/** Batched eth_getBlockByNumber headers; falls back to one request each if batching is refused. */
async function headers(from, to) {
  const out = [];
  for (let start = from; start <= to; start += BigInt(HEADER_BATCH)) {
    const end = start + BigInt(HEADER_BATCH) - 1n < to ? start + BigInt(HEADER_BATCH) - 1n : to;
    const calls = [];
    for (let n = start; n <= end; n++) calls.push({ jsonrpc: "2.0", id: nextId++, method: "eth_getBlockByNumber", params: [hex(n), false] });
    let results;
    try {
      const r = await post(calls);
      if (!Array.isArray(r) || r.some((x) => x.error || !x.result)) throw new Error("batch refused");
      results = r.sort((a, b) => a.id - b.id).map((x) => x.result);
    } catch {
      results = [];
      for (const c of calls) results.push(await rpc(c.method, c.params));
    }
    for (const b of results) out.push({ number: BigInt(b.number), timestamp: BigInt(b.timestamp), gasLimit: BigInt(b.gasLimit) });
  }
  return out;
}
const call = (sel, tag, data = "") => rpc("eth_call", [{ to: POOL, data: sel + data }, tag]);
const u = async (sel, tag) => BigInt(await call(sel, tag));

// ------------------------------------------------------------------ state

function loadState() {
  const fresh = {
    version: 1,
    nextLogBlock: DEPLOY_BLOCK.toString(),
    nextHeaderBlock: null,
    totals: { ticketPrices: "0", seeds: "0", seedRefunds: "0", claims: "0", bought: 0, claimsCount: 0, voided: 0 },
    qualifying: [], // [blockNumber, timestamp, gasLimit] with gasLimit >= threshold, timestamp in [start, deadline)
    approachPct: 0,
    alerts: {}, // key -> last sent (ms)
  };
  if (!existsSync(STATE_FILE)) return fresh;
  return { ...fresh, ...JSON.parse(readFileSync(STATE_FILE, "utf8")) };
}
function saveState(s) {
  writeFileSync(`${STATE_FILE}.tmp`, JSON.stringify(s, null, 1));
  renameSync(`${STATE_FILE}.tmp`, STATE_FILE);
}

// ------------------------------------------------------------------ alerts

let criticalActive = false;
async function notify(state, level, key, message, { remind = false } = {}) {
  if (level === "critical") criticalActive = true;
  const now = Date.now();
  const last = state.alerts[key];
  if (last !== undefined && !(remind && now - last >= REMIND_MINUTES * 60_000)) return;
  state.alerts[key] = now;
  const line = `${new Date(now).toISOString()} [${level.toUpperCase()}] ${message}`;
  (level === "info" ? console.log : console.error)(line);
  if (!WEBHOOK_URL || (level === "info" && !NOTIFY_INFO)) return;
  const text = `wen 200M? ${level.toUpperCase()}: ${message}`;
  try {
    let init;
    if (WEBHOOK_FORMAT === "ntfy") {
      init = { body: text, headers: { Title: `wen 200M? ${level}`, Priority: level === "critical" ? "5" : level === "warn" ? "4" : "3" } };
    } else {
      const body = WEBHOOK_FORMAT === "discord" ? { content: text } : WEBHOOK_FORMAT === "slack" ? { text } : { level, key, message, pool: POOL };
      init = { body: JSON.stringify(body), headers: { "content-type": "application/json" } };
    }
    if (WEBHOOK_TOKEN) init.headers.Authorization = `Bearer ${WEBHOOK_TOKEN}`;
    const res = await fetch(WEBHOOK_URL, { method: "POST", ...init, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) console.error(`webhook HTTP ${res.status}`);
  } catch (e) {
    console.error(`webhook failed: ${e.message}`);
  }
}

// ------------------------------------------------------------------ one pass

let statics;
async function readStatics() {
  const [threshold, startTime, deadline, noProofDelay] = await Promise.all(
    [SEL.threshold, SEL.startTime, SEL.deadline, SEL.NO_PROOF_DELAY].map((s) => u(s, "latest")),
  );
  return { threshold, startTime, deadline, noProofDelay };
}

async function pass(state) {
  criticalActive = false;
  statics ??= await readStatics();
  const { threshold, startTime, deadline, noProofDelay } = statics;
  const tipBlock = await rpc("eth_getBlockByNumber", ["latest", false]);
  const tip = BigInt(tipBlock.number);
  const tipTs = BigInt(tipBlock.timestamp);
  const tipGas = BigInt(tipBlock.gasLimit);

  // RPC freshness: an alert system on a stalled node is worse than none.
  const lag = Math.floor(Date.now() / 1000) - Number(tipTs);
  if (STALE_SECONDS > 0 && lag > STALE_SECONDS) {
    await notify(state, "critical", "rpc-stale", `RPC head ${tip} is ${lag}s old: monitoring is blind. Check RPC_URL.`, { remind: true });
  }

  // ---- 1. events, up to tip - CONFIRMATIONS
  const logTip = tip - CONFIRMATIONS;
  const t = state.totals;
  let from = BigInt(state.nextLogBlock);
  while (from <= logTip) {
    const to = from + LOG_CHUNK - 1n < logTip ? from + LOG_CHUNK - 1n : logTip;
    const logs = await rpc("eth_getLogs", [{ address: POOL, fromBlock: hex(from), toBlock: hex(to), topics: [Object.values(TOPIC)] }]);
    const buysByTx = new Map();
    for (const l of logs) {
      const ev = EVENT_BY_TOPIC[l.topics[0]];
      const at = `block ${BigInt(l.blockNumber)}, tx ${l.transactionHash}`;
      if (ev === "Bought") {
        const id = BigInt(l.topics[1]);
        const price = word(l.data, 1);
        t.ticketPrices = (BigInt(t.ticketPrices) + price).toString();
        t.bought++;
        const b = buysByTx.get(l.transactionHash) ?? { buyer: addr(l.topics[2]), n: 0, value: 0n, ids: [], at };
        b.n++;
        b.value += price;
        b.ids.push(id >= LATER_BASE ? `not-before #${id - LATER_BASE}` : `slot ${id} (${iso(word(l.data, 0))})`);
        buysByTx.set(l.transactionHash, b);
      } else if (ev === "Seeded") {
        const amount = word(l.data, 0);
        t.seeds = (BigInt(t.seeds) + amount).toString();
        const level = amount >= LARGE_SEED_WEI ? "warn" : "info";
        await notify(state, level, `seed-${l.transactionHash}-${l.logIndex}`, `Seeded ${fmtEth(amount)} by ${addr(l.topics[1])} (${at})`);
      } else if (ev === "SeedRefunded") {
        const amount = word(l.data, 1);
        t.seedRefunds = (BigInt(t.seedRefunds) + amount).toString();
        await notify(state, "info", `refund-${l.transactionHash}-${l.logIndex}`, `SeedRefunded ${fmtEth(amount)} to ${addr(l.data.slice(0, 66))} for seeder ${addr(l.topics[1])} (${at})`);
      } else if (ev === "CrossingProven") {
        const n = BigInt(l.topics[1]);
        await notify(
          state,
          "warn",
          `proven-${l.transactionHash}-${l.logIndex}`,
          `CrossingProven: block ${n} at ${iso(word(l.data, 0))}, gasLimit ${word(l.data, 1)}, by ${addr(l.data.slice(0, 2 + 64 * 3))} (${at}). Sales are closed; an earlier qualifying block can still replace it until finalize().`,
        );
      } else if (ev === "Finalized") {
        await notify(
          state,
          "warn",
          `finalized-${l.transactionHash}`,
          `Finalized: target ${iso(word(l.data, 0))}, reached before deadline: ${word(l.data, 1) === 1n}, ${word(l.data, 3) === 0n ? "no ticket can win" : `distance ${word(l.data, 2)}s, winners ${word(l.data, 3)}`} (${at})`,
        );
      } else if (ev === "Claimed") {
        const amount = word(l.data, 0);
        t.claims = (BigInt(t.claims) + amount).toString();
        t.claimsCount++;
        await notify(state, "warn", `claim-${l.transactionHash}-${l.logIndex}`, `Claimed ${fmtEth(amount)} for ticket ${BigInt(l.topics[1])} by ${addr(l.topics[2])} (${at})`);
      } else if (ev === "Voided") {
        t.voided++;
        await notify(state, "info", `void-${l.transactionHash}-${l.logIndex}`, `Voided late slot ${BigInt(l.topics[1])} (${at})`);
      }
    }
    for (const [tx, b] of buysByTx) {
      const large = b.value >= LARGE_BUY_WEI || b.n >= LARGE_BATCH;
      const what = b.n <= 3 ? b.ids.join(", ") : `${b.ids.slice(0, 3).join(", ")} and ${b.n - 3} more`;
      await notify(state, large ? "warn" : "info", `buy-${tx}`, `${large ? "LARGE BUY: " : ""}Bought ${b.n} ticket(s) for ${fmtEth(b.value)} by ${b.buyer}: ${what} (${b.at})`);
    }
    state.nextLogBlock = (to + 1n).toString();
    saveState(state);
    from = to + 1n;
  }

  // ---- 2. pool state and solvency, at the block the logs were read to
  const tag = hex(logTip >= DEPLOY_BLOCK ? logTip : tip);
  const [crossingTime, crossingBlock, finalizeAt, finalizedW, winnerCount, payout, ticketsSold] = await Promise.all(
    [SEL.crossingTime, SEL.crossingBlock, SEL.finalizeAt, SEL.finalized, SEL.winnerCount, SEL.payout, SEL.ticketsSold].map((s) => u(s, tag)),
  );
  const finalized = finalizedW === 1n;
  const balance = BigInt(await rpc("eth_getBalance", [POOL, tag]));
  const paidIn = BigInt(t.ticketPrices) + BigInt(t.seeds);
  const paidOut = BigInt(t.claims) + BigInt(t.seedRefunds);
  const expected = paidIn - paidOut;
  if (balance < expected) {
    await notify(state, "critical", "solvency", `SOLVENCY: balance ${fmtExact(balance)} < paid in - paid out ${fmtExact(expected)} (short ${fmtExact(expected - balance)}). This should be impossible: investigate now.`, { remind: true });
  } else if (balance > expected) {
    await notify(state, "info", `surplus-${balance - expected}`, `Balance exceeds paid in - paid out by ${fmtEth(balance - expected)} (forced ETH, e.g. SELFDESTRUCT). Harmless; it goes to the winners if before the first claim.`);
  }
  if (BigInt(t.bought) !== ticketsSold && logTip >= DEPLOY_BLOCK) {
    await notify(state, "warn", `count-${t.bought}-${ticketsSold}`, `Indexed ${t.bought} Bought events but ticketsSold() is ${ticketsSold}: the index is off (wrong DEPLOY_BLOCK, or a reorg). Delete ${STATE_FILE} to rebuild.`);
  }
  if (finalized) {
    if (winnerCount > 0n) {
      const unclaimed = winnerCount - BigInt(t.claimsCount);
      const owed = payout === 0n ? 0n : payout * unclaimed; // before the first claim the whole balance is the pot
      if (balance < owed) {
        await notify(state, "critical", "owed", `SOLVENCY: ${unclaimed} unclaimed winner(s) are owed ${fmtEth(owed)} but the balance is ${fmtEth(balance)}.`, { remind: true });
      }
      if (unclaimed > 0n) {
        await notify(state, "info", `unclaimed-${unclaimed}`, `${unclaimed} of ${winnerCount} winning ticket(s) not claimed yet (pot ${fmtEth(balance)}). Remind winners: claim(tokenId) from the owner's wallet.`);
      }
    } else {
      const seedsOwed = BigInt(t.seeds) - BigInt(t.seedRefunds);
      if (balance < seedsOwed) {
        await notify(state, "critical", "seeds-owed", `SOLVENCY: seeders are owed ${fmtEth(seedsOwed)} but the balance is ${fmtEth(balance)}.`, { remind: true });
      }
      if (seedsOwed > 0n) await notify(state, "info", `refundable-${seedsOwed}`, `No ticket can win: seeders can call refundSeed(to) for ${fmtEth(seedsOwed)} in total.`);
    }
  }

  // ---- 3. the moment: scan headers for gasLimit >= threshold
  const floor = tip > HISTORY_WINDOW ? tip - HISTORY_WINDOW + 1n : 0n; // oldest block still provable via EIP-2935
  let hFrom = state.nextHeaderBlock === null ? (floor > DEPLOY_BLOCK ? floor : DEPLOY_BLOCK) : BigInt(state.nextHeaderBlock);
  if (hFrom < floor) hFrom = floor; // anything older can't be proven any more
  if (hFrom <= tip && !finalized) {
    const hs = await headers(hFrom, tip);
    for (const h of hs) {
      if (h.gasLimit >= threshold && h.timestamp >= startTime && h.timestamp < deadline) {
        state.qualifying.push([h.number.toString(), h.timestamp.toString(), h.gasLimit.toString()]);
      }
    }
    state.nextHeaderBlock = (tip + 1n).toString();
  }
  // Drop qualifying blocks that fell out of the window, and say so if none was ever proven.
  const inWindow = state.qualifying.filter(([n]) => BigInt(n) >= floor);
  const dropped = state.qualifying.filter(([n]) => BigInt(n) < floor);
  if (dropped.length && crossingTime === 0n && !finalized) {
    await notify(state, "critical", `missed-${dropped[0][0]}`, `MISSED: qualifying block ${dropped[0][0]} left the 8191-block history window without a proof. The earliest provable block is now ${inWindow[0]?.[0] ?? "none"}.`);
  }
  state.qualifying = inWindow.slice(0, 20_000);
  const earliest = inWindow[0];
  if (earliest && !finalized) {
    const [n, ts, gl] = earliest.map(BigInt);
    const left = n - floor; // blocks until it leaves the window
    const help = `Prove it now: the site's Prove button, or proveCrossing(header) (frontend/src/chain.ts rawHeader), or proveCrossingNow() in any block whose own gas limit qualifies.`;
    if (crossingTime === 0n) {
      const firstProofCloses = deadline + noProofDelay;
      await notify(
        state,
        "critical",
        `unproven-${n}`,
        `UNPROVEN CROSSING: block ${n} (${iso(ts)}) has gasLimit ${gl} >= ${threshold} and nobody has proven it. ${left} blocks (~${hours(left * 12n)}h) left before it leaves the history window${tipTs >= firstProofCloses ? " (and first proofs are closed: deadline + NO_PROOF_DELAY passed)" : ""}. ${help}`,
        { remind: true },
      );
    } else if (n < crossingBlock) {
      await notify(
        state,
        "critical",
        `earlier-${n}-${crossingBlock}`,
        `EARLIER BLOCK PROVABLE: block ${n} (${iso(ts)}) qualifies and is earlier than the proven block ${crossingBlock}. Submit proveCrossing(header of ${n}) before finalize() (callable from ${iso(finalizeAt)}), within ${left} blocks.`,
        { remind: true },
      );
    }
  }
  // Approaching the threshold (sales are still open: people should get ready to prove).
  if (crossingTime === 0n && !finalized && tipGas < threshold) {
    const pct = Number((tipGas * 100_000n) / threshold) / 1000;
    const hit = APPROACH_PCTS.filter((p) => pct >= p && p < 100).pop();
    if (hit !== undefined && hit > state.approachPct) {
      state.approachPct = hit;
      await notify(state, "warn", `approach-${hit}`, `Gas limit ${tipGas} is ${pct.toFixed(2)}% of the ${threshold} threshold (block ${tip}). Get ready to prove the first qualifying block.`);
    }
  }

  // ---- 4. finalization: due, gas, late piles
  if (!finalized) {
    const due = crossingTime !== 0n ? finalizeAt : deadline + noProofDelay;
    if (crossingTime !== 0n) {
      // Late slots: bought at or after the proven block. finalize() steps past them (gas), voidLate clears them.
      const late = await lateSlots(crossingBlock, tip);
      if (late.length >= LATE_PILE_WARN) {
        await notify(state, "warn", `late-${late.length}`, `${late.length} late slot(s) bought at/after block ${crossingBlock} are still in the winner search. Call voidLate(ids) in batches before finalize() if they sit close above the target.`, { remind: true });
      }
    }
    if (tipTs >= due) {
      let gas = null;
      try {
        gas = BigInt(await rpc("eth_estimateGas", [{ to: POOL, data: SEL.finalize }]));
      } catch (e) {
        gas = e;
      }
      if (typeof gas === "bigint" && gas < FINALIZE_GAS_WARN) {
        await notify(state, "warn", `finalize-due-${due}`, `finalize() is callable (since ${iso(due)}; estimated ${gas} gas). Anyone can call it.`, { remind: true });
      } else {
        await notify(state, "critical", `finalize-heavy-${due}`, `finalize() is due but ${typeof gas === "bigint" ? `needs ${gas} gas` : `estimate failed: ${gas.message}`}. Void late slots first (voidLate) so it fits the 16.78M per-tx cap.`, { remind: true });
      }
    } else if (crossingTime !== 0n) {
      await notify(state, "info", `finalize-at-${finalizeAt}`, `finalize() opens at ${iso(finalizeAt)} (${hours(finalizeAt - tipTs)}h from block time ${iso(tipTs)}).`);
    }
  }
  saveState(state);
  return { tip, crossingTime, crossingBlock, finalized, balance, expected };
}

/** Slot ids bought at or after `fromBlock` and not voided since. */
async function lateSlots(fromBlock, tip) {
  const bought = new Set();
  const voided = new Set();
  for (let from = fromBlock; from <= tip; from += LOG_CHUNK) {
    const to = from + LOG_CHUNK - 1n < tip ? from + LOG_CHUNK - 1n : tip;
    const logs = await rpc("eth_getLogs", [{ address: POOL, fromBlock: hex(from), toBlock: hex(to), topics: [[TOPIC.Bought, TOPIC.Voided]] }]);
    for (const l of logs) {
      const id = BigInt(l.topics[1]);
      if (id >= LATER_BASE) continue;
      (l.topics[0] === TOPIC.Bought ? bought : voided).add(id);
    }
  }
  return [...bought].filter((id) => !voided.has(id));
}

/** --list-late [--batch N]: prints the late slots still in the winner search, one cast-ready
 *  array per line, for `cast send <pool> "voidLate(uint256[])" "<line>"`. */
async function listLate() {
  const crossingBlock = await u(SEL.crossingBlock, "latest");
  if (crossingBlock === 0n) throw new Error("no crossing proven yet: nothing is late");
  if ((await u(SEL.finalized, "latest")) === 1n) throw new Error("already finalized: voidLate is closed");
  const i = process.argv.indexOf("--batch");
  const batch = i > 0 ? Number(process.argv[i + 1]) : 500;
  const tip = BigInt(await rpc("eth_blockNumber", []));
  const late = (await lateSlots(crossingBlock, tip)).sort((a, b) => (a < b ? -1 : 1));
  console.error(`${late.length} late slot(s) bought at/after block ${crossingBlock} and not voided`);
  for (let k = 0; k < late.length; k += batch) console.log(`[${late.slice(k, k + batch).join(",")}]`);
}

// ------------------------------------------------------------------ main

async function main() {
  const chainId = BigInt(await rpc("eth_chainId", []));
  const code = await rpc("eth_getCode", [POOL, "latest"]);
  if (code === "0x") throw new Error(`no contract at ${POOL} on chain ${chainId}`);
  if (LIST_LATE) return listLate();
  const state = loadState();
  console.log(`monitoring ${POOL} on chain ${chainId} from block ${state.nextLogBlock} (state: ${STATE_FILE})`);
  for (;;) {
    try {
      const r = await pass(state);
      if (ONCE) {
        console.log(
          `pass done at block ${r.tip}: crossing ${r.crossingTime === 0n ? "none" : `block ${r.crossingBlock}`}, finalized ${r.finalized}, balance ${fmtEth(r.balance)} (paid in - out ${fmtEth(r.expected)})${criticalActive ? ", CRITICAL condition active" : ""}`,
        );
        process.exit(criticalActive ? 2 : 0);
      }
    } catch (e) {
      await notify(state, "critical", "monitor-error", `monitor pass failed: ${e.message}`, { remind: true });
      if (ONCE) process.exit(3);
    }
    await sleep(POLL_SECONDS * 1000);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
