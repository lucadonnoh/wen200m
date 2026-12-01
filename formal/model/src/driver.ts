// Differential driver: random games against MomentPool on a local anvil, compared with the
// README-derived model (model.ts) after every step.
//
//   tsx src/driver.ts --games 1000 --seed 1 [--rpc http://127.0.0.1:8551] [--steps 90] [--out results]
//   tsx src/driver.ts --replay results/game-123.json      # replay one recorded game
//
// Each game deploys a fresh pool with a random (valid) config, then runs random actions from
// several actors. A game stops at its first state discrepancy (model and chain have diverged);
// "wrong error" discrepancies (both revert, different reason) are recorded and the game goes on.

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type Abi,
  type Hex,
  decodeErrorResult,
  decodeFunctionResult,
  encodeAbiParameters,
  encodeDeployData,
  encodeFunctionData,
  keccak256,
  toRlp,
} from "viem";
import { type Addr, type Config, type Ctx, type Err, type Header, Model, type Outcome, readmeConfigErrors } from "./model.ts";
import { Rng, Rpc } from "./rpc.ts";
import { buildRepros } from "./repros.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const BUILD = process.env.DIFF_BUILD ?? join(HERE, "..", ".build", "out"); // DIFF_BUILD: e.g. a mutant's artifacts
const art = JSON.parse(readFileSync(join(BUILD, "MomentPool.sol", "MomentPool.json"), "utf8"));
const ABI = art.abi as Abi;
const BYTECODE = art.bytecode.object as Hex;
const MOCK_CODE = JSON.parse(readFileSync(join(BUILD, "HeaderUtils.sol", "MockHistory.json"), "utf8")).deployedBytecode.object as Hex;
const HISTORY = "0x0000f90827f1c53a10cb7a02335b175320002935";
const ZERO = "0x0000000000000000000000000000000000000000";
const DAY = 86_400n;
const HOUR = 3_600n;
const TX_GAS = 12_000_000n;
const LATER_BASE = 1n << 64n;

// ------------------------------------------------------------------ args

const argv = process.argv.slice(2);
const arg = (k: string, d?: string) => {
  const i = argv.indexOf(`--${k}`);
  return i >= 0 ? argv[i + 1] : d;
};
const RPC_URL = arg("rpc", "http://127.0.0.1:8551")!;
const GAMES = Number(arg("games", "100"));
const SEED0 = Number(arg("seed", "1"));
const DENSE = argv.includes("--dense"); // more buyers, longer sales, proofs delayed so late tickets pile up
const MAX_STEPS = Number(arg("steps", DENSE ? "170" : "110"));
const OUT = arg("out", join(HERE, "..", "results"))!;
const REPLAY = arg("replay");
const REPRO = arg("repro");
const CTOR = arg("ctor");
const MINUTES = Number(arg("minutes", "0")); // stop starting new games after this wall time
const QUIET = argv.includes("--quiet");
const MODEL_V0 = arg("model", "v1") === "v0";
const README_POINTS = arg("readme"); // e.g. --readme D4,D7: evaluate those points the README-only way
const TRACE = argv.includes("--trace");
const rpc = new Rpc(RPC_URL);

// ------------------------------------------------------------------ error mapping
// Contract revert -> the model rule(s) it stands for. Names differ; the meaning is what's compared.
const ERRMAP: Record<string, Err[]> = {
  SalesClosed: ["SalesClosed"],
  EmptyBatch: ["EmptyBatch"],
  GuessTooSoon: ["SlotOutOfRange"],
  GuessAfterDeadline: ["SlotOutOfRange"],
  SlotTaken: ["SlotTaken"],
  Underpaid: ["Underpaid"],
  AlreadyFinalized: ["AlreadyFinalized"],
  BelowThreshold: ["NotQualifying"],
  BeforeStart: ["BeforeStart"],
  AfterDeadline: ["HeaderAfterDeadline"],
  ProofWindowClosed: ["FirstProofTooLate"],
  NotEarlier: ["NotEarlier"],
  NotFinalizable: ["TooEarlyToFinalize"],
  NotFinalized: ["NotFinalized"],
  NoSuchTicket: ["NoSuchToken"],
  NotWinner: ["NotWinner", "NoSuchToken"],
  NotOwner: ["NotTicketOwner"],
  AlreadyClaimed: ["AlreadyClaimed"],
  NothingToRefund: ["HasWinners", "NoSeed"],
  NoEther: ["EthRefused"],
  NotTransferable: ["TransferFrozen", "TransferBlocked"],
  NoCrossing: ["NoCrossing"],
  NotLate: ["NotLate"],
  NoRecipient: ["ZeroAddress"],
  NotCanonical: ["BadHeader"],
  OutOfWindow: ["BadHeader"],
  BadRlp: ["BadHeader"],
  TokenDoesNotExist: ["NoSuchToken"],
  TransferFromIncorrectOwner: ["WrongFrom"],
  TransferToZeroAddress: ["ToZero"],
  NotOwnerNorApproved: ["NotAuthorized"],
  "<empty>": ["EthRefused"], // non-payable function or no receive()
  Panic: ["Overflow"],
};

// ------------------------------------------------------------------ actions

type Pay = "over" | "exact" | "exactMinus1" | "under" | "fresh" | "zero";
type Action =
  | { k: "buy"; from: number; slot: string; pay: Pay; frac: number }
  | { k: "buyMany"; from: number; slots: string[]; pay: Pay; frac: number }
  | { k: "buyLater"; from: number; pay: Pay; frac: number }
  | { k: "seed"; from: number; value: string }
  | { k: "prove"; from: number; block: string; tamper: "none" | "field" | "future" }
  | { k: "proveNow"; from: number; raise: boolean }
  | { k: "void"; from: number; ids: string[] }
  | { k: "finalize"; from: number }
  | { k: "claim"; from: number; id: string; value: string }
  | { k: "refund"; from: number; to: number }
  | { k: "transfer"; from: number; owner: number; to: number; id: string; safe: boolean; value: string }
  | { k: "approve"; from: number; spender: number; id: string; value: string }
  | { k: "setOp"; from: number; op: number; on: boolean }
  | { k: "force"; from: number; value: string; how: "selfdestruct" | "setBalance" }
  | { k: "plain"; from: number; value: string }
  | { k: "mine"; n: number; interval: number }
  | { k: "gas"; limit: string };
type Step = { t: string; a: Action }; // t: timestamp of the block the action runs in (or "" for no block)

// ------------------------------------------------------------------ game state

type Mode = "mainnet" | "free";
interface Game {
  seed: number;
  base: bigint; // latest timestamp when the game started (replays shift times by the difference)
  deployTime: bigint;
  rng: Rng;
  mode: Mode;
  cfg: Config;
  ctor: any;
  model: Model;
  pool: Addr;
  actors: Addr[]; // 0 = deployer, 1..5 players, 6 operator, 7 stranger, index 8 = zero address
  lastTime: bigint;
  lastBlock: bigint;
  gasLimit: bigint; // current anvil block gas limit setting
  blocks: Map<bigint, { time: bigint; gasLimit: bigint }>;
  focus: bigint; // time around which guesses cluster
  plannedCross: bigint; // time at which the gas limit is raised (if ever)
  mintTime: Map<bigint, bigint>;
  mined: bigint[]; // blocks mined by "mine" actions (repros refer to FIRST_MINED / LAST_MINED)
  tried: Set<bigint>;
  steps: Step[];
  discrepancies: Disc[];
  stats: Record<string, number>;
}
interface Disc {
  seed: number;
  step: number;
  kind: string;
  detail: string;
  action?: Action;
  t?: string;
}

const NA = 8; // actor index for the zero address
const addrOf = (g: Game, i: number): Addr => (i === NA ? ZERO : g.actors[i]);

// ------------------------------------------------------------------ helpers

const hex = (n: bigint): Hex => `0x${n.toString(16)}` as Hex;
const big = (s: string) => BigInt(s);
const max = (a: bigint, b: bigint) => (a > b ? a : b);
const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;
const priceTol = (p: bigint) => p / 1_000_000_000n + 2n;

function call(to: Addr, fn: string, args: unknown[] = []): [string, unknown[]] {
  return ["eth_call", [{ to, data: encodeFunctionData({ abi: ABI, functionName: fn as any, args: args as any }) }, "latest"]];
}
function dec(fn: string, data: Hex): any {
  return decodeFunctionResult({ abi: ABI, functionName: fn as any, data });
}

function decodeRevert(data: Hex | undefined): { name: string; args?: readonly unknown[] } {
  if (!data || data === "0x") return { name: "<empty>" };
  if (data.startsWith("0x4e487b71")) return { name: "Panic" };
  try {
    const e = decodeErrorResult({ abi: ABI, data });
    return { name: e.errorName, args: e.args };
  } catch {
    return { name: `<unknown ${data.slice(0, 10)}>` };
  }
}

// ------------------------------------------------------------------ config

function randomConfig(rng: Rng, mode: Mode, now: bigint): { cfg: Config; ctor: any; deployAt: bigint } {
  const ss = mode === "mainnet" ? 12n : rng.pick([12n, 12n, 5n, 7n, 2n]);
  // Start: at deploy, before it (price already risen), or after it (nothing sells yet).
  const deployAt = now + 1n;
  const startKind = rng.weighted({ now: 6, past: 2, future: 2 });
  let start = startKind === "now" ? deployAt : startKind === "past" ? deployAt - rng.big(1n, DAY) : deployAt + rng.big(1n, 3n * HOUR);
  const minHorizon = rng.chance(0.3) ? DAY : rng.big(DAY, 7n * DAY);
  // sales window (start .. deadline - minHorizon): usually longer than the horizon, sometimes tiny
  const window = rng.chance(0.15) ? rng.big(2n * HOUR, DAY) : (minHorizon * BigInt(rng.int(5, 30))) / 10n + rng.big(0n, 5n * DAY);
  let deadline = start + minHorizon + window;
  // Slot numbers: sometimes straddle a 256-slot word or a 65,536-slot group boundary.
  const boundaryKind = rng.weighted({ plain: 4, word: 3, group: 3 });
  const anchorSlot =
    boundaryKind === "group" ? BigInt(rng.int(2, 150)) * 65_536n : boundaryKind === "word" ? BigInt(rng.int(20, 50_000)) * 256n : rng.big(1_000_000n, 13_000_000n);
  // put the anchor slot near the middle of the season
  const mid = start + (deadline - start) / 2n + rng.big(0n, 3n * DAY) - (3n * DAY) / 2n;
  let genesis = mid - anchorSlot * ss;
  if (genesis > start) genesis = start - rng.big(0n, 1000n);
  if (genesis < 0n) genesis = 0n;
  if ((deadline - genesis) % ss === 0n) deadline += 1n; // off the slot grid
  if (mode === "mainnet") {
    // mainnet: block timestamps lie on the slot grid; let the start do so too, sometimes not
    if (rng.chance(0.7)) start = genesis + ceilDiv(start - genesis, ss) * ss;
  }
  const doublingPeriod = rng.chance(0.5) ? rng.big(HOUR, DAY) : rng.big(DAY, 7n * DAY);
  const basePrice = rng.big(10n ** 12n, 10n ** 15n);
  // cap: anywhere in the season, but keep prices affordable (< ~2 ETH) and expWad in range
  let capTime = start + rng.big(0n, deadline - start);
  const maxDoublings = BigInt(Math.floor(Math.log2(2e18 / Number(basePrice))));
  if (capTime - start > maxDoublings * doublingPeriod) capTime = start + maxDoublings * doublingPeriod;
  const threshold = 30_000_001n + (rng.chance(0.3) ? rng.big(0n, 2_000_000n) : 0n);
  const cfg: Config = {
    start,
    basePrice,
    doublingPeriod,
    priceFlatAt: capTime,
    genesis,
    slotSeconds: ss,
    minHorizon,
    deadline,
    threshold,
    finalizeDelay: 24n * HOUR,
    noProofDelay: 30n * HOUR,
    laterBase: LATER_BASE,
    historyWindow: 8191n,
  };
  const ctor = {
    name: "Diff",
    symbol: "DIFF",
    threshold,
    startTime: start,
    deadline,
    minHorizon,
    doublingPeriod,
    basePrice,
    capTime,
    genesisTime: genesis,
    slotSeconds: ss,
  };
  return { cfg, ctor, deployAt };
}

// ------------------------------------------------------------------ chain plumbing

async function balances(g: Game): Promise<bigint[]> {
  const addrs = [g.pool, ...g.actors];
  const rs = await rpc.batch(addrs.map((a) => ["eth_getBalance", [a, "latest"]]));
  return rs.map((r) => BigInt(r.result));
}

interface TxResult {
  ok: boolean;
  err?: { name: string; args?: readonly unknown[] };
  block: bigint;
  time: bigint;
  gasLimit: bigint;
  gasCost: bigint;
  value: bigint;
  receipt: any;
}

async function sendTx(g: Game, t: bigint, from: Addr, to: Addr | null, data: Hex, value: bigint, pre: RpcPre = []): Promise<TxResult> {
  if (t > g.lastTime + 400n * DAY) throw new Error(`harness: absurd timestamp ${t}`); // anvil panics on these
  await rpc.batch([["evm_setNextBlockTimestamp", [hex(t)]], ...pre]);
  const tx: any = { from, data, value: hex(value), gas: hex(TX_GAS), gasPrice: "0x0" };
  if (to) tx.to = to;
  const hash = await rpc.call("eth_sendTransaction", tx);
  let receipt: any = null;
  for (let i = 0; i < 2000 && !receipt; i++) {
    const [rr] = await rpc.batch([["eth_getTransactionReceipt", [hash]]]);
    receipt = rr.result;
    if (!receipt) await new Promise((r) => setTimeout(r, i < 20 ? 1 : 5));
  }
  if (!receipt) throw new Error(`harness: no receipt for ${hash}`);
  const [br] = await rpc.batch([["eth_getBlockByNumber", [receipt.blockNumber, false]]]);
  const blk = br.result;
  const res: TxResult = {
    ok: receipt.status === "0x1",
    block: BigInt(blk.number),
    time: BigInt(blk.timestamp),
    gasLimit: BigInt(blk.gasLimit),
    gasCost: BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice ?? "0x0"),
    value,
    receipt,
  };
  if (!res.ok) {
    const tr = await rpc.call("debug_traceTransaction", hash, { tracer: "callTracer" });
    res.err = decodeRevert(tr.output as Hex | undefined);
  }
  g.lastTime = res.time;
  g.lastBlock = res.block;
  g.blocks.set(res.block, { time: res.time, gasLimit: res.gasLimit });
  return res;
}
type RpcPre = [string, unknown[]][];

async function blockJson(n: bigint): Promise<Record<string, any>> {
  return rpc.call("eth_getBlockByNumber", hex(n), false);
}

const HEADER_FIELDS: [string, "data" | "qty"][] = [
  ["parentHash", "data"], ["sha3Uncles", "data"], ["miner", "data"], ["stateRoot", "data"],
  ["transactionsRoot", "data"], ["receiptsRoot", "data"], ["logsBloom", "data"], ["difficulty", "qty"],
  ["number", "qty"], ["gasLimit", "qty"], ["gasUsed", "qty"], ["timestamp", "qty"], ["extraData", "data"],
  ["mixHash", "data"], ["nonce", "data"], ["baseFeePerGas", "qty"], ["withdrawalsRoot", "data"],
  ["blobGasUsed", "qty"], ["excessBlobGas", "qty"], ["parentBeaconBlockRoot", "data"], ["requestsHash", "data"],
];
const qty = (v: string | bigint): Hex => {
  const n = BigInt(v);
  if (n === 0n) return "0x";
  const h = n.toString(16);
  return `0x${h.length % 2 ? "0" : ""}${h}` as Hex;
};
function headerRlp(b: Record<string, any>, over: Partial<Record<string, bigint>> = {}): Hex {
  const items: Hex[] = [];
  for (const [key, kind] of HEADER_FIELDS) {
    const v = over[key] !== undefined ? over[key]! : b[key];
    if (v === undefined || v === null) break;
    items.push(kind === "qty" ? qty(v) : (v as Hex));
  }
  return toRlp(items);
}

// ------------------------------------------------------------------ choosing things

function alignUp(g: Game, t: bigint): bigint {
  const { genesis: G, slotSeconds: ss } = g.cfg;
  if (t <= G) return G;
  return G + ceilDiv(t - G, ss) * ss;
}

function keyTimes(g: Game): bigint[] {
  const c = g.cfg;
  const m = g.model;
  const ks = [
    c.start, c.start - 1n, c.start + 1n,
    c.deadline - c.minHorizon - 1n, c.deadline - c.minHorizon, c.deadline - c.minHorizon + 1n,
    c.deadline - 1n, c.deadline, c.deadline + 1n,
    c.priceFlatAt - 1n, c.priceFlatAt, c.priceFlatAt + 1n,
    c.deadline + c.noProofDelay - 1n, c.deadline + c.noProofDelay, c.deadline + c.noProofDelay + 1n,
    g.focus,
  ];
  if (g.plannedCross < c.deadline + 10n * DAY) ks.push(g.plannedCross);
  if (m.firstProofTime !== null) {
    const f = m.firstProofTime + c.finalizeDelay;
    ks.push(f - 1n, f, f + 1n, f, f);
  }
  return ks;
}

/** Times at which a crossing would make a tie or an exact hit among the bought slots. */
function tieTimes(g: Game): bigint[] {
  const m = g.model;
  const slots = [...m.owner.keys()].filter((id) => id < LATER_BASE && !m.isLate(id)).map((s) => m.slotTime(s)).sort((a, b) => (a < b ? -1 : 1));
  const out: bigint[] = [];
  for (let i = 0; i < slots.length; i++) {
    out.push(slots[i], slots[i] - 1n, slots[i] + 1n);
    if (i + 1 < slots.length && (slots[i] + slots[i + 1]) % 2n === 0n) out.push((slots[i] + slots[i + 1]) / 2n);
    if ((slots[i] + g.cfg.deadline) % 2n === 0n) out.push((slots[i] + g.cfg.deadline) / 2n);
  }
  return out;
}

function nextTime(g: Game, intent: "normal" | "cross" = "normal"): bigint {
  const r = g.rng;
  const now = g.lastTime;
  const ss = g.cfg.slotSeconds;
  let t: bigint;
  const futureKeys = (intent === "cross" ? tieTimes(g) : keyTimes(g)).filter((k) => k >= now);
  const selling = g.model.crossing === null && now < g.cfg.deadline - g.cfg.minHorizon;
  if (selling && intent === "normal") {
    // while sales are open, walk through the sales window in ~40 steps, slowing down around the
    // planned crossing so snipers get blocks between the crossing and its proof
    const span = g.cfg.deadline - g.cfg.minHorizon - g.cfg.start;
    const nearCross = g.plannedCross > now - HOUR && g.plannedCross - now < span / 20n + HOUR;
    const salesKeys = futureKeys.filter((k) => k <= g.cfg.deadline - g.cfg.minHorizon + 1n);
    const kind = r.weighted({ tiny: nearCross ? 60 : 25, step: 55, key: salesKeys.length ? (DENSE ? 1.5 : 8) : 0, endSales: DENSE ? 0.2 : 1, toCross: g.plannedCross > now && g.plannedCross < g.cfg.deadline && g.gasLimit < g.cfg.threshold ? 6 : 0 });
    if (kind === "tiny") t = now + ss * BigInt(r.int(1, 3));
    else if (kind === "step") t = now + r.big(1n, max(2n, span / (DENSE ? 90n : 40n)));
    else if (kind === "toCross") t = g.plannedCross;
    else if (kind === "endSales") t = now + r.big(1n, 3n * DAY);
    else t = r.pick(salesKeys);
  } else {
    const kind = futureKeys.length && (intent === "cross" ? r.chance(0.6) : r.chance(0.25)) ? "key" : r.weighted({ tiny: 50, medium: 25, large: 12 });
    if (kind === "key") t = r.pick(futureKeys);
    else if (kind === "tiny") t = now + ss * BigInt(r.int(1, 3));
    else if (kind === "medium") t = now + r.big(60n, 6n * HOUR);
    else t = now + r.big(6n * HOUR, 3n * DAY);
  }
  if (g.mode === "mainnet") {
    t = alignUp(g, t);
    if (t <= now) t = alignUp(g, now + 1n);
  } else {
    if (t < now) t = now;
    if (t === now && !r.chance(0.25)) t = now + 1n; // equal timestamps: rare, and only in free mode
  }
  return t;
}

function firstValidSlot(g: Game, t: bigint): bigint {
  const { genesis: G, slotSeconds: ss, minHorizon } = g.cfg;
  return ceilDiv(t + minHorizon - G, ss);
}
function lastValidSlot(g: Game): bigint {
  const { genesis: G, slotSeconds: ss, deadline } = g.cfg;
  return (deadline - 1n - G) / ss;
}

function pickSlot(g: Game, t: bigint): bigint {
  const r = g.rng;
  const lo = firstValidSlot(g, t);
  const hi = lastValidSlot(g);
  const focusSlot = (g.focus - g.cfg.genesis) / g.cfg.slotSeconds;
  const owned = [...g.model.owner.keys()].filter((id) => id < LATER_BASE);
  const kind = r.weighted({ focus: 35, uniform: 20, edge: 10, taken: owned.length ? 10 : 0, word: 10, near: owned.length ? 10 : 0, garbage: 3 });
  let s: bigint;
  switch (kind) {
    case "focus": {
      // around the focus, or (when that's already too soon) just after the earliest valid slot
      const spread = BigInt(Math.floor(Math.pow(2, r.next() * 12)));
      const centre = focusSlot >= lo ? focusSlot : lo + BigInt(r.int(0, 3));
      s = centre + (r.chance(focusSlot >= lo ? 0.5 : 0.9) ? spread : -spread);
      break;
    }
    case "uniform":
      s = lo <= hi ? r.big(lo, hi) : lo;
      break;
    case "edge":
      s = r.pick([lo, lo - 1n, hi, hi + 1n, lo + 1n]);
      break;
    case "taken":
      s = r.pick(owned);
      break;
    case "near": // next to an owned slot: ties and adjacent searches
      s = r.pick(owned) + BigInt(r.pick([-2, -1, 1, 2, 3, -3]));
      break;
    case "word": {
      const base = lo <= hi ? r.big(lo, hi) : lo;
      const unit = r.chance(0.5) ? 256n : 65_536n;
      const b = (base / unit) * unit;
      s = b + BigInt(r.int(-2, 2));
      break;
    }
    default:
      s = r.pick([0n, 1n, (1n << 64n) - 1n, hi + 100_000n]);
  }
  if (s < 0n) s = 0n;
  if (s >= 1n << 64n) s = (1n << 64n) - 1n;
  g.tried.add(s);
  return s;
}

function pickPay(g: Game, many: boolean): { pay: Pay; frac: number } {
  const r = g.rng;
  const pay = r.weighted<Pay>({ over: 70, exact: 8, exactMinus1: 5, under: 8, fresh: many ? 8 : 0, zero: 2 });
  const frac = pay === "under" ? 1e-6 + r.next() * 0.9 : 1e-6 + r.next() * (r.chance(0.5) ? 0.001 : 0.5);
  return { pay, frac };
}

function ownedIds(g: Game): bigint[] {
  return [...g.model.owner.keys()];
}
function actorIndex(g: Game, a: Addr | undefined): number {
  const i = a ? g.actors.indexOf(a) : -1;
  return i < 0 ? 7 : i;
}

function chooseAction(g: Game, step: number): Action {
  const r = g.rng;
  const m = g.model;
  const proven = m.crossing !== null;
  const qualifying = g.gasLimit >= g.cfg.threshold;
  const late = step > MAX_STEPS * 0.6;
  const player = () => r.int(1, 5);
  const ids = ownedIds(g);
  const w: Record<string, number> = m.finalized
    ? { claim: 18, transfer: 10, refund: 6, approve: 3, setOp: 1, seed: 2, force: 3, plain: 1, void: 2, finalize: 1, prove: 2, proveNow: 1, buy: 1, mine: 1 }
    : proven
      ? { prove: 10, void: 8, finalize: late ? 14 : 6, transfer: 5, approve: 2, buy: 2, buyLater: 1, claim: 2, seed: 3, mine: 3, force: 2, refund: 1, proveNow: 2, gas: 1 }
      : !m.salesOpen(g.lastTime)
        ? { buy: 2, buyMany: 1, buyLater: 1, seed: 3, transfer: 6, approve: 2, setOp: 1, gas: qualifying ? 2 : 6, proveNow: qualifying ? 8 : 2, prove: qualifying ? 8 : 2, finalize: late ? 10 : 3, claim: 1, refund: 1, void: 1, force: 1, plain: 1, mine: 3 }
        : DENSE
          ? {
            buy: 30, buyMany: 16, buyLater: 6, seed: 3, transfer: 6, approve: 2, setOp: 1,
            gas: qualifying ? 1 : g.lastTime >= g.plannedCross ? 12 : 0.5,
            proveNow: qualifying ? 2.5 : 0.5, prove: qualifying ? 2.5 : 0.5, finalize: late ? 8 : 0.5, claim: 0.5, refund: 0.5, void: 0.5,
            force: 1, plain: 0.5, mine: qualifying ? 2 : 0.5,
          }
          : {
          buy: 22, buyMany: 9, buyLater: 6, seed: 4, transfer: 8, approve: 3, setOp: 2,
          gas: qualifying ? 2 : g.lastTime >= g.plannedCross ? 10 : 1,
          proveNow: qualifying ? 8 : 1, prove: qualifying ? 6 : 1, finalize: late ? 8 : 1, claim: 1, refund: 1, void: 1,
          force: 1, plain: 1, mine: qualifying ? 4 : 1,
        };
  const k = r.weighted(w);
  switch (k) {
    case "buy":
      return { k: "buy", from: player(), slot: "?", ...pickPay(g, false) };
    case "buyMany":
      return { k: "buyMany", from: player(), slots: [], ...pickPay(g, true) };
    case "buyLater":
      return { k: "buyLater", from: player(), ...pickPay(g, false) };
    case "seed":
      return { k: "seed", from: player(), value: r.chance(0.1) ? "0" : r.big(1n, 10n ** 17n).toString() };
    case "prove":
      return { k: "prove", from: r.int(0, 7), block: "?", tamper: r.weighted({ none: 85, field: 10, future: 5 }) };
    case "proveNow":
      return { k: "proveNow", from: r.int(0, 7), raise: !qualifying && r.chance(0.5) };
    case "void":
      return { k: "void", from: r.int(0, 7), ids: [] };
    case "finalize":
      return { k: "finalize", from: r.int(0, 7) };
    case "claim": {
      const winners = [...m.winners].filter((id) => !m.claimed.has(id));
      const id = winners.length && r.chance(0.7) ? r.pick(winners) : ids.length && r.chance(0.9) ? r.pick(ids) : r.big(0n, 1n << 65n);
      const owner = m.owner.get(id);
      const from = owner && r.chance(0.8) ? actorIndex(g, owner) : r.int(1, 7);
      return { k: "claim", from, id: id.toString(), value: r.chance(0.03) ? "1" : "0" };
    }
    case "refund": {
      const seeders = [...m.seeds.entries()].filter(([, v]) => v > 0n).map(([a]) => actorIndex(g, a));
      const from = seeders.length && r.chance(0.7) ? r.pick(seeders) : player();
      return { k: "refund", from, to: r.chance(0.1) ? NA : r.int(0, 7) };
    }
    case "transfer": {
      const id = ids.length && r.chance(0.95) ? r.pick(ids) : r.big(1n, 1n << 63n);
      const owner = m.owner.get(id);
      const oi = owner ? actorIndex(g, owner) : r.int(1, 5);
      const approved = m.approved.get(id);
      const ops = owner ? [...(m.operators.get(owner) ?? [])] : [];
      const who = r.weighted({ owner: 50, approved: approved ? 15 : 0, operator: ops.length ? 15 : 0, random: 20 });
      const from = who === "owner" ? oi : who === "approved" ? actorIndex(g, approved) : who === "operator" ? actorIndex(g, r.pick(ops)) : r.int(1, 7);
      return {
        k: "transfer",
        from,
        owner: r.chance(0.92) ? oi : r.int(1, 7),
        to: r.chance(0.03) ? NA : r.int(1, 7),
        id: id.toString(),
        safe: r.chance(0.3),
        value: r.chance(0.04) ? "1" : "0",
      };
    }
    case "approve": {
      const id = ids.length && r.chance(0.95) ? r.pick(ids) : r.big(1n, 1n << 63n);
      const owner = m.owner.get(id);
      const from = owner && r.chance(0.8) ? actorIndex(g, owner) : r.int(1, 7);
      return { k: "approve", from, spender: r.int(1, 7), id: id.toString(), value: r.chance(0.04) ? "1" : "0" };
    }
    case "setOp":
      return { k: "setOp", from: player(), op: r.chance(0.7) ? 6 : r.int(1, 7), on: r.chance(0.8) };
    case "force":
      return { k: "force", from: player(), value: r.big(1n, 10n ** 16n).toString(), how: r.chance(0.6) ? "selfdestruct" : "setBalance" };
    case "plain":
      return { k: "plain", from: player(), value: r.chance(0.2) ? "0" : r.big(1n, 10n ** 16n).toString() };
    case "mine": {
      const n = r.weighted({ few: 80, past256: 15, pastWindow: 5 });
      return { k: "mine", n: n === "few" ? r.int(1, 6) : n === "past256" ? r.int(250, 300) : r.int(8185, 8200), interval: 0 };
    }
    case "gas": {
      const up = !qualifying || r.chance(0.3);
      const limit = up ? g.cfg.threshold + (r.chance(0.5) ? 0n : r.big(1n, 1_000_000n)) : g.cfg.threshold - 1n - (r.chance(0.5) ? 0n : r.big(0n, 500_000n));
      return { k: "gas", limit: limit.toString() };
    }
  }
  return { k: "finalize", from: 0 };
}

/** Fills in the parts of an action that depend on the time it runs at. */
function resolve(g: Game, a: Action, t: bigint): Action {
  const r = g.rng;
  const m = g.model;
  if (a.k === "buy" && a.slot === "?") return { ...a, slot: pickSlot(g, t).toString() };
  if (a.k === "buyMany" && a.slots.length === 0) {
    const n = r.chance(0.03) ? 0 : DENSE ? r.int(2, 8) : r.int(1, 6);
    const slots: string[] = [];
    for (let i = 0; i < n; i++) slots.push(r.chance(0.08) && slots.length ? r.pick(slots) : pickSlot(g, t).toString());
    return { ...a, slots: n === 0 ? ["<empty>"] : slots };
  }
  if (a.k === "prove" && a.block === "?") {
    const known = [...g.blocks.entries()].filter(([n]) => n < g.lastBlock + 1n);
    const qual = known.filter(([, b]) => b.gasLimit >= g.cfg.threshold);
    const cross = m.crossing;
    const earlier = cross ? qual.filter(([n]) => n < cross.block) : [];
    const kind = r.weighted({ earlier: earlier.length ? 40 : 0, qual: qual.length ? 40 : 0, any: 15, old: 5 });
    let n: bigint;
    if (kind === "earlier") n = r.pick(earlier)[0];
    else if (kind === "qual") n = r.pick(qual)[0];
    else if (kind === "old") n = r.big(1n, g.lastBlock);
    else n = known.length ? r.pick(known)[0] : g.lastBlock;
    return { ...a, block: n.toString() };
  }
  if (a.k === "void" && a.ids.length === 0) {
    const ids = ownedIds(g);
    const lateIds = ids.filter((id) => m.isLate(id));
    const n = r.int(0, 4);
    const out: string[] = [];
    for (let i = 0; i < n; i++) {
      const kind = r.weighted({ late: lateIds.length ? 60 : 0, any: ids.length ? 25 : 0, missing: 5, later: 5, dup: out.length ? 5 : 0 });
      if (kind === "late") out.push(r.pick(lateIds).toString());
      else if (kind === "any") out.push(r.pick(ids).toString());
      else if (kind === "missing") out.push(r.big(1n, 1n << 63n).toString());
      else if (kind === "later") out.push((LATER_BASE + BigInt(r.int(0, 5))).toString());
      else out.push(r.pick(out));
    }
    return { ...a, ids: out.length ? out : ["<empty>"] };
  }
  return a;
}

// ------------------------------------------------------------------ executing a step

class Divergence extends Error {}

function disc(g: Game, kind: string, detail: string, step: Step | undefined, fatal: boolean) {
  const d: Disc = { seed: g.seed, step: g.steps.length, kind, detail, action: step?.a, t: step?.t };
  g.discrepancies.push(d);
  if (!QUIET) console.log(`  ✗ [seed ${g.seed} step ${g.steps.length}] ${kind}: ${detail}`);
  if (fatal) throw new Divergence(kind);
}

function ctxOf(g: Game, from: number, res: TxResult): Ctx {
  return { sender: addrOf(g, from), value: res.value, block: res.block, time: res.time, gasLimit: res.gasLimit };
}

async function pendingPrice(t: bigint): Promise<bigint> {
  await rpc.call("evm_setNextBlockTimestamp", hex(t));
  const [r] = await rpc.batch([["eth_call", [{ to: CUR_POOL, data: encodeFunctionData({ abi: ABI, functionName: "price" }) }, "pending"]]]);
  return dec("price", r.result as Hex);
}
let CUR_POOL: Addr = ZERO;

function payValue(g: Game, a: { pay: Pay; frac: number }, p: bigint, n: bigint, fresh: bigint): bigint {
  switch (a.pay) {
    case "zero":
      return 0n;
    case "exact":
      return p * n;
    case "exactMinus1":
      return p * n - 1n;
    case "under":
      return (p * n * BigInt(Math.floor((1 - a.frac) * 1e9))) / 1_000_000_000n;
    case "fresh":
      return (p * fresh * BigInt(Math.floor((1 + 1e-6) * 1e9))) / 1_000_000_000n;
    default:
      return (p * n * BigInt(Math.floor((1 + a.frac) * 1e9))) / 1_000_000_000n;
  }
}

/** Several transactions in ONE block (automine off), in order; each compared with the model applied
 *  in the same order with the same block context. Used by the S7 scenario. */
async function execBundle(g: Game, t: bigint, txs: { from: number; fn: string; args: unknown[]; value: bigint; apply: (c: Ctx) => Outcome }[]) {
  const m = g.model;
  await rpc.call("evm_setAutomine", false);
  await rpc.call("evm_setNextBlockTimestamp", hex(t));
  const hashes: string[] = [];
  for (const x of txs) {
    const data = encodeFunctionData({ abi: ABI, functionName: x.fn as any, args: x.args as any });
    hashes.push(await rpc.call("eth_sendTransaction", { from: addrOf(g, x.from), to: g.pool, data, value: hex(x.value), gas: hex(2_000_000n), gasPrice: "0x0" }));
  }
  await rpc.call("evm_mine");
  await rpc.call("evm_setAutomine", true);
  for (let i = 0; i < txs.length; i++) {
    const x = txs[i];
    const receipt = await rpc.call("eth_getTransactionReceipt", hashes[i]);
    const blk = await blockJson(BigInt(receipt.blockNumber));
    const ok = receipt.status === "0x1";
    const err = ok ? undefined : decodeRevert((await rpc.call("debug_traceTransaction", hashes[i], { tracer: "callTracer" })).output);
    g.lastTime = BigInt(blk.timestamp);
    g.lastBlock = BigInt(blk.number);
    const c: Ctx = { sender: addrOf(g, x.from), value: x.value, block: g.lastBlock, time: g.lastTime, gasLimit: BigInt(blk.gasLimit) };
    const out = x.apply(c);
    const step: Step = { t: String(t), a: { k: "seed", from: x.from, value: `bundle#${i} ${x.fn}` } as any };
    g.steps.push(step);
    if (TRACE) console.log(`  bundle tx ${i} (block ${g.lastBlock}, index ${BigInt(receipt.transactionIndex)}): ${x.fn} ${ok ? "ok" : err?.name}; model ${out.ok ? "ok" : out.errs.join(",")}`);
    if (ok && out.ok && out.charged > 0n) {
      // reconcile the on-chain price as execStep does (bundle buys pay a generous excess)
      for (const id of out.minted) g.mintTime.set(id, g.lastTime);
    }
    if (ok !== out.ok) disc(g, `bundle:${x.fn}:${ok ? "chain-accepts" : "chain-rejects"}`, `chain ${ok ? "ok" : err?.name}, model ${out.ok ? "ok" : out.errs.join(",")}`, step, true);
    if (!ok && !out.ok && !(ERRMAP[err!.name] ?? []).some((e) => out.errs.includes(e))) disc(g, `bundle:${x.fn}:wrong-error`, `chain ${err!.name}, model ${out.errs}`, step, false);
  }
  m.balance = BigInt(await rpc.call("eth_getBalance", g.pool, "latest")); // prices were checked per buy by execStep elsewhere
}

/** S7: in the crossing block, a buy before proveCrossingNow is late, a buy after it is refused. */
async function sameBlockScenario() {
  await resetBase();
  const base = BigInt((await blockJson(BigInt(await rpc.call("eth_blockNumber")))).timestamp);
  const r = buildRepros(base).find((x) => x.name === "R1-later-ids")!; // reuse its config
  const rec = r.rec;
  const cfg: Config = Object.fromEntries(Object.entries(rec.cfg).map(([k, v]) => [k, BigInt(v)])) as any;
  const ctor: any = { ...rec.ctor };
  for (const k of Object.keys(ctor)) if (k !== "name" && k !== "symbol") ctor[k] = BigInt(ctor[k]);
  const g = await newGame(0, { mode: "mainnet", cfg, ctor, deployAt: rec.deployAt });
  console.log("\n=== S7-same-block-crossing [directed (must agree)]: in the crossing block, a buy ordered before proveCrossingNow is late, one after it reverts SalesClosed");
  try {
    const slotAt = (t: bigint) => (t - cfg.genesis + cfg.slotSeconds - 1n) / cfg.slotSeconds;
    const inTime = slotAt(cfg.start + cfg.minHorizon + 2n * HOUR);
    await execStep(g, { t: String(cfg.start + 12n), a: { k: "buy", from: 1, slot: String(inTime), pay: "over", frac: 0.01 } });
    await compareViews(g, undefined);
    await rpc.call("evm_setBlockGasLimit", hex(cfg.threshold));
    g.gasLimit = cfg.threshold;
    const T = cfg.start + 2n * HOUR;
    const p = g.model.price(T);
    const lateSlot = slotAt(T + cfg.minHorizon + 60n);
    const pay = (p * 11n) / 10n;
    const pre = BigInt(await rpc.call("eth_getBalance", g.pool, "latest"));
    await execBundle(g, T, [
      { from: 2, fn: "buy", args: [lateSlot], value: pay, apply: (c) => g.model.buy(c, lateSlot) },
      { from: 3, fn: "proveCrossingNow", args: [], value: 0n, apply: (c) => g.model.proveCrossingNow(c) },
      { from: 4, fn: "buyLater", args: [], value: pay, apply: (c) => g.model.buyLater(c) },
      { from: 5, fn: "buy", args: [lateSlot + 1n], value: pay, apply: (c) => g.model.buy(c, lateSlot + 1n) },
    ]);
    const charged = BigInt(await rpc.call("eth_getBalance", g.pool, "latest")) - pre;
    if (charged > p + priceTol(p) || charged + priceTol(p) < p) disc(g, "bundle:price", `pool got ${charged}, model price ${p}`, undefined, true);
    await compareViews(g, undefined);
    const m = g.model;
    console.log(`  isLate(${lateSlot}) = ${m.isLate(lateSlot)} (model) — chain agrees: views compared; isLate(${inTime}) = ${m.isLate(inTime)}`);
    await execStep(g, { t: String(T + 24n * HOUR), a: { k: "finalize", from: 1 } });
    await compareViews(g, undefined, true);
    console.log(`  final: winners=[${[...m.winners]}] late=[${[...m.owner.keys()].filter((id) => m.isLate(id))}]`);
    console.log(g.discrepancies.length ? `${g.discrepancies.length} discrepancies` : "no discrepancy");
  } catch (e) {
    if (!(e instanceof Divergence)) throw e;
    console.log(`diverged: ${(e as Error).message}`);
  }
  return g;
}

async function execStep(g: Game, s: Step): Promise<void> {
  const a = s.a;
  const m = g.model;
  const t = s.t ? big(s.t) : 0n;
  g.steps.push(s);
  g.stats[a.k] = (g.stats[a.k] ?? 0) + 1;

  // ---- actions without a pool transaction
  if (a.k === "gas") {
    await rpc.call("evm_setBlockGasLimit", hex(big(a.limit)));
    g.gasLimit = big(a.limit);
    return;
  }
  if (a.k === "mine") {
    await rpc.call("evm_setNextBlockTimestamp", hex(t));
    const interval = g.mode === "mainnet" ? Number(g.cfg.slotSeconds) : Math.max(1, Number(g.cfg.slotSeconds));
    await rpc.call("anvil_mine", hex(BigInt(a.n)), hex(BigInt(interval)));
    const latest = await blockJson(BigInt(await rpc.call("eth_blockNumber")));
    const last = BigInt(latest.number);
    for (let i = 0n; i < BigInt(a.n); i++) {
      const n = last - BigInt(a.n) + 1n + i;
      g.mined.push(n);
      g.blocks.set(n, { time: t + i * BigInt(interval), gasLimit: BigInt(latest.gasLimit) });
    }
    g.lastBlock = last;
    g.lastTime = BigInt(latest.timestamp);
    if (g.lastTime !== t + BigInt(a.n - 1) * BigInt(interval)) g.blocks.clear(); // unexpected spacing: forget guesses
    return;
  }
  if (a.k === "force" && a.how === "setBalance") {
    const bal = BigInt(await rpc.call("eth_getBalance", g.pool, "latest"));
    await rpc.call("anvil_setBalance", g.pool, hex(bal + big(a.value)));
    m.force(big(a.value));
    return;
  }

  // ---- transactions
  const pre = await balances(g);
  const from = addrOf(g, (a as any).from);
  let to: Addr | null = g.pool;
  let data: Hex = "0x";
  let value = 0n;
  let preRpc: RpcPre = [];
  let header: Header | null = null;
  let nBuy = 0n;
  let exactP: bigint | null = null; // on-chain price of the next block, when paying it exactly

  if (a.k === "buy" || a.k === "buyMany" || a.k === "buyLater") {
    const slots = a.k === "buy" ? [big(a.slot)] : a.k === "buyMany" ? (a.slots[0] === "<empty>" ? [] : a.slots.map(big)) : [];
    nBuy = a.k === "buyMany" ? BigInt(slots.length) : 1n;
    const fresh = BigInt(new Set(slots.filter((x) => !m.owner.has(x))).size);
    const modelP = m.price(t);
    let p = modelP;
    if (a.pay === "exact" || a.pay === "exactMinus1") {
      p = await pendingPrice(t);
      if (p > modelP + priceTol(modelP) || p + priceTol(modelP) < modelP) disc(g, "price:pending", `chain ${p} vs model ${modelP} at ${t}`, s, false);
      exactP = p;
    }
    value = payValue(g, a, p, nBuy, fresh);
    if (value < 0n) value = 0n;
    data =
      a.k === "buy"
        ? encodeFunctionData({ abi: ABI, functionName: "buy", args: [big(a.slot)] })
        : a.k === "buyMany"
          ? encodeFunctionData({ abi: ABI, functionName: "buyMany", args: [slots] })
          : encodeFunctionData({ abi: ABI, functionName: "buyLater" });
  } else if (a.k === "seed") {
    data = encodeFunctionData({ abi: ABI, functionName: "seed" });
    value = big(a.value);
  } else if (a.k === "prove") {
    const n = a.block === "FIRST_MINED" ? g.mined[0] : a.block === "LAST_MINED" ? g.mined[g.mined.length - 1] : a.block === "PREV_TX_BLOCK" ? g.lastBlock : big(a.block);
    const bj = await blockJson(a.tamper === "future" ? g.lastBlock : n);
    let rlp: Hex;
    if (a.tamper === "future") {
      rlp = headerRlp(bj, { number: g.lastBlock + 2n, gasLimit: g.cfg.threshold + 5n });
      header = { number: g.lastBlock + 2n, timestamp: BigInt(bj.timestamp), gasLimit: g.cfg.threshold + 5n, genuine: false };
    } else if (a.tamper === "field") {
      // claim a qualifying gas limit for this block, or nudge the timestamp: the hash no longer matches
      const gl = BigInt(bj.gasLimit) >= g.cfg.threshold ? BigInt(bj.gasLimit) : g.cfg.threshold;
      const ts = BigInt(bj.gasLimit) >= g.cfg.threshold ? BigInt(bj.timestamp) - 1n : BigInt(bj.timestamp);
      rlp = headerRlp(bj, { gasLimit: gl, timestamp: ts });
      header = { number: n, timestamp: ts, gasLimit: gl, genuine: false };
    } else {
      rlp = headerRlp(bj);
      if (keccak256(rlp) !== bj.hash) throw new Error(`harness: rebuilt header ${n} does not hash to the block hash`);
      header = { number: n, timestamp: BigInt(bj.timestamp), gasLimit: BigInt(bj.gasLimit), genuine: true };
    }
    // Emulate EIP-2935: the history contract knows the last 8191 blocks (of the block the proof runs in).
    const execBlock = g.lastBlock + 1n;
    const inWindow = n < execBlock && execBlock - n <= 8191n;
    const slot = keccak256(encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [n, 0n]));
    if (a.tamper !== "future") preRpc = [["anvil_setStorageAt", [HISTORY, slot, inWindow ? (bj.hash as Hex) : "0x" + "0".repeat(64)]]];
    if (m.crossing !== null && a.tamper === "none") g.stats["prove:replacing"] = (g.stats["prove:replacing"] ?? 0) + 1;
    data = encodeFunctionData({ abi: ABI, functionName: "proveCrossing", args: [rlp] });
  } else if (a.k === "proveNow") {
    if (a.raise) {
      const lim = g.cfg.threshold + BigInt(g.rng.int(0, 1000));
      await rpc.call("evm_setBlockGasLimit", hex(lim));
      g.gasLimit = lim;
    }
    data = encodeFunctionData({ abi: ABI, functionName: "proveCrossingNow" });
  } else if (a.k === "void") {
    const ids = a.ids[0] === "<empty>" ? [] : a.ids.map(big);
    data = encodeFunctionData({ abi: ABI, functionName: "voidLate", args: [ids] });
  } else if (a.k === "finalize") {
    data = encodeFunctionData({ abi: ABI, functionName: "finalize" });
  } else if (a.k === "claim") {
    data = encodeFunctionData({ abi: ABI, functionName: "claim", args: [big(a.id)] });
    value = big(a.value);
  } else if (a.k === "refund") {
    data = encodeFunctionData({ abi: ABI, functionName: "refundSeed", args: [addrOf(g, a.to)] });
  } else if (a.k === "transfer") {
    const args = [addrOf(g, a.owner), addrOf(g, a.to), big(a.id)] as const;
    data = a.safe
      ? encodeFunctionData({ abi: ABI, functionName: "safeTransferFrom", args: args as any })
      : encodeFunctionData({ abi: ABI, functionName: "transferFrom", args: args as any });
    value = big(a.value);
  } else if (a.k === "approve") {
    data = encodeFunctionData({ abi: ABI, functionName: "approve", args: [addrOf(g, a.spender), big(a.id)] });
    value = big(a.value);
  } else if (a.k === "setOp") {
    data = encodeFunctionData({ abi: ABI, functionName: "setApprovalForAll", args: [addrOf(g, a.op), a.on] });
  } else if (a.k === "force") {
    // creation code: PUSH20 pool; SELFDESTRUCT. ETH arrives with no call into the pool.
    to = null;
    data = `0x73${g.pool.slice(2)}ff` as Hex;
    value = big(a.value);
  } else if (a.k === "plain") {
    value = big(a.value);
  }

  const res = await sendTx(g, t, from, to, data, value, preRpc);
  if (TRACE) {
    const c0 = g.cfg;
    console.log(`  #${g.steps.length} t=start+${t - c0.start} (salesEnd=start+${c0.deadline - c0.minHorizon - c0.start}, cross@start+${g.plannedCross - c0.start}) gas=${g.gasLimit >= c0.threshold ? "Q" : "-"} ${a.k} ${res.ok ? "ok" : res.err?.name}`);
  }
  const post = await balances(g);
  const c = ctxOf(g, (a as any).from, res);

  // ---- model
  let out: Outcome;
  if (a.k === "buy" || a.k === "buyMany" || a.k === "buyLater") {
    // when paying the exact on-chain price, the model uses that price (already checked against its own)
    const orig = m.price.bind(m);
    if (exactP !== null) {
      const ep = exactP;
      m.price = () => ep;
    }
    try {
      out = a.k === "buy" ? m.buy(c, big(a.slot)) : a.k === "buyMany" ? m.buyMany(c, a.slots[0] === "<empty>" ? [] : a.slots.map(big)) : m.buyLater(c);
    } finally {
      m.price = orig;
    }
  } else if (a.k === "seed") out = m.seed(c);
  else if (a.k === "prove") out = m.proveCrossing(c, header!);
  else if (a.k === "proveNow") out = m.proveCrossingNow(c);
  else if (a.k === "void") out = m.voidLate(c, a.ids[0] === "<empty>" ? [] : a.ids.map(big));
  else if (a.k === "finalize") out = m.finalize(c);
  else if (a.k === "claim") out = m.claim(c, big(a.id));
  else if (a.k === "refund") out = m.refundSeed(c, addrOf(g, a.to));
  else if (a.k === "transfer") out = m.transfer(c, addrOf(g, a.owner), addrOf(g, a.to), big(a.id));
  else if (a.k === "approve") out = m.approve(c, addrOf(g, a.spender), big(a.id));
  else if (a.k === "setOp") out = m.setApprovalForAll(c, addrOf(g, a.op), a.on);
  else if (a.k === "force") {
    out = { ok: true, pays: [], charged: 0n, minted: [] };
    if (res.ok) m.force(value);
  } else out = m.plainSend(c);

  // ---- compare outcome
  const label = a.k === "transfer" ? `transfer${a.safe ? "(safe)" : ""}` : a.k;
  if (res.ok && !out.ok) disc(g, `${label}:chain-accepts`, `model rejects with [${out.errs.join(",")}], chain succeeds`, s, true);
  if (!res.ok && out.ok) disc(g, `${label}:chain-rejects`, `model accepts, chain reverts ${res.err?.name}${fmtArgs(res.err?.args)}`, s, true);
  if (res.ok) g.stats[`ok:${label}`] = (g.stats[`ok:${label}`] ?? 0) + 1;
  if (res.ok && a.k === "prove" && g.stats["prove:replacing"] && m.firstProofTime !== null && m.firstProofTime !== res.time) g.stats["ok:earlierProof"] = (g.stats["ok:earlierProof"] ?? 0) + 1;
  if (!res.ok && !out.ok) {
    const mapped = ERRMAP[res.err!.name];
    if (!mapped || !mapped.some((e) => out.errs.includes(e)))
      disc(g, `${label}:wrong-error`, `chain ${res.err!.name}${fmtArgs(res.err?.args)}, model [${out.errs.join(",")}]`, s, false);
    g.stats["revert"] = (g.stats["revert"] ?? 0) + 1;
    g.stats[`rev:${label}:${res.err!.name}`] = (g.stats[`rev:${label}:${res.err!.name}`] ?? 0) + 1;
  }

  // ---- compare ETH movements
  const addrs = [g.pool, ...g.actors];
  const exp = new Map<Addr, bigint>(addrs.map((x) => [x, 0n]));
  const add = (x: Addr, v: bigint) => exp.set(x, (exp.get(x) ?? 0n) + v);
  add(from, -res.gasCost);
  if (res.ok && out.ok) {
    if (a.k === "force") {
      add(from, -value);
      add(g.pool, value);
    } else {
      add(from, -value);
      add(g.pool, value);
      for (const p of out.pays) {
        add(p.to, p.amount);
        add(g.pool, -p.amount);
      }
      if (out.minted.length) for (const id of out.minted) g.mintTime.set(id, res.time);
    }
  }
  const actual = new Map<Addr, bigint>(addrs.map((x, i) => [x, post[i] - pre[i]]));
  if ((a.k === "buy" || a.k === "buyMany" || a.k === "buyLater") && res.ok && out.ok) {
    // price reconciliation: the pool keeps the on-chain price; must be within rounding of the model's
    const diff = actual.get(g.pool)! - exp.get(g.pool)!;
    const tol = BigInt(out.minted.length || 1) * priceTol(m.price(res.time));
    if (diff > tol || -diff > tol) disc(g, `${label}:price-charged`, `pool got ${actual.get(g.pool)}, model expects ${exp.get(g.pool)} (diff ${diff})`, s, true);
    add(g.pool, diff);
    add(from, -diff);
    m.balance += diff;
  }
  for (const x of addrs) {
    if (actual.get(x) !== exp.get(x)) {
      disc(g, `${label}:eth-flow`, `${x === g.pool ? "pool" : `actor ${g.actors.indexOf(x)}`} delta ${actual.get(x)} vs model ${exp.get(x)}`, s, true);
    }
  }
}

function fmtArgs(args?: readonly unknown[]) {
  return args && args.length ? `(${args.map(String).join(",")})` : "";
}

// ------------------------------------------------------------------ comparing views

async function compareViews(g: Game, s: Step | undefined, full = false) {
  const m = g.model;
  const P = g.pool;
  const ids = ownedIds(g);
  const reqs: [string, unknown[]][] = [
    ["eth_getBlockByNumber", ["latest", false]],
    ["eth_getBalance", [P, "latest"]],
    call(P, "salesOpen"), call(P, "price"), call(P, "crossingTime"), call(P, "crossingBlock"), call(P, "finalizeAt"),
    call(P, "finalized"), call(P, "target"), call(P, "winnerCount"), call(P, "payout"), call(P, "ticketsSold"), call(P, "laterSold"),
  ];
  const actorList = g.actors.slice(0, 8);
  for (const a of actorList) reqs.push(call(P, "seedOf", [a]), call(P, "balanceOf", [a]));
  const per = ["ownerOf", "isLate", "voided", "transferable", "isWinner", "claimed", "getApproved"];
  for (const id of ids) for (const f of per) reqs.push(call(P, f, [id]));
  const triedSlots = [...g.tried].filter((x) => x < 1n << 64n).slice(-12);
  for (const sl of triedSlots) reqs.push(call(P, "isTaken", [sl]));
  if (full) {
    for (const id of ids) reqs.push(call(P, "guessOf", [id]), call(P, "boughtAt", [id]), call(P, "tokenURI", [id]));
    for (const a of actorList) for (const o of actorList) reqs.push(call(P, "isApprovedForAll", [a, o]));
  }
  const rs = await rpc.batch(reqs);
  const blk = rs[0].result;
  const now = BigInt(blk.timestamp);
  let i = 2;
  const v = (fn: string) => {
    const r = rs[i++];
    if (r.error) return { err: r.error.message };
    return dec(fn, r.result);
  };
  const bad: string[] = [];
  const eq = (name: string, chain: unknown, model: unknown) => {
    if (String(chain) !== String(model)) bad.push(`${name}: chain ${String(chain)} vs model ${String(model)}`);
  };
  eq("poolBalance", BigInt(rs[1].result), m.balance);
  eq("salesOpen", v("salesOpen"), m.salesOpen(now));
  const cp = v("price") as bigint;
  const mp = m.price(now);
  if (cp > mp + priceTol(mp) || cp + priceTol(mp) < mp) bad.push(`price: chain ${cp} vs model ${mp} at t=${now}`);
  eq("crossingTime", v("crossingTime"), m.crossing?.time ?? 0n);
  eq("crossingBlock", v("crossingBlock"), m.crossing?.block ?? 0n);
  eq("finalizeAt", v("finalizeAt"), m.firstProofTime !== null ? m.firstProofTime + m.cfg.finalizeDelay : 0n);
  eq("finalized", v("finalized"), m.finalized);
  eq("target", v("target"), m.moment ?? 0n);
  eq("winnerCount", v("winnerCount"), m.finalized ? m.winnerCount() : 0n);
  eq("payout", v("payout"), m.potSnapshot === null ? 0n : m.potSnapshot / BigInt(m.winners.size));
  eq("ticketsSold", v("ticketsSold"), BigInt(m.owner.size));
  eq("laterSold", v("laterSold"), m.laterCount);
  for (const a of actorList) {
    eq(`seedOf(${g.actors.indexOf(a)})`, v("seedOf"), m.seeds.get(a) ?? 0n);
    eq(`balanceOf(${g.actors.indexOf(a)})`, v("balanceOf"), m.balanceOf(a));
  }
  const tag = (id: bigint) => (id >= LATER_BASE ? `L+${id - LATER_BASE}` : `${id}`);
  for (const id of ids) {
    const o = v("ownerOf");
    eq(`ownerOf(${tag(id)})`, typeof o === "string" ? o.toLowerCase() : "none", m.owner.get(id));
    eq(`isLate(${tag(id)})`, v("isLate"), m.isLate(id));
    eq(`voided(${tag(id)})`, v("voided"), m.voided.has(id));
    eq(`transferable(${tag(id)})`, v("transferable"), m.transferable(id, now));
    eq(`isWinner(${tag(id)})`, v("isWinner"), m.isWinner(id));
    eq(`claimed(${tag(id)})`, v("claimed"), m.claimed.has(id));
    const ap = v("getApproved");
    eq(`getApproved(${tag(id)})`, typeof ap === "string" ? ap.toLowerCase() : ap, m.approved.get(id) ?? ZERO);
  }
  for (const sl of triedSlots) eq(`isTaken(${sl})`, v("isTaken"), m.isTaken(sl));
  if (full) {
    for (const id of ids) {
      eq(`guessOf(${tag(id)})`, v("guessOf"), id >= LATER_BASE ? m.cfg.deadline : m.slotTime(id));
      eq(`boughtAt(${tag(id)})`, v("boughtAt"), g.mintTime.get(id) ?? "?");
      const uri = v("tokenURI");
      if (typeof uri !== "string") bad.push(`tokenURI(${tag(id)}) reverted`);
      else {
        const json = JSON.parse(Buffer.from(uri.split(",")[1], "base64").toString("utf8"));
        const status = json.attributes.find((x: any) => x.trait_type === "status")?.value as string;
        // README: "A ticket's metadata shows whether it won and whether it was claimed."
        const want = !m.finalized ? null : m.isWinner(id) ? (m.claimed.has(id) ? "winner, claimed" : "winner, unclaimed") : "not-winner";
        if (want === "not-winner" ? status.startsWith("winner") : want !== null && status !== want) bad.push(`tokenURI(${tag(id)}) status "${status}" vs model ${want}`);
      }
    }
    for (const a of actorList) for (const o of actorList) eq(`isApprovedForAll(${g.actors.indexOf(a)},${g.actors.indexOf(o)})`, v("isApprovedForAll"), m.isApprovedForAll(a, o));
  }
  if (bad.length) disc(g, `view:${bad[0].split(/[(:]/)[0]}`, bad.slice(0, 4).join("; ") + (bad.length > 4 ? ` (+${bad.length - 4})` : ""), s, true);
}

// ------------------------------------------------------------------ games

let BASE_SNAPSHOT: string | null = null;
let ACCOUNTS: Addr[] = [];

async function setupBase() {
  ACCOUNTS = ((await rpc.call("eth_accounts")) as string[]).map((a) => a.toLowerCase());
  await rpc.call("anvil_setCode", HISTORY, MOCK_CODE);
  await rpc.call("anvil_mine", "0x10");
  BASE_SNAPSHOT = await rpc.call("evm_snapshot");
}

async function resetBase() {
  await rpc.call("evm_revert", BASE_SNAPSHOT);
  BASE_SNAPSHOT = await rpc.call("evm_snapshot");
}

async function newGame(seed: number, forced?: { mode: Mode; ctor: any; cfg: Config; deployAt: string; readme?: string[] }): Promise<Game> {
  await resetBase();
  const latest = await blockJson(BigInt(await rpc.call("eth_blockNumber")));
  const rng = new Rng(seed);
  const mode: Mode = forced?.mode ?? (rng.chance(0.65) ? "mainnet" : "free");
  const now = BigInt(latest.timestamp);
  const { cfg, ctor, deployAt } = forced ? { cfg: forced.cfg, ctor: forced.ctor, deployAt: big(forced.deployAt) } : randomConfig(rng, mode, now);
  const gasLimit = BigInt(latest.gasLimit);
  const g: Game = {
    seed, base: now, deployTime: 0n, rng, mode, cfg, ctor, model: new Model(cfg, { readme: MODEL_V0 ? "all" : forced?.readme ?? README_POINTS?.split(",") }), pool: ZERO, actors: ACCOUNTS.slice(0, 8),
    lastTime: now, lastBlock: BigInt(latest.number), gasLimit, blocks: new Map(),
    focus: 0n,
    plannedCross: 0n, mintTime: new Map(), mined: [], tried: new Set(), steps: [], discrepancies: [], stats: {},
  };
  // When the gas limit goes up: while sales are open and guesses can sit around it (most games),
  // early (before most guesses), after sales close, or never. Guesses cluster around the focus.
  const salesEnd = cfg.deadline - cfg.minHorizon;
  const playable = salesEnd > cfg.start + cfg.minHorizon;
  const pc = rng.weighted(DENSE ? { inSales: playable ? 75 : 0, early: 10, late: 5, never: 10 } : { inSales: playable ? 50 : 0, early: 15, late: 12, never: 23 });
  g.plannedCross =
    pc === "inSales" ? cfg.start + cfg.minHorizon + rng.big(0n, salesEnd - cfg.start - cfg.minHorizon)
    : pc === "early" ? cfg.start + rng.big(0n, cfg.minHorizon)
    : pc === "late" ? salesEnd + rng.big(0n, cfg.minHorizon)
    : 1n << 62n;
  g.focus = pc === "never" || rng.chance(0.2) ? cfg.start + cfg.minHorizon + rng.big(0n, cfg.deadline - cfg.start - cfg.minHorizon) : g.plannedCross + rng.big(0n, 2n * HOUR) - HOUR;
  if (g.focus >= cfg.deadline) g.focus = cfg.deadline - 1n - rng.big(0n, HOUR);
  if (gasLimit >= cfg.threshold) throw new Error("harness: anvil gas limit already qualifies");
  let t = deployAt;
  if (mode === "mainnet") t = alignUp(g, t);
  if (t <= now) t = now + 1n;
  const data = encodeDeployData({ abi: ABI, bytecode: BYTECODE, args: [ctor] });
  const res = await sendTx(g, t, ACCOUNTS[0], null, data, 0n);
  if (!res.ok) throw new Error(`harness: deploy failed ${res.err?.name} for ${JSON.stringify(ctor, (_, v) => (typeof v === "bigint" ? v.toString() : v))}`);
  g.pool = res.receipt.contractAddress.toLowerCase();
  g.deployTime = res.time;
  CUR_POOL = g.pool;
  return g;
}

function serializeGame(g: Game) {
  return JSON.stringify(
    { seed: g.seed, mode: g.mode, base: g.base, deployAt: g.deployTime, cfg: g.cfg, ctor: g.ctor, steps: g.steps, discrepancies: g.discrepancies },
    (_, v) => (typeof v === "bigint" ? v.toString() : v),
    1,
  );
}

async function playRandom(seed: number): Promise<Game> {
  const g = await newGame(seed);
  try {
    await compareViews(g, undefined);
    let postFinal = 0;
    const postFinalMax = g.rng.int(6, 20);
    for (let i = 0; i < MAX_STEPS; i++) {
      if (g.model.finalized && ++postFinal > postFinalMax) break;
      let a = chooseAction(g, i);
      let t = 0n;
      if (a.k !== "gas" && !(a.k === "force" && a.how === "setBalance")) {
        // aim crossings (proveNow, or the first qualifying block after a raise) at tie / exact-hit times
        const firstQualifying = g.gasLimit >= g.cfg.threshold && ![...g.blocks.values()].some((b) => b.gasLimit >= g.cfg.threshold);
        const cross = (a.k === "proveNow" && (a.raise || g.gasLimit >= g.cfg.threshold)) || firstQualifying;
        t = nextTime(g, cross ? "cross" : "normal");
        // late in the game, jump to where something happens next
        if (i > MAX_STEPS * 0.6 && !g.model.finalized && g.rng.chance(0.3)) t = max(t, g.mode === "mainnet" ? alignUp(g, g.model.finalizeAt()) : g.model.finalizeAt());
      }
      a = resolve(g, a, t);
      await execStep(g, { t: t ? t.toString() : "", a });
      await compareViews(g, g.steps[g.steps.length - 1]);
    }
    await compareViews(g, undefined, true);
  } catch (e) {
    if (!(e instanceof Divergence)) throw e;
  }
  return g;
}

interface Rec {
  seed?: number;
  mode: Mode;
  base: string;
  deployAt: string;
  cfg: Record<string, string>;
  ctor: Record<string, string>;
  steps: Step[];
  note?: string;
}

async function replay(file: string) {
  return replayRecord(JSON.parse(readFileSync(file, "utf8")), file);
}

/** Replays a recorded (or hand-written) game. All times shift by (this node's base - recorded base). */
async function replayRecord(rec: Rec, file: string, readme?: string[]) {
  await resetBase();
  const latest = await blockJson(BigInt(await rpc.call("eth_blockNumber")));
  const delta = BigInt(latest.timestamp) - BigInt(rec.base);
  if (delta < 0n) throw new Error("recorded game is in this node's future; start anvil later or with --timestamp");
  const TIMES = new Set(["start", "priceFlatAt", "genesis", "deadline", "startTime", "capTime", "genesisTime"]);
  const cfg: Config = Object.fromEntries(Object.entries(rec.cfg).map(([k, v]) => [k, BigInt(v) + (TIMES.has(k) ? delta : 0n)])) as any;
  const ctor: any = { ...rec.ctor };
  for (const k of Object.keys(ctor)) if (k !== "name" && k !== "symbol") ctor[k] = BigInt(ctor[k]) + (TIMES.has(k) ? delta : 0n);
  const steps: Step[] = rec.steps.map((st) => ({ t: st.t ? String(BigInt(st.t) + delta) : "", a: st.a }));
  const deployAt = String(BigInt(rec.deployAt) + delta);
  const g = await newGame(rec.seed ?? 0, { mode: rec.mode, cfg, ctor, deployAt, readme });
  if (rec.note) console.log(rec.note);
  console.log(`replay ${file}: ${steps.length} steps, pool ${g.pool}`);
  try {
    await compareViews(g, undefined);
    for (const s of steps) {
      if (!QUIET) console.log(`  t=${s.t || "-"} ${JSON.stringify(s.a)}`);
      await execStep(g, s);
      await compareViews(g, s);
    }
    await compareViews(g, undefined, true);
    const m = g.model;
    const tag = (id: bigint) => (id >= LATER_BASE ? `L+${id - LATER_BASE}` : `${id}`);
    console.log(`  final: finalized=${m.finalized} moment=${m.moment ?? "-"} winners=[${[...m.winners].map(tag)}] claimed=[${[...m.claimed].map(tag)}] payout=${m.payout()} late=[${[...m.owner.keys()].filter((id) => m.isLate(id)).map(tag)}] voided=[${[...m.voided].map(tag)}] pool=${m.balance}`);
    console.log(g.discrepancies.length ? `${g.discrepancies.length} discrepancies` : "no discrepancy");
  } catch (e) {
    if (!(e instanceof Divergence)) throw e;
    console.log(`diverged: ${(e as Error).message}`);
  }
  return g;
}

/** Random configs, each with one perturbation; README validity rules vs the constructor. */
async function ctorSuite(n: number) {
  await resetBase();
  const rng = new Rng(SEED0);
  const latest = await blockJson(BigInt(await rpc.call("eth_blockNumber")));
  let now = BigInt(latest.timestamp);
  const kinds = ["none", "horizon<24h", "horizon=24h", "deadlineOnGrid", "longSeason", "threshold0", "basePrice0", "doubling0", "slotSeconds0", "capBeforeStart", "capAfterDeadline", "deadlineAtHorizon", "genesisAfterStart", "priceOverflow"] as const;
  const tally = new Map<string, { n: number; agree: number; examples: string[] }>();
  for (let i = 0; i < n; i++) {
    const mode: Mode = rng.chance(0.5) ? "mainnet" : "free";
    const { ctor } = randomConfig(rng, mode, now);
    const k = rng.pick(kinds);
    const c: any = { ...ctor };
    const ss = c.slotSeconds as bigint;
    switch (k) {
      case "horizon<24h": c.minHorizon = rng.big(0n, DAY - 1n); break;
      case "horizon=24h": c.minHorizon = DAY; if (c.deadline <= c.startTime + c.minHorizon) c.deadline = c.startTime + 2n * DAY + 1n; break;
      case "deadlineOnGrid": c.deadline = (c.genesisTime as bigint) + (((c.deadline as bigint) - (c.genesisTime as bigint)) / ss) * ss; break;
      case "longSeason": {
        // around 512 * 65,536 slots, aligned or not to the 65,536-slot groups
        const slots = 512n * 65_536n + BigInt(rng.int(-70_000, 3));
        const firstSlot = BigInt(rng.int(0, 1)) ? 65_536n * 3n : 65_536n * 3n + rng.big(1n, 65_535n);
        c.genesisTime = c.startTime - firstSlot * ss;
        c.deadline = c.startTime + slots * ss - ss + 1n; // last slot before it = first + slots - 1
        c.capTime = c.startTime;
        break;
      }
      case "threshold0": c.threshold = 0n; break;
      case "basePrice0": c.basePrice = 0n; break;
      case "doubling0": c.doublingPeriod = 0n; break;
      case "slotSeconds0": c.slotSeconds = 0n; break;
      case "capBeforeStart": c.capTime = c.startTime - 1n; break;
      case "capAfterDeadline": c.capTime = c.deadline + 1n; break;
      case "deadlineAtHorizon": c.deadline = c.startTime + c.minHorizon; break;
      case "genesisAfterStart": c.genesisTime = c.startTime + 1n; break;
      case "priceOverflow": c.doublingPeriod = 1n; c.capTime = c.startTime + 200n; break;
    }
    if (c.genesisTime < 0n) c.genesisTime = 0n;
    const readmeErrs = readmeConfigErrors(c);
    const g = { lastTime: now, lastBlock: 0n, blocks: new Map(), seed: 0 } as unknown as Game;
    const data = encodeDeployData({ abi: ABI, bytecode: BYTECODE, args: [c] });
    let ok = false;
    let err = "";
    try {
      const res = await sendTx(g, now + 1n, ACCOUNTS[0], null, data, 0n);
      ok = res.ok;
      err = res.err?.name ?? "";
      now = res.time;
    } catch (e) {
      err = `<${(e as Error).message.slice(0, 60)}>`;
    }
    const agree = ok === (readmeErrs.length === 0);
    const t = tally.get(k) ?? { n: 0, agree: 0, examples: [] };
    t.n++;
    if (agree) t.agree++;
    else if (t.examples.length < 2)
      t.examples.push(`README ${readmeErrs.length ? `rejects (${readmeErrs})` : "accepts"}, contract ${ok ? "accepts" : `reverts ${err}`}: ${JSON.stringify(c, (_, v) => (typeof v === "bigint" ? v.toString() : v))}`);
    tally.set(k, t);
  }
  console.log(`constructor suite: ${n} configs`);
  for (const [k, t] of tally) {
    console.log(`  ${k.padEnd(18)} ${t.agree}/${t.n} agree`);
    for (const e of t.examples) console.log(`      ${e}`);
  }
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, "ctor-suite.json"), JSON.stringify(Object.fromEntries(tally), null, 1));
}

async function main() {
  await setupBase();
  if (REPLAY) {
    await replay(REPLAY);
    return;
  }
  if (CTOR) {
    await ctorSuite(Number(CTOR));
    return;
  }
  if (REPRO) {
    await resetBase();
    const base = BigInt((await blockJson(BigInt(await rpc.call("eth_blockNumber")))).timestamp);
    const reps = buildRepros(base).filter((r) => REPRO === "all" || r.name === REPRO);
    const rows: string[] = [];
    for (const r of reps) {
      console.log(`\n=== ${r.name} [${r.classification}]: ${r.expect}`);
      let fatal0 = "-";
      if (r.readme.length) {
        console.log(`--- model with the README-only reading of ${r.readme.join(",")}:`);
        const g0 = await replayRecord(r.rec as any, r.name, r.readme);
        fatal0 = g0.discrepancies.map((d) => d.kind).join(" ") || "none";
      }
      console.log(`--- model v1:`);
      const g1 = await replayRecord(r.rec as any, r.name, []);
      const okCount = Object.entries(g1.stats).filter(([k]) => k.startsWith("ok:")).reduce((n, [, v]) => n + v, 0);
      rows.push(`${r.name.padEnd(32)} README reading: ${fatal0.padEnd(26)} v1: ${g1.discrepancies.length ? g1.discrepancies.map((d) => d.kind).join(" ") : "agrees"} (${g1.steps.length} steps, ${okCount} succeeded, ${g1.stats.revert ?? 0} reverted)`);
    }
    if (REPRO === "all" || REPRO === "S7-same-block-crossing") {
      const g7 = await sameBlockScenario();
      rows.push(`${"S7-same-block-crossing".padEnd(32)} README reading: ${"-".padEnd(26)} v1: ${g7.discrepancies.length ? g7.discrepancies.map((d) => d.kind).join(" ") : "agrees"} (4 txs in one block)`);
    }
    console.log("\n" + rows.join("\n"));
    return;
  }
  mkdirSync(OUT, { recursive: true });
  const t0 = Date.now();
  const byKind = new Map<string, { count: number; first: Disc; games: number[] }>();
  let games = 0;
  let steps = 0;
  let txs = 0;
  let reverts = 0;
  let clean = 0;
  const actionTotals: Record<string, number> = {};
  const outcomes: Record<string, number> = { finalized: 0, proven: 0, noProof: 0, ties: 0, laterWins: 0, lateTickets: 0, voids: 0, claims: 0 };
  const writeSummary = () => {
    const summary = {
      games, steps, txs, reverts, clean, seconds: Math.round((Date.now() - t0) / 1000), seedFrom: SEED0, maxSteps: MAX_STEPS, dense: DENSE,
      actions: actionTotals, outcomes,
      discrepancies: [...byKind.entries()].sort((a, b) => b[1].count - a[1].count).map(([kind, e]) => ({ kind, count: e.count, games: e.games, example: e.first })),
    };
    writeFileSync(join(OUT, `summary-${SEED0}.json`), JSON.stringify(summary, (_, v) => (typeof v === "bigint" ? v.toString() : v), 1));
    return summary;
  };
  for (let k = 0; k < GAMES; k++) {
    if (MINUTES && Date.now() - t0 > MINUTES * 60_000) break;
    const seed = SEED0 + k;
    const g = await playRandom(seed);
    games++;
    steps += g.steps.length;
    reverts += g.stats["revert"] ?? 0;
    for (const [a, n] of Object.entries(g.stats)) actionTotals[a] = (actionTotals[a] ?? 0) + n;
    txs += g.steps.filter((s) => s.a.k !== "gas" && !(s.a.k === "force" && s.a.how === "setBalance")).length;
    const m = g.model;
    if (m.finalized) outcomes.finalized++;
    if (m.firstProofTime !== null) outcomes.proven++;
    else if (m.finalized) outcomes.noProof++;
    if (m.winners.size > 1 && [...m.winners].every((id) => id < LATER_BASE)) outcomes.ties++;
    if ([...m.winners].some((id) => id >= LATER_BASE)) outcomes.laterWins++;
    if ([...m.owner.keys()].some((id) => m.isLate(id))) outcomes.lateTickets++;
    if (m.voided.size) outcomes.voids++;
    if (m.claimed.size) outcomes.claims++;
    if (m.finalized && m.winners.size === 0) outcomes.noWinner = (outcomes.noWinner ?? 0) + 1;
    if (m.finalized && m.winners.size > 0 && [...m.owner.keys()].some((id) => m.isLate(id) && !m.voided.has(id))) outcomes.finalizeSkippedLate = (outcomes.finalizeSkippedLate ?? 0) + 1;
    if (m.finalized && m.moment !== null && [...m.owner.keys()].some((id) => id < LATER_BASE && m.slotTime(id) === m.moment)) outcomes.exactHit = (outcomes.exactHit ?? 0) + 1;
    if (g.discrepancies.length === 0) clean++;
    for (const d of g.discrepancies) {
      const e = byKind.get(d.kind) ?? { count: 0, first: d, games: [] };
      e.count++;
      if (e.games.length < 10) e.games.push(g.seed);
      byKind.set(d.kind, e);
    }
    if (g.discrepancies.length) writeFileSync(join(OUT, `game-${seed}.json`), serializeGame(g));
    if (!QUIET || k % 50 === 0)
      console.log(`game ${seed} (${g.mode}): ${g.steps.length} steps, ${g.discrepancies.length} disc, ${m.finalized ? "finalized" : "open"} [${((Date.now() - t0) / 1000).toFixed(0)}s]`);
    writeSummary(); // after every game, so a killed run keeps its totals
  }
  const summary = writeSummary();
  console.log(JSON.stringify({ ...summary, discrepancies: summary.discrepancies.map((d) => `${d.count}× ${d.kind} (e.g. seed ${d.example.seed}): ${d.example.detail}`) }, null, 1));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
