import "./style.css";
import {
  type Address,
  type Chain,
  type EIP1193Provider,
  type Hash,
  type Hex,
  type PublicClient,
  type TransactionReceipt,
  formatEther,
  isAddress,
  parseEventLogs,
  parseEther,
  zeroHash,
  createPublicClient,
  createWalletClient,
  custom,
  defineChain,
  fallback,
  http,
} from "viem";
import { foundry, hoodi, mainnet, sepolia } from "viem/chains";
import { poolAbi } from "./abi";
import * as cfg from "./config";
import {
  type BlockLite,
  type Live,
  type Statics,
  type Ticket,
  type Trend,
  CrossingWatch,
  MULTICALL3,
  runStart,
  TicketIndex,
  blockRange,
  ethUsd,
  rawHeader,
  readLive,
  readStatics,
  readTicketFlags,
  trendFrom,
  votes,
} from "./chain";
import { explain } from "./errors";
import * as f from "./format";
import { type MarketOrder, type MyOrder, MarketIndex, SEAPORT, WETH, asComponents, asOrder, listingParams, offerParams, seaportAbi, stillFillable, wethAbi } from "./seaport";
import { type Mark, type Model as TunerModel, createTuner } from "./tuner";
import { createNames } from "./names";
import { createWheel } from "./wheel";
import { authorized, connect, discover, listen, rediscover, switchChain, walletConnect, wallets } from "./wallet";

// ------------------------------------------------------------------ clients

const CHAINS: Record<number, Chain> = { 1: mainnet, 11155111: sepolia, 560048: hoodi, 31337: foundry };
const chain =
  CHAINS[cfg.CHAIN_ID] ??
  defineChain({
    id: cfg.CHAIN_ID,
    name: `Chain ${cfg.CHAIN_ID}`,
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [cfg.RPC_URL] } },
  });
/** Each RPC in turn: a failure (down, rate limited, a range it won't serve) moves to the next.
 *  Public RPCs such as drpc reject batches of more than a few calls. */
const rpcs = (urls: string[]) => fallback(urls.map((u) => http(u, { batch: { batchSize: 3 }, retryCount: 1 })));
const client = createPublicClient({ chain, transport: rpcs(cfg.RPC_URLS), pollingInterval: cfg.POLL_MS }) as PublicClient;
const mainnetClient = (
  cfg.CHAIN_ID === 1 ? client : createPublicClient({ chain: mainnet, transport: rpcs(cfg.MAINNET_RPC_URLS), pollingInterval: cfg.POLL_MS })
) as PublicClient;
const explorer = cfg.EXPLORERS[cfg.CHAIN_ID];
const POOL = cfg.POOL;
const DAY = 86_400;
const MAINNET_THRESHOLD = 200_000_000n; // for the hero before the pool's own threshold has loaded

// ------------------------------------------------------------------ state

type Flags = { winner: boolean; claimed: boolean };
type Pick = number | "later" | null; // a beacon slot, the shared "not before" ticket, or nothing yet

const S = {
  statics: null as Statics | null,
  live: null as Live | null,
  usd: null as number | null,
  loadError: null as string | null,
  // Mainnet, always: the subject of the game.
  blocks: [] as BlockLite[],
  trend: null as Trend | null,
  // Wallet.
  account: null as Address | null,
  walletChain: null as number | null,
  provider: null as EIP1193Provider | null,
  walletKey: null as string | null, // which wallet (see wallet.ts), remembered for next time
  stopListening: null as (() => void) | null,
  walletModal: false,
  connecting: null as string | null, // the wallet whose prompt is open
  detecting: false,
  after: null as string | null, // an action (e.g. "buy") to carry on with once the wallet is connected and on the right chain
  // Settling.
  crossing: null as { number: bigint; timestamp: bigint } | null, // the earliest provable 200M block on chain, if any
  seed: 0n, // what the connected account seeded, refundable if nobody wins
  skew: 0, // seconds to add to this device's clock to get the chain's (0 unless it's clearly off)
  flags: new Map<bigint, Flags>(),
  blockTimes: new Map<bigint, number>(), // pool-chain block -> timestamp, for "3m ago"
  // UI.
  showAll: false,
  pick: null as Pick,
  cart: [] as number[], // slots picked to buy together in one transaction, earliest first
  pending: new Set<string>(), // one pending state, error and note per action
  errors: new Map<string, string>(),
  notes: new Map<string, string>(),
  names: new Map<string, string | null>(), // address -> its .gwei / .wei / .eth name (see names.ts)
  seenIds: null as Set<bigint> | null, // tickets already announced, for the "new guess" toast
  // The market: live Seaport listings (ETH) and offers (WETH) on our tickets.
  market: [] as MarketOrder[],
  myOrders: [] as MyOrder[], // every open order of yours, fillable now or not, so you can cancel it
  marketOk: false, // the last read of the market (and so of myOrders) succeeded
  seenOrders: null as Set<string> | null, // orders already announced
  form: null as "sell" | "offer" | null, // the trade form open under the dial
  tradeInput: "", // what's typed in it, kept across redraws
  late: [] as bigint[], // tickets bought at or after the proven crossing: they can't win
  lateSlots: [] as bigint[], // late slots still in the winner search: each costs finalize() gas
};

const index = POOL ? new TicketIndex(client, POOL, cfg.DEPLOY_BLOCK) : null;
const market = POOL ? new MarketIndex(client, POOL, cfg.DEPLOY_BLOCK) : null;
const $ = (id: string) => document.getElementById(id)!;
/** The time, by the chain's clock: this device's, corrected if it's clearly off (prices, deadlines). */
const nowS = () => Date.now() / 1000 + S.skew;
const now = () => BigInt(Math.floor(nowS()));
const dayOf = (ts: bigint | number) => Math.floor(Number(ts) / DAY) * DAY;
const plural = (n: number | bigint, one: string, many: string) => `${n.toLocaleString("en-US")} ${n == 1 ? one : many}`;

// ------------------------------------------------------------------ data: the pool

let indexReady = false; // the tuner waits for the guesses, so it opens in the right place
let refreshing: Promise<void> | null = null;
let refreshAfter: Promise<void> | null = null;

/** Reads the pool. A call made while a read runs (which may have started before the caller's
 *  transaction landed) gets one more read after it, and resolves when that one is done. */
function refresh(): Promise<void> {
  if (!refreshing) {
    refreshing = readPool().finally(() => (refreshing = null));
    return refreshing;
  }
  refreshAfter ??= refreshing.then(() => {
    refreshAfter = null;
    return refresh();
  });
  return refreshAfter;
}

let crossingWatch: CrossingWatch | null = null;
let lateFinal = false; // after finalization the late tickets are settled: read them once

/** A 200M block is on chain but nobody has proven it yet (or this very block is one). The contract
 *  still sells, but a ticket bought now is late: it can't win, and its money stays in the pot. */
function crossedUnproven(live: Live, st: Statics): boolean {
  return live.crossingTime === 0n && !live.finalized && (!!S.crossing || live.gasLimit >= st.threshold);
}

let scanning = false;
let scannedOnce = false; // a full scan of the provable window has completed at least once
let quickFound = false; // S.crossing came from quickCrossing, not (yet) from a full scan
let quickRunning = false;

/** This block is at 200M and nothing is known yet: the quick answer (where the current run of 200M
 *  blocks starts), so "Prove it" shows at once, even while a long first scan is still going. */
async function quickCrossing(live: Live, st: Statics) {
  if (quickRunning) return;
  quickRunning = true;
  try {
    const quick = await runStart(client, live.blockNumber, st.threshold, st.startTime, st.deadline);
    if (quick && (!S.crossing || quick.number < S.crossing.number)) {
      S.crossing = quick;
      quickFound = true;
      if (S.live && crossedUnproven(S.live, st)) S.live.salesOpen = false;
      render();
    }
  } catch {
    // The full scan will get there.
  } finally {
    quickRunning = false;
  }
}

/** The earliest provable 200M block (also one earlier than a proven one), for "Prove it", and to
 *  stop selling once one is on chain. A failed read keeps the last answer; the next block retries. */
async function scanCrossing(live: Live, st: Statics) {
  if (scanning) return;
  scanning = true;
  try {
    crossingWatch ??= new CrossingWatch(client, st.threshold, st.startTime, st.deadline);
    // After a proof only an earlier block can matter: don't read past it.
    const upTo = live.crossingTime !== 0n && live.crossingBlock > 0n ? live.crossingBlock - 1n : live.blockNumber;
    const scanned = await crossingWatch.scan(live.blockNumber, live.gasLimit, upTo);
    scannedOnce = true;
    // This scan may have started before the quick answer came in (and not seen its blocks yet):
    // keep that answer unless the scan found an earlier block. The next scan is the authority.
    let found = scanned;
    if (quickFound && S.crossing && (!scanned || S.crossing.number < scanned.number)) found = S.crossing;
    quickFound = false;
    const changed = found?.number !== S.crossing?.number;
    S.crossing = found;
    if (S.live && crossedUnproven(S.live, st)) S.live.salesOpen = false;
    if (changed) render();
  } catch {
    // Try again on the next block.
  } finally {
    scanning = false;
  }
}

async function readPool() {
  if (!POOL || !index) return;
  try {
    if (cfg.CHAIN_ID === 1 && cfg.DEPLOY_BLOCK === 0n) throw new Error("This page isn't set up yet: VITE_DEPLOY_BLOCK (the pool's deploy block) is missing.");
    S.statics ??= await readStatics(client, POOL);
    const st = S.statics;
    if (Number(st.genesisTime) !== cfg.BEACON_GENESIS || Number(st.slotSeconds) !== cfg.SLOT_SECONDS) {
      throw new Error("This page's slot times don't match the pool's. Check which chain the page is set up for.");
    }
    const asked = Date.now() / 1000;
    const live = await readLive(client, POOL);
    // A device clock that's clearly off would show the wrong price and deadlines: follow the chain's.
    const off = Number(live.blockTime) - asked;
    S.skew = Math.abs(off) > 60 ? off : 0;
    // Stop selling as soon as this block reaches 200M, before any other read can fail.
    if (crossedUnproven(live, st)) live.salesOpen = false;
    S.live = live;

    if (live.finalized) S.crossing = null;
    else {
      // (Past the deadline no block can count, so there's nothing to look for.)
      if (!S.crossing && live.gasLimit >= st.threshold && live.blockTime < st.deadline) void quickCrossing(live, st);
      void scanCrossing(live, st); // in the background: the first scan can take a while
    }

    await index.sync(live.blockNumber);
    indexReady = true;
    announceNewGuesses();
    if (market) {
      try {
        await market.sync(live.blockNumber);
        await market.check(live.blockTime, (id) => index.tickets.get(id)?.owner ?? null, { canMove: canMove(), show: tradable() }, S.account);
        S.market = market.live;
        S.myOrders = market.mine;
        S.marketOk = true;
        announceOrders();
      } catch {
        // The market is extra: if reading it fails, the game still works. Trades wait for a good
        // read (they rely on knowing your open orders); try again next time.
        S.marketOk = false;
      }
    }

    if (live.finalized) {
      S.flags = await readTicketFlags(client, POOL, mine().map((t) => t.id));
      S.seed = live.winnerCount === 0n && S.account ? await client.readContract({ address: POOL, abi: poolAbi, functionName: "seedOf", args: [S.account] }) : 0n;
    }

    // After a proof: which tickets were bought at or after the moment (they can't win), and the
    // late slots nobody has voided yet.
    if (live.crossingTime === 0n) {
      S.late = [];
      S.lateSlots = [];
    } else if (!lateFinal) {
      const lt = await lateTickets();
      if (lt) {
        S.late = lt.late;
        S.lateSlots = live.finalized ? [] : lt.slots;
        lateFinal = live.finalized;
      }
    }

    // Timestamps for the latest guesses ("3m ago").
    const missing = latest(6).map((t) => t.block).filter((b) => !S.blockTimes.has(b));
    await Promise.all(
      [...new Set(missing)].map(async (b) => S.blockTimes.set(b, Number((await client.getBlock({ blockNumber: b })).timestamp))),
    );
    S.loadError = null;
  } catch (e) {
    S.loadError = explain(e);
  } finally {
    render();
  }
}

// ------------------------------------------------------------------ data: mainnet blocks

let fetchingBlocks = false;

async function refreshBlocks(tip?: bigint) {
  if (fetchingBlocks) return;
  fetchingBlocks = true;
  try {
    const head = tip ?? (await mainnetClient.getBlockNumber({ cacheTime: 0 }));
    const have = S.blocks.at(-1)?.number;
    const from = have !== undefined && head - have < BigInt(cfg.STRIP_BLOCKS) ? have + 1n : head - BigInt(cfg.STRIP_BLOCKS) + 1n;
    if (from > head) return;
    const fresh = await blockRange(mainnetClient, from, head);
    S.blocks = [...S.blocks.filter((b) => b.number < from), ...fresh].slice(-cfg.STRIP_BLOCKS);
    S.trend = trendFrom(S.blocks, S.statics?.threshold ?? MAINNET_THRESHOLD);
    newBlockAt = Date.now();
    render();
  } catch {
    // Public RPC hiccup: keep what we have and try again on the next block.
  } finally {
    fetchingBlocks = false;
  }
}
let newBlockAt = 0;

async function refreshUsd() {
  S.usd = await ethUsd(mainnetClient, cfg.ETH_USD_FEED);
  render();
}

// ------------------------------------------------------------------ derived

function tickets(): Ticket[] {
  return index ? index.list() : [];
}

function mine(): Ticket[] {
  const a = S.account?.toLowerCase();
  return a ? tickets().filter((t) => t.owner.toLowerCase() === a) : [];
}

/** The most recently bought tickets (ids are slots now, so order by block). */
function latest(n: number): Ticket[] {
  return [...tickets()].sort((a, b) => (a.block !== b.block ? (a.block > b.block ? -1 : 1) : a.id > b.id ? -1 : 1)).slice(0, n);
}

function distance(t: Ticket): bigint | null {
  if (!S.live?.finalized) return null;
  const d = t.guess - S.live.target;
  return d < 0n ? -d : d;
}

/** After finalization: the tickets with the smallest distance. */
/** The winning tickets, as the pool found them at finalization. Not simply the closest guesses:
 *  a ticket bought after the 200M block can't win, however close it is. */
function closest(): Ticket[] {
  const live = S.live;
  if (!live?.finalized) return [];
  const LATER = 1n << 64n;
  return tickets().filter((t) =>
    t.id >= LATER
      ? live.laterWins && t.id - LATER <= live.laterCounted
      : (live.belowWins && t.id === live.winningSlotBelow) || (live.aboveWins && t.id === live.winningSlotAbove),
  );
}

function canClaim(t: Ticket): boolean {
  const live = S.live;
  const fl = S.flags.get(t.id);
  return !!live?.finalized && !!fl?.winner && !fl.claimed;
}

/** Earliest moment a new guess may name, with 10 minutes of slack for the transaction to land. */
function earliestGuess(): number {
  return Number(now() + S.statics!.minHorizon) + 600;
}

/** The chain's mark: the actual moment once proven, otherwise the estimate from the current climb. */
function chainMoment(): { ts: number; kind: "moment" | "estimate" } | null {
  const live = S.live;
  if (live?.finalized) return { ts: Number(live.target), kind: "moment" };
  if (live && live.crossingTime !== 0n) return { ts: Number(live.crossingTime), kind: "moment" };
  if (S.trend?.eta != null) return { ts: S.trend.eta, kind: "estimate" };
  return null;
}

/** Ticket price in ETH at unix time t, same formula as the contract (for the live meter and the curve). */
function priceAt(t: number): number {
  const st = S.statics!;
  const base = Number(st.basePrice) / 1e18;
  if (t <= Number(st.startTime)) return base;
  if (t >= Number(st.capTime)) return Number(st.maxPrice) / 1e18;
  return base * 2 ** ((t - Number(st.startTime)) / Number(st.doublingPeriod));
}

// ------------------------------------------------------------------ actions

/** `done` may be worked out from the receipt (what actually happened), and is shown as soon as it lands. */
async function run(key: string, done: string | ((receipt: TransactionReceipt) => string), send: (account: Address) => Promise<Hash>): Promise<TransactionReceipt | null> {
  if (S.pending.has(key) || !S.account) return null;
  const account = S.account;
  S.pending.add(key);
  S.errors.delete(key);
  S.notes.delete(key);
  try {
    render();
    const hash = await send(account);
    S.notes.set(key, "Submitted. Waiting for confirmation…");
    render();
    const receipt = await confirmed(hash);
    // A sped-up transaction lands under a new hash: link the one that landed.
    S.notes.set(key, `${typeof done === "function" ? done(receipt) : done} ${txLink(receipt.transactionHash)}`);
    await refresh();
    return receipt;
  } catch (e) {
    S.errors.set(key, explain(e));
    S.notes.delete(key);
    return null;
  } finally {
    S.pending.delete(key); // always release, even if the wallet request was rejected
    render();
  }
}

/** Waits for a transaction to land. Fails if it reverted, or if the wallet put a different
 *  transaction in its place: "Cancel" in a wallet sends 0 ETH to yourself with the same nonce, and
 *  viem then resolves with that (successful) receipt. A speed-up ("repriced") is the same call. */
async function confirmed(hash: Hash): Promise<TransactionReceipt> {
  const swap = { reason: null as string | null };
  // A long wait rather than viem's 3 minutes: giving up early would re-enable the button while the
  // transaction can still land.
  const receipt = await client.waitForTransactionReceipt({ hash, timeout: 30 * 60_000, onReplaced: (r) => (swap.reason = r.reason) });
  if (swap.reason === "cancelled") throw new Error("The transaction was cancelled in your wallet.");
  if (swap.reason === "replaced") throw new Error("Your wallet replaced the transaction with a different one.");
  if (receipt.status !== "success") throw new Error("The transaction reverted.");
  return receipt;
}

function walletClient(account: Address) {
  return createWalletClient({ account, chain, transport: custom(S.provider!) });
}

// Every ticket is a beacon slot: one block time, owned by one person. The tuner's needle picks one.
const slotTime = (slot: number) => cfg.BEACON_GENESIS + slot * cfg.SLOT_SECONDS;
const slotAt = (ts: number) => Math.ceil((ts - cfg.BEACON_GENESIS) / cfg.SLOT_SECONDS);

/** The slot under the needle, or null for the "not before" ticket / nothing yet. */
function pickedSlot(): number | null {
  return typeof S.pick === "number" ? S.pick : null;
}

function pickedGuess(): number | null {
  const st = S.statics;
  if (!st || S.pick === null) return null;
  return S.pick === "later" ? Number(st.deadline) : slotTime(S.pick);
}

/** Who owns a slot, if anyone (from the indexed Bought/Transfer events). */
function slotOwner(slot: number): Address | null {
  return index?.tickets.get(BigInt(slot))?.owner ?? null;
}

function nextFreeSlot(from: number): number {
  let s = from;
  while (slotOwner(s) && s < from + 10_000) s++;
  return s;
}

/** The tuner reports its needle: a slot, or past the deadline, the shared "not before" ticket. */
function onTune(t: number) {
  const st = S.statics;
  if (!st) return;
  const slot = Math.round((t - cfg.BEACON_GENESIS) / cfg.SLOT_SECONDS);
  const pick: Pick = t >= Number(st.deadline) || slotTime(slot) >= Number(st.deadline) ? "later" : slot;
  if (pick === S.pick) return;
  S.form = null;
  S.pick = pick;
  pickedAt = performance.now();
  S.errors.delete("buy");
  S.notes.delete("buy");
  renderPick();
}

let pickedAt = 0; // when the slot under the needle last changed

/** The buttons under the dial carry no slot: they act on the slot under the needle. That must not be
 *  one it's passing over: still gliding or coasting, or changed a moment ago (a jump lands on the
 *  next frame, and the thumbwheel coasts a detent at a time). */
function dialSettling(): boolean {
  return tuner.moving || wheel.moving || performance.now() - pickedAt < 400;
}

/** Tunes to the first slot at or after ts, or to the shared ticket for the deadline. */
function tuneTo(ts: number, glide = true) {
  const st = S.statics;
  if (!st || !Number.isFinite(ts)) return; // a date the field let through but no clock can show
  if (ts >= Number(st.deadline)) return tuner.later();
  tuner.set(slotTime(slotAt(ts)), glide);
}

/** Where the needle opens: a shared link's slot, the chain's estimate, the crowd's middle day, or a week in. */
function startSlot(): number {
  const st = S.statics!;
  const deadline = Number(st.deadline);
  const earliest = earliestGuess();
  if (S.cart.length) return S.cart[0];
  const linked = /#slot=(\d+)/.exec(location.hash);
  if (linked && slotTime(Number(linked[1])) < deadline) return Number(linked[1]);
  const cm = chainMoment();
  if (cm && (!S.live?.salesOpen || (cm.ts > earliest && cm.ts < deadline))) return slotAt(cm.ts);
  const guesses = tickets().map((t) => Number(t.guess)).filter((g) => g >= earliest && g < deadline).sort((a, b) => a - b);
  const day = guesses.length ? dayOf(guesses[Math.floor(guesses.length / 2)]) : dayOf(earliest + 7 * DAY);
  return nextFreeSlot(slotAt(Math.max(earliest, day + 12 * 3600 + 11)));
}

function shareLink(guess: number): string {
  const when = S.statics && guess === Number(S.statics.deadline) ? `not before ${f.day(guess)}` : f.utc(guess);
  const text = `wen 200M? My guess for Ethereum's gas limit: ${when}. Closest guess takes the pot.`;
  const url = `${location.origin}${location.pathname}${S.statics && guess !== Number(S.statics.deadline) ? `#slot=${slotAt(guess)}` : ""}`;
  return `<a href="https://x.com/intent/post?text=${encodeURIComponent(text)}&url=${encodeURIComponent(url)}" target="_blank" rel="noopener">Share your guess</a>`;
}

/** Checked again right before the wallet opens: a ticket bought once a 200M block is on chain
 *  can't win, and its money stays in the pot. */
/** Before a buy: the page must have looked through the provable window for a 200M block at least
 *  once (a fresh page may still be reading it). Waits up to a minute. */
async function crossingChecked(key: string): Promise<boolean> {
  for (let i = 0; !scannedOnce; i++) {
    if (i === 0) {
      S.notes.set(key, "Checking the chain for a 200M block first…");
      render();
    }
    if (i >= 240) {
      S.notes.delete(key);
      fail(key, "Couldn't finish checking the chain for a 200M block, so nothing was sent. Try again in a moment.");
      return false;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  if (S.notes.get(key)?.startsWith("Checking the chain")) S.notes.delete(key);
  return true;
}

function stillSelling(live: Live) {
  if (!scannedOnce) throw new Error("The page is still checking the chain for a 200M block. Try again in a moment.");
  if (crossedUnproven(live, S.statics!)) throw new Error("A 200M block is already on chain, so a ticket bought now can't win. Sales are closed.");
  if (!live.salesOpen) throw new Error("Ticket sales are closed.");
}

async function buy() {
  if (!S.live?.salesOpen) return void fail("buy", "Ticket sales are closed.");
  if (S.cart.length) return buyCart();
  // The button carries no slot (see renderPick): it buys whatever is under the needle.
  if (dialSettling()) return void fail("buy", "Wait for the dial to stop, then press Buy.");
  if (!(await crossingChecked("buy"))) return;
  const st = S.statics!;
  const picked = pickedGuess();
  const slot = pickedSlot();
  if (picked === null) return void fail("buy", "Pick a slot first.");
  if (S.pick !== "later" && picked < earliestGuess()) return void fail("buy", `Pick a slot after ${f.utc(earliestGuess())}.`);
  if (S.pick !== "later" && picked >= Number(st.deadline)) return void fail("buy", `That's past ${f.day(st.deadline)}. Pick “${notBefore()}” instead.`);
  if (slot !== null && slotOwner(slot)) return void fail("buy", "Someone already owns this slot.");
  await run("buy", `${slot !== null ? `Slot ${slot.toLocaleString("en-US")} is yours.` : "Ticket bought."} ${shareLink(picked)}.`, async (account) => {
    const live = await readLive(client, POOL!);
    stillSelling(live);
    const value = live.price + live.price / 100n; // 1% headroom; the contract refunds the rest
    if (slot === null) {
      const { request } = await client.simulateContract({ account, address: POOL!, abi: poolAbi, functionName: "buyLater", value });
      return walletClient(account).writeContract(request);
    }
    const { request } = await client.simulateContract({ account, address: POOL!, abi: poolAbi, functionName: "buy", args: [BigInt(slot)], value });
    return walletClient(account).writeContract(request);
  });
}

/** Every slot in the cart, in one transaction (all or nothing; the contract refunds any excess). */
async function buyCart() {
  if (!(await crossingChecked("buy"))) return;
  S.notes.delete("cart"); // an older note; pruning now says what this purchase dropped
  pruneCart();
  const slots = [...S.cart];
  if (!slots.length) return;
  const n = slots.length;
  // buyMany skips slots someone else bought first (and refunds them): say how many you got, from the
  // receipt itself (the ticket index may not have caught up yet, and the wallet may have switched
  // accounts meanwhile).
  const note = (receipt: TransactionReceipt) => {
    const bought = parseEventLogs({ abi: poolAbi, eventName: "Bought", logs: receipt.logs }).filter((l) => l.address.toLowerCase() === POOL!.toLowerCase());
    const got = bought.length;
    const share = got ? shareLink(Number(bought[0].args.guess)) : "";
    // Out of the cart as soon as it lands (not after the page re-reads the pool): only the slots
    // this transaction was for, so any added while it confirmed stay.
    S.notes.delete("cart");
    setCart(S.cart.filter((s) => !slots.includes(s)));
    return got < n ? `${got} of ${n} slots are yours. ${n - got === 1 ? "One was" : `${n - got} were`} taken first, and refunded. ${share}.` : `${plural(n, "slot is", "slots are")} yours. ${share}.`;
  };
  await run("buy", note, async (account) => {
    const live = await readLive(client, POOL!);
    stillSelling(live);
    const value = (live.price * BigInt(n) * 101n) / 100n; // 1% headroom
    const { request } = await client.simulateContract({ account, address: POOL!, abi: poolAbi, functionName: "buyMany", args: [slots.map(BigInt)], value });
    return walletClient(account).writeContract(request);
  });
}

/** Tickets bought at or after the proven 200M block (the pool skips them when it finalizes), and
 *  the late slots nobody has voided yet. */
/** Null if part of the read failed: a gap must not pass for "not late". */
async function lateTickets(): Promise<{ late: bigint[]; slots: bigint[] } | null> {
  const all = tickets();
  const at = S.live?.crossingBlock ?? 0n;
  if (!all.length || at === 0n) return { late: [], slots: [] };
  // Late means bought at or after the proven block's time. Block times only go up, so that's a
  // purchase in that block or later; the contract is asked only about the few just before it (a
  // local test chain can stamp neighbouring blocks with the same second).
  const sure = all.filter((t) => t.block >= at);
  const edge = all.filter((t) => t.block < at && t.block + 3n >= at);
  const lateSlots = (ids: bigint[]) => ids.filter((id) => id < 1n << 64n);
  const r = await client.multicall({
    multicallAddress: MULTICALL3,
    allowFailure: true,
    contracts: [
      ...edge.map((t) => ({ address: POOL!, abi: poolAbi, functionName: "isLate", args: [t.id] }) as const),
      ...lateSlots([...sure, ...edge].map((t) => t.id)).map((id) => ({ address: POOL!, abi: poolAbi, functionName: "voided", args: [id] }) as const),
    ],
  });
  if (r.some((x) => x.status !== "success")) return null;
  const late = [...sure.map((t) => t.id), ...edge.filter((_, i) => r[i].result === true).map((t) => t.id)];
  const voided = new Map(lateSlots([...sure, ...edge].map((t) => t.id)).map((id, i) => [id, r[edge.length + i].result === true]));
  return { late, slots: lateSlots(late).filter((id) => !voided.get(id)) };
}

// finalize() steps past each late slot above the moment, at ~3-6k gas apiece: a pile of thousands
// could push it past the 16.78M transaction cap. Voiding takes them out of the search first.
const LATE_SLOTS_WORTH_CLEARING = 1_000; // ~6.3M gas to walk at worst (one per word); finalize() also stops early when a closer guess sits below
const VOID_GAS_BUDGET = 12_000_000n; // under the 16.78M cap, with room for a wallet's padding

async function voidLate() {
  if (!S.lateSlots.length) return;
  await run("void", "Late tickets cleared.", async (account) => {
    // Size the batch from an estimate rather than a fixed count (gas prices for storage change
    // between forks): start big, halve until it fits the budget.
    let ids = S.lateSlots.slice(0, 2_000);
    for (;;) {
      const gas = await client
        .estimateContractGas({ account, address: POOL!, abi: poolAbi, functionName: "voidLate", args: [ids] })
        .catch(() => null);
      if ((gas !== null && gas <= VOID_GAS_BUDGET) || ids.length === 1) break;
      ids = ids.slice(0, Math.ceil(ids.length / 2));
    }
    const { request } = await client.simulateContract({ account, address: POOL!, abi: poolAbi, functionName: "voidLate", args: [ids] });
    return walletClient(account).writeContract(request);
  });
}

async function prove() {
  const c = S.crossing;
  if (!c) return;
  // Which block the pool recorded (normally the one shown; the current one if it fell back).
  const done = (receipt: TransactionReceipt) => {
    const ev = parseEventLogs({ abi: poolAbi, eventName: "CrossingProven", logs: receipt.logs })[0];
    return ev ? `Block ${ev.args.blockNumber} proven as the 200M block.` : "200M block proven.";
  };
  await run("prove", done, async (account) => {
    // The pool checks the header against the hash of a past block: the newest block isn't one yet.
    for (let i = 0; (await client.getBlockNumber({ cacheTime: 0 })) <= c.number; i++) {
      if (i === 15) throw new Error("That block is still the newest one. It can be proven from the next block on: try again in a few seconds.");
      S.notes.set("prove", "Waiting for the next block…");
      render();
      await new Promise((r) => setTimeout(r, 2_000));
    }
    let header: Hex | null = null;
    try {
      header = await rawHeader(client, c.number);
    } catch (e) {
      // A fork may add header fields this page can't rebuild yet. If the current block is at 200M
      // too, the pool can record that one instead (later than the first, but an earlier proof
      // can still replace it). Any other failure (the RPC, say) just fails.
      if (!(e instanceof Error && e.message.startsWith("Couldn't rebuild this block's header"))) throw e;
      const live = await readLive(client, POOL!);
      if (live.gasLimit < S.statics!.threshold) throw e;
      S.notes.set("prove", `Block ${c.number}'s header can't be rebuilt here, so the pool will record the block your transaction lands in instead (an earlier proof can still replace it).`);
      render();
    }
    if (!header) {
      const { request } = await client.simulateContract({ account, address: POOL!, abi: poolAbi, functionName: "proveCrossingNow" });
      return walletClient(account).writeContract(request);
    }
    const { request } = await client.simulateContract({ account, address: POOL!, abi: poolAbi, functionName: "proveCrossing", args: [header] });
    return walletClient(account).writeContract(request);
  });
}

/** Nobody won: give the connected account's seed back to it. */
async function refundSeed() {
  await run("refund-seed", "Your seed is back in your wallet.", async (account) => {
    const { request } = await client.simulateContract({ account, address: POOL!, abi: poolAbi, functionName: "refundSeed", args: [account] });
    return walletClient(account).writeContract(request);
  });
}

async function finalize() {
  await run("finalize", "Pool finalized.", async (account) => {
    const { request } = await client.simulateContract({ account, address: POOL!, abi: poolAbi, functionName: "finalize" });
    return walletClient(account).writeContract(request);
  });
}

async function withTicket(key: string, done: string, functionName: "claim", id: bigint) {
  await run(key, done, async (account) => {
    const { request } = await client.simulateContract({ account, address: POOL!, abi: poolAbi, functionName, args: [id] });
    return walletClient(account).writeContract(request);
  });
}

function fail(key: string, msg: string) {
  S.errors.set(key, msg);
  render();
}

// ------------------------------------------------------------------ wallet (the gwei-names flow)
// One button, top right: "connect" opens a modal listing the wallets found; once connected it shows
// the name or address, and opens the same modal with the account and Disconnect. Actions pressed
// before connecting open it too, then carry on. The wallet is remembered and restored silently.

const WALLET_KEY = "wen200m:wallet";
const remember = (key: string | null) => {
  try {
    if (key) localStorage.setItem(WALLET_KEY, key);
    else localStorage.removeItem(WALLET_KEY);
  } catch {}
};
const remembered = () => {
  try {
    return localStorage.getItem(WALLET_KEY);
  } catch {
    return null;
  }
};
// A phone wallet can't reach a local test chain, so WalletConnect is offered on mainnet only.
const withWc = cfg.CHAIN_ID === 1 && !!cfg.WALLETCONNECT_PROJECT_ID;
const wcOptions = () => ({
  projectId: cfg.WALLETCONNECT_PROJECT_ID,
  chainId: cfg.CHAIN_ID,
  rpcUrl: cfg.RPC_URL,
  name: "wen 200M?",
  description: "Guess when Ethereum's gas limit first hits 200M",
});
const modal = () => $("wallet-modal") as HTMLDialogElement;

function adopt(key: string, provider: EIP1193Provider, account: Address, chainId: number) {
  S.stopListening?.();
  if (S.account?.toLowerCase() !== account.toLowerCase()) S.form = null; // a form was for whoever was here before
  S.provider = provider;
  S.account = account;
  S.walletChain = chainId;
  S.walletKey = key;
  S.stopListening = listen(provider, {
    accounts: (a) => {
      if (!a[0] || !isAddress(a[0])) return disconnect();
      S.account = a[0];
      S.form = null; // a sell or offer form was for the previous account
      refresh();
    },
    chain: (id) => {
      S.walletChain = id;
      render();
    },
    // A phone wallet can end the session from its side. (A browser wallet's "disconnect" only means
    // it lost its own RPC, so it's ignored.)
    ...(key === "walletconnect" ? { disconnect: () => disconnect() } : {}),
  });
  remember(key);
}

async function openWalletModal() {
  S.walletModal = true;
  S.errors.delete("wallet");
  document.body.classList.add("modal-open");
  if (!modal().open) modal().showModal();
  renderWalletModal();
  if (!S.account && !wallets(false).length) {
    S.detecting = true;
    renderWalletModal();
    await rediscover();
    S.detecting = false;
    renderWalletModal();
  }
}

let connectSeq = 0; // a connection attempt the person has walked away from must not land later

/** `cancel`: the person closed it, so whatever they were about to do is off. */
function closeWalletModal(cancel = false) {
  if (cancel) {
    S.after = null;
    S.connecting = null; // a wallet prompt that never answers mustn't leave the list stuck
    connectSeq++;
  }
  S.walletModal = false;
  document.body.classList.remove("modal-open");
  if (modal().open) modal().close();
}

async function connectWith(key: string) {
  if (S.connecting) return;
  const w = wallets(withWc).find((x) => x.key === key);
  if (!w) return;
  S.connecting = key;
  S.errors.delete("wallet");
  renderWalletModal();
  const seq = ++connectSeq;
  try {
    if (S.walletKey === "walletconnect") await (S.provider as unknown as { disconnect?: () => Promise<void> })?.disconnect?.().catch(() => {});
    // WalletConnect shows its own QR code, which must not sit under this modal.
    if (!w.provider) closeWalletModal();
    const provider = w.provider ?? (await walletConnect(wcOptions()))!;
    const { account, chainId } = await connect(provider);
    if (seq !== connectSeq) return; // closed, or another wallet chosen, meanwhile
    adopt(key, provider, account, chainId);
    S.connecting = null;
    closeWalletModal();
    // An action waiting to carry on asks for the switch itself (once), so only ask here otherwise.
    if (chainId !== cfg.CHAIN_ID && !S.after) {
      try {
        await switchChain(provider, cfg.CHAIN_ID);
        S.walletChain = cfg.CHAIN_ID;
      } catch {} // stays connected: the wallet button says so, and the next action asks again
    }
    if (S.after) {
      await refresh(); // the action runs as this account: its tickets and orders first
      await carryOn();
    } else refresh();
  } catch (e) {
    if (seq !== connectSeq) return;
    S.connecting = null;
    const msg = explain(e);
    await openWalletModal();
    S.errors.set("wallet", msg);
    renderWalletModal();
  }
}

function disconnect() {
  S.stopListening?.();
  S.stopListening = null;
  if (S.walletKey === "walletconnect") void (S.provider as unknown as { disconnect?: () => Promise<void> })?.disconnect?.().catch(() => {});
  S.provider = null;
  S.account = null;
  S.walletChain = null;
  S.walletKey = null;
  remember(null);
  closeWalletModal(true);
  render();
  refresh();
}

/** Reconnects the wallet used last time, if it still shares an account with the site. No popup. */
async function restoreWallet() {
  const key = remembered();
  if (!key) return;
  try {
    let provider: EIP1193Provider | null = null;
    if (key === "walletconnect") provider = withWc ? await walletConnect(wcOptions(), true) : null;
    else {
      await rediscover(300);
      provider = wallets(false).find((w) => w.key === key)?.provider ?? null;
    }
    const got = provider && (await authorized(provider));
    if (!provider || !got) return remember(null);
    if (S.account) return; // connected by hand meanwhile
    adopt(key, provider, got.account, got.chainId);
    refresh();
  } catch {}
}

/** After connecting from an action's button: switch chain if needed, then do what was asked. */
async function carryOn() {
  const next = S.after;
  if (!next) return;
  try {
    if (S.walletChain !== cfg.CHAIN_ID) {
      await switchChain(S.provider!, cfg.CHAIN_ID);
      S.walletChain = cfg.CHAIN_ID;
    }
    S.after = null;
    await onClick(next);
  } catch (e) {
    S.after = null;
    fail(errorKey(next), explain(e));
  }
}

/** Where an action's error shows: trades under the dial (and in the market), the rest by their key. */
function errorKey(act: string): string {
  const verb = act.split(":")[0];
  if (verb === "buy") return "buy";
  if (["fill", "accept", "cancel", "cancel-all", "list", "offer"].includes(verb)) return "trade";
  return act;
}

/** An action pressed before connecting: the wallet modal, then the action. */
function startConnect(after: string | null) {
  S.after = after;
  if (after) S.errors.delete(errorKey(after));
  void openWalletModal();
}

async function onClick(act: string, el?: HTMLElement) {
  const [verb, arg] = act.split(":");
  switch (verb) {
    case "connect":
    case "wallet":
      return startConnect(null);
    case "wallet-close":
      return closeWalletModal(true);
    case "disconnect":
      return disconnect();
    case "ready": {
      // An action's button pressed before the wallet is ready: connect or switch first, then carry on.
      const after = el?.dataset.after ?? null;
      if (!S.account) return startConnect(after);
      S.after = after;
      return carryOn();
    }
    case "choose":
      return connectWith(arg);
    case "switch":
      try {
        await switchChain(S.provider!, cfg.CHAIN_ID);
        S.walletChain = cfg.CHAIN_ID;
        closeWalletModal();
        render();
      } catch (e) {
        S.errors.set("wallet", explain(e));
        renderWalletModal();
      }
      return;
    case "tune": {
      tuneTo(Number(arg));
      // From elsewhere on the page, bring the tuner into view.
      if (el && !el.closest("#tuner")) {
        const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
        $("tuner").scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "start" });
      }
      return;
    }
    case "slot":
      return tuner.set(slotTime(Number(arg)), true);
    case "cart-add": {
      // Add exactly the slot under the needle, not one it's passing over.
      if (dialSettling()) return fail("cart", "Wait for the dial to stop, then add.");
      const slot = pickedSlot();
      if (slot === null || slotOwner(slot)) return;
      S.notes.delete("cart");
      return setCart([...S.cart, slot]);
    }
    case "cart-del-here": {
      const slot = pickedSlot();
      return slot === null ? undefined : setCart(S.cart.filter((s) => s !== slot));
    }
    case "cart-del":
      return setCart(S.cart.filter((s) => s !== Number(arg)));
    case "form":
      S.form = S.form === arg ? null : (arg as "sell" | "offer");
      S.tradeInput = "";
      S.errors.delete("trade");
      renderPick();
      if (S.form) (document.getElementById("trade-amount") as HTMLInputElement | null)?.focus();
      return;
    case "fill":
      return fillListing(arg);
    case "accept":
      return acceptOffer(arg);
    case "cancel":
      return cancelOrder(arg);
    case "cancel-all":
      return cancelAll();
    case "refund-seed":
      return refundSeed();
    case "resolve":
      return $("resolve").scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
    case "list":
      return listForSale();
    case "offer":
      return makeOffer();
    case "cart-clear":
      S.notes.delete("cart");
      return setCart([]);
    case "buy":
      return buy();
    case "prove":
      return prove();
    case "finalize":
      return finalize();
    case "void":
      return voidLate();
    case "claim":
      return withTicket(`claim:${arg}`, "Claimed. The ETH is in your wallet.", "claim", BigInt(arg));
    case "copy":
      await navigator.clipboard.writeText(arg);
      S.notes.set("copy", arg);
      render();
      setTimeout(() => { S.notes.delete("copy"); render(); }, 1500);
      return;
    case "all":
      S.showAll = !S.showAll;
      return render();
    case "mine":
      return $("mine").scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
  }
}

// ------------------------------------------------------------------ rendering helpers

const money = (wei: bigint) => `<strong>${f.eth(wei)}</strong>${f.usd(wei, S.usd)}`;

function txLink(hash: Hash): string {
  return explorer ? `<a href="${explorer}/tx/${hash}" target="_blank" rel="noopener">View transaction</a>` : "";
}

function addr(a: string): string {
  const name = nameOf(a);
  const label = name ? f.esc(name) : f.short(a);
  return explorer ? `<a href="${explorer}/address/${a}" target="_blank" rel="noopener">${label}</a>` : label;
}

/** An address's name (.gwei, .wei or .eth), looked up on first sight; null until then, or if none. */
function nameOf(a: string): string | null {
  if (!S.names.has(a)) lookupName(a);
  return S.names.get(a) ?? null;
}

const lookupNames = createNames(cfg.MAINNET_RPC_URLS);
const nameQueue = new Set<string>();
function lookupName(a: string) {
  S.names.set(a, null);
  nameQueue.add(a);
  if (nameQueue.size === 1) {
    setTimeout(async () => {
      const batch = [...nameQueue];
      nameQueue.clear();
      await Promise.all(
        batch.map(async (x) => {
          try {
            S.names.set(x, await lookupNames(x as Address));
          } catch {
            setTimeout(() => S.names.delete(x), 60_000); // the RPC failed: try again later
          }
        }),
      );
      render();
    }, 300);
  }
}

/** The primary button for an action. It always names the action; without a wallet (or on the wrong
 *  chain) pressing it connects (or switches) first and then carries on, so "Connect wallet" lives only
 *  in the masthead. */
function action(key: string, label: string, busy: string, cls = "primary"): string {
  if (!S.account || S.walletChain !== cfg.CHAIN_ID) return `<button type="button" class="${cls}" data-act="ready" data-after="${key}">${label}</button>`;
  const pending = S.pending.has(key);
  return `<button type="button" class="${cls}" data-act="${key}" ${pending ? "disabled" : ""}>${pending ? `<span class="spinner"></span>${busy}` : label}</button>`;
}

function feedback(key: string): string {
  const err = S.errors.get(key);
  const note = S.notes.get(key);
  return `${err ? `<p class="error">${f.esc(err)}</p>` : ""}${note ? `<p class="note">${note}</p>` : ""}`;
}

function notBefore(): string {
  return S.statics ? `Not before ${f.day(S.statics.deadline)}` : "Not before the deadline";
}

/** "slot 16,293,599" for slot tickets, "not before" for the shared ones. */
function ticketName(t: Ticket): string {
  return t.id >= 1n << 64n ? "not before" : `slot ${t.id.toLocaleString("en-US")}`;
}

function guessLabel(t: Ticket): string {
  return S.statics && t.guess === S.statics.deadline ? notBefore() : f.utc(t.guess);
}

// ------------------------------------------------------------------ sections

function renderWallet() {
  const a = S.account;
  const wrong = !!a && S.walletChain !== cfg.CHAIN_ID;
  const label = !a ? "connect" : wrong ? "wrong network" : (nameOf(a) ?? f.short(a));
  setHTML("wallet", `<button type="button" class="wallet-btn${wrong ? " wrong" : ""}" data-act="wallet" aria-haspopup="dialog">${f.esc(label)}</button>`);
}

function renderWalletModal() {
  if (!S.walletModal) return;
  const a = S.account;
  const err = S.errors.get("wallet");
  let body: string;
  if (a) {
    const name = nameOf(a);
    const wrong = S.walletChain !== cfg.CHAIN_ID;
    body = `<div class="wm-card">
        <div class="wm-card-title">Connected${S.walletKey === "walletconnect" ? " via WalletConnect" : ""}</div>
        ${name ? `<div class="wm-name">${f.esc(name)}</div>` : ""}
        <div class="wm-addr">${f.esc(a)}</div>
      </div>
      ${wrong ? `<button type="button" class="wm-option wm-center" data-act="switch">Switch to ${f.esc(chain.name)}</button>` : ""}
      <button type="button" class="wm-option wm-center wm-disconnect" data-act="disconnect">Disconnect</button>`;
  } else {
    const ws = wallets(withWc);
    body = ws.length
      ? ws
          .map((w) => {
            const busy = S.connecting === w.key;
            const icon = w.info.icon ? `<img src="${f.esc(w.info.icon)}" alt="">` : w.emoji;
            return `<button type="button" class="wm-option${busy ? " busy" : ""}" data-act="choose:${f.esc(w.key)}" ${S.connecting ? "disabled" : ""}>
              <span class="wm-icon" aria-hidden="true">${icon}</span><span class="wm-label">${f.esc(w.info.name)}</span>${busy ? `<span class="wm-status"><span class="spinner"></span>Check your wallet</span>` : ""}
            </button>`;
          })
          .join("")
      : `<p class="wm-empty">${S.detecting ? "Detecting wallets…" : `No wallet found. Install a browser wallet${withWc ? " or use WalletConnect" : ""}, then reload.`}</p>`;
  }
  setHTML(
    "wallet-modal",
    `<div class="wm">
      <div class="wm-head"><h2 id="wm-title">${a ? "Wallet" : "Connect wallet"}</h2><button type="button" class="wm-close" data-act="wallet-close" aria-label="Close">&times;</button></div>
      ${body}${err ? `<p class="error">${f.esc(err)}</p>` : ""}
    </div>`,
  );
}

/** "60M" while validators jostle around a target (59.94M is noise); one decimal once it really climbs. */
function limitLabel(gl: bigint): string {
  return S.trend?.climbing ? f.gas(gl) : `${Math.round(Number(gl) / 1e6)}M`;
}

/** The headline carries the live limit: "Ethereum's gas limit is 60M." */
function renderHero() {
  const last = S.blocks.at(-1);
  if (last) $("cur").textContent = limitLabel(last.gasLimit);
}

function renderStrip() {
  const blocks = S.blocks;
  if (!blocks.length) return;
  // The only thing that moves the limit: each block's proposer votes it up, down, or holds it,
  // by at most 1/1024. Up votes rise above the line in red, down votes hang below it.
  const bars = blocks.slice(1).map((b, k) => {
    const prev = blocks[k];
    const step = Number(prev.gasLimit) / 1024;
    const delta = Number(b.gasLimit) - Number(prev.gasLimit);
    const size = Math.min(1, Math.abs(delta) / step);
    const kind = delta > 0 ? "up" : delta < 0 ? "down" : "hold";
    const isNew = k === blocks.length - 2 && Date.now() - newBlockAt < 2000;
    const title = `Block ${b.number.toLocaleString("en-US")}: ${kind === "hold" ? "held" : `voted ${kind}`}, ${f.gas(b.gasLimit)}`;
    return `<i class="${kind}${isNew ? " new" : ""}" style="--s:${(kind === "hold" ? 0 : Math.max(0.18, size)).toFixed(3)}" title="${title}"></i>`;
  });
  $("strip").innerHTML = bars.join("");
  const v = votes(blocks);
  const last = blocks.at(-1)!;
  $("strip-left").innerHTML = `<span class="pulse${Date.now() - newBlockAt < 2000 ? " on" : ""}"></span>Validator votes, last ${v.total} blocks: ${v.up} up, ${v.down} down`;
  $("strip-right").textContent = S.trend?.climbing
    ? `Climbing: ${v.up} of the last ${v.total} voted it up`
    : `Holding at ${limitLabel(last.gasLimit)}, block ${last.number.toLocaleString("en-US")}`;
}

// The stakes, drawn like the hero: what a ticket costs now ──×N──▶ what the closest guess takes.
let potShown: bigint | null = null; // the pot as last drawn, so a new ticket counts it up
let counting = 0;

function renderTally() {
  const st = S.statics;
  const live = S.live;
  const el = $("tally");
  if (!st || !live) {
    el.innerHTML = !POOL
      ? `<p>No pool configured. Set <code>VITE_POOL_ADDRESS</code> (see <code>frontend/.env.example</code>).</p>`
      : S.loadError ? `<p class="error">${f.esc(S.loadError)}</p>` : "";
    return;
  }
  if (!document.getElementById("s-pot")) {
    el.innerHTML = `
      <span class="s-big s-ticket" id="s-ticket"><span data-live="usd"></span><span class="s-name">ticket</span></span>
      <span class="s-path" aria-hidden="true"><span class="s-label"><b class="s-mult" id="s-mult"></b><span class="s-if">to win</span></span></span>
      <span class="s-big s-pot" id="s-pot"></span>
      <span class="s-tag s-ticket-tag">ticket</span>
      <span class="s-tag s-pot-tag">pot</span>
      <span class="s-sub s-ticket-sub"><span id="s-ticket-eth"></span></span>
      <span class="s-sub s-pot-sub" id="s-pot-sub"></span>
      <span class="s-gain" id="s-gain" hidden></span>`;
  }
  const n = live.ticketsSold;
  const rule = n === 0n ? "Closest guess takes the pot." : n === 1n ? "One guess so far. Closest takes the pot." : `Closest of ${n.toLocaleString("en-US")} guesses takes the pot.`;
  // Recent activity, when there is some: tap it to see that guess on the dial.
  const last = latest(1)[0];
  const at = last ? S.blockTimes.get(last.block) : undefined;
  const fresh = at !== undefined && nowS() - at < DAY;
  setHTML("lede", fresh ? `${rule} <button type="button" class="text lede-latest" data-act="tune:${last!.guess}">Last guess ${f.ago(nowS() - at!)}</button>` : rule);

  if (potShown !== null && live.pot > potShown) countUp(potShown, live.pot);
  else if (!counting) drawPot(Number(live.pot) / 1e18);
  potShown = live.pot;
  $("s-pot-sub").innerHTML = S.usd === null ? "" : `${f.ethNum(live.pot)} ETH`;

  // Your position: how much of what's left of the season your slots cover.
  const yours = mine();
  const youEl = $("you-line");
  youEl.hidden = !yours.length;
  if (yours.length) {
    const ws = myWindows();
    const covered = ws.reduce((n, w) => n + w.len, 0);
    const left = Math.max(1, Number(st.deadline) - nowS());
    const pct = Math.round((covered / left) * 100);
    setHTML("you-line", `<button type="button" class="you-btn" data-act="mine">You hold ${plural(yours.length, "slot", "slots")}: <strong>${f.duration(covered)}</strong> of windows, ${pct < 1 ? "under 1" : pct}% of what's left of the season.</button>`);
  }
  tickMeters();
  fitStakes();
}

function drawPot(eth: number) {
  $("s-pot").innerHTML = `${S.usd === null ? `${eth.toLocaleString("en-US", { maximumFractionDigits: eth >= 1 ? 2 : 4 })}<span class="unit">ETH</span>` : f.dollarsOf(eth, S.usd)}<span class="s-name">pot</span>`;
}

/** A new ticket: the pot counts up to its new size, and what it added floats off it. */
function countUp(from: bigint, to: bigint) {
  const a = Number(from) / 1e18;
  const b = Number(to) / 1e18;
  const gain = $("s-gain");
  gain.textContent = `+${S.usd === null ? `${f.ethNum(to - from)} ETH` : f.dollarsOf(b - a, S.usd)}`;
  gain.hidden = false;
  gain.classList.remove("show");
  void gain.offsetWidth;
  gain.classList.add("show");
  window.setTimeout(() => (gain.hidden = true), 2600);
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return drawPot(b);
  cancelAnimationFrame(counting);
  const t0 = performance.now();
  const step = (t: number) => {
    const k = Math.min(1, (t - t0) / 1100);
    drawPot(a + (b - a) * (1 - (1 - k) ** 3));
    counting = k < 1 ? requestAnimationFrame(step) : 0;
    if (!counting) fitStakes();
  };
  counting = requestAnimationFrame(step);
}

/** Shrinks the stakes line if a big pot would overflow it (like the hero's fit). */
let stakesChars = "";
let stakesWatch: ResizeObserver | null = null;
function fitStakes(force = false) {
  const el = document.getElementById("tally");
  const pot = document.getElementById("s-pot");
  const ticket = document.getElementById("s-ticket");
  if (!el || !pot || !ticket) return;
  // The ticket's live decimals are filled in by an animation frame, between renders: refit when
  // either number changes size (the key below stops this from looping).
  if (!stakesWatch) {
    stakesWatch = new ResizeObserver(() => fitStakes());
    stakesWatch.observe(ticket);
    stakesWatch.observe(pot);
  }
  // The ticket's live decimals change every frame but keep their length; in ETH (no dollar price
  // yet) the ticket is the wide part, so its length counts too.
  const chars = `${pot.textContent}|${ticket.textContent?.length}|${el.clientWidth}`;
  if (!force && chars === stakesChars) return;
  stakesChars = chars;
  let fit = 1;
  el.style.setProperty("--fit", "1");
  // Gaps and the arrow don't scale with the type, so measure again after each shrink.
  for (let i = 0; i < 3; i++) {
    const over = el.scrollWidth / Math.max(1, el.clientWidth);
    if (over <= 1) break;
    fit = Math.max(0.4, (fit * 0.98) / over);
    el.style.setProperty("--fit", String(fit));
  }
}

/** "Ticket price doubles every week: $1.69 by Dec 6", or where it stops once the climb is about to end. */
function climbLine(): string {
  const st = S.statics!;
  const tNow = nowS();
  const cap = Number(st.capTime);
  const money = (eth: number) => (S.usd === null ? `${eth.toPrecision(3)} ETH` : f.dollarsOf(eth, S.usd));
  const short = (t: number) => f.day(t).replace(/, \d{4}$/, "");
  if (tNow >= cap) return "";
  if (tNow + 7 * DAY >= cap) return `<b class="s-climb">Ticket price stops rising at ${money(priceAt(cap))} on ${short(cap)}</b>`;
  const every = st.doublingPeriod === 7n * 86_400n ? "every week" : `every ${f.duration(st.doublingPeriod)}`;
  const at = tNow + Number(st.doublingPeriod);
  return `<b class="s-climb">Ticket price doubles ${every}: ${money(priceAt(at))} by ${short(at)}</b>`;
}

/** The ticket price, live to six significant digits: the trailing digits tick up as you watch. */
function meter(): string {
  if (!S.statics) return "";
  const s = priceAt(nowS()).toPrecision(5);
  return `${s.slice(0, -2)}<span class="tick">${s.slice(-2)}</span>`;
}

/** The ticket price in dollars, ticking with the meter. */
function meterUsd(): string {
  return S.statics ? f.dollarsOf(priceAt(nowS()), S.usd) : "";
}

function renderNews() {
  const st = S.statics;
  const live = S.live;
  let news = "";
  if (st && live) {
    const t = now();
    if (live.finalized) {
      news = live.crossingTime !== 0n && live.crossingTime < st.deadline ? `Hit 200M at ${f.utc(live.target)}.` : `No 200M before ${f.day(st.deadline)}.`;
    } else if (live.crossingTime !== 0n) {
      news = `Hit 200M at ${f.utc(live.crossingTime)}. Final in ${f.duration(live.finalizeAt - t)}.`;
    } else if (S.crossing || live.gasLimit >= st.threshold) {
      // Up top, where everyone sees it: the proof settles the moment, and open orders can still fill until then.
      const at = S.crossing ? `at ${f.utc(S.crossing.timestamp)}` : "in the latest block";
      news = `Hit 200M ${at}. Waiting for someone to prove it. <button type="button" class="text" data-act="resolve">Prove it</button>${S.myOrders.length ? ` Cancel your open orders in the market first: until the proof, they can still be filled.` : ""}`;
    }
  }
  if (!news && S.trend?.eta != null && S.blocks.at(-1)!.gasLimit < MAINNET_THRESHOLD) news = `Climbing. At this pace, 200M around ${f.utc(S.trend.eta)}.`;
  setHTML("news", news);
  $("news").hidden = !news;
}

// ------------------------------------------------------------------ territory: who wins when

/** Guesses grouped by time ("not before" tickets share one), earliest first. */
type Stake = { at: number; tickets: Ticket[] };
function stakes(): Stake[] {
  // Once the moment is proven, a ticket bought at or after it can't win: it holds no window.
  const late = new Set(S.late);
  const by = new Map<number, Ticket[]>();
  for (const t of tickets()) {
    if (late.has(t.id)) continue;
    const g = Number(t.guess);
    if (!by.has(g)) by.set(g, []);
    by.get(g)!.push(t);
  }
  return [...by.entries()].sort((a, b) => a[0] - b[0]).map(([at, ts]) => ({ at, tickets: ts }));
}

/** Your windows: runs of your own guesses with no one else's between them count as one window. */
type MyWindow = { first: number; last: number; count: number; from: number | null; to: number | null; len: number };
function myWindows(): MyWindow[] {
  const me = S.account?.toLowerCase();
  if (!me || !S.statics) return [];
  const list = stakes();
  const mineAt = (i: number) => list[i].tickets.some((t) => t.owner.toLowerCase() === me);
  const now = nowS();
  const end = Number(S.statics.deadline);
  const out: MyWindow[] = [];
  for (let i = 0; i < list.length; i++) {
    if (!mineAt(i)) continue;
    let j = i;
    while (j + 1 < list.length && mineAt(j + 1)) j++;
    const from = i > 0 ? (list[i - 1].at + list[i].at) / 2 : null;
    const to = j < list.length - 1 ? (list[j].at + list[j + 1].at) / 2 : null;
    const count = list.slice(i, j + 1).reduce((n, st) => n + st.tickets.filter((t) => t.owner.toLowerCase() === me).length, 0);
    out.push({ first: list[i].at, last: list[j].at, count, from, to, len: Math.max(0, Math.min(to ?? end, end) - Math.max(from ?? now, now)) });
    i = j;
  }
  return out;
}

/** One ticket's own window: from halfway to the guess before it to halfway to the next one, of
 *  what's left of the season. */
function ticketWindow(g: number, list: Stake[]): MyWindow {
  const { from, to } = stretchFor(g, list);
  const now = nowS();
  const end = Number(S.statics!.deadline);
  return { first: g, last: g, count: 1, from, to, len: Math.max(0, Math.min(to ?? end, end) - Math.max(from ?? now, now)) };
}

/** With closest-guess-wins, a guess at `at` wins everything closer to it than to its neighbours. */
function stretchFor(at: number, list: Stake[]): { from: number | null; to: number | null } {
  let prev: number | null = null;
  let next: number | null = null;
  for (const st of list) {
    if (st.at < at) prev = st.at;
    else if (st.at > at) { next = st.at; break; }
  }
  return { from: prev === null ? null : (prev + at) / 2, to: next === null ? null : (at + next) / 2 };
}

const SHORT = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const HM = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

/** A guess's window in words: "between 12:00 and 15:36 UTC on Feb 26", "any time before Jan 28, 14:00 UTC". */
function windowText(from: number | null, to: number | null): string {
  const at = (t: number) => SHORT.format(new Date(t * 1000));
  if (from === null && to === null) return "whenever it lands";
  if (from === null) return `any time before ${at(to!)} UTC`;
  if (to === null) return `any time after ${at(from)} UTC`;
  if (dayOf(from) === dayOf(to)) return `between ${HM.format(new Date(from * 1000))} and ${HM.format(new Date(to * 1000))} UTC on ${f.day(from).replace(/, \d{4}$/, "")}`;
  return `between ${at(from)} and ${at(to)} UTC`;
}

function ownersLabel(ts: Ticket[]): string {
  const me = S.account?.toLowerCase();
  if (ts.some((t) => t.owner.toLowerCase() === me)) return ts.length > 1 ? `You and ${ts.length - 1} more` : "You";
  return ts.length > 1 ? `${ts.length} “not before” tickets` : addr(ts[0].owner);
}

function announceNewGuesses() {
  const all = tickets();
  const ids = new Set(all.map((t) => t.id));
  if (S.seenIds) {
    const fresh = all.filter((t) => !S.seenIds!.has(t.id));
    const last = fresh.at(-1);
    if (last) {
      const mine = S.account && last.owner.toLowerCase() === S.account.toLowerCase();
      toast(mine ? `Your slot is in: <strong>${guessLabel(last)}</strong>` : `New guess: <strong>${guessLabel(last)}</strong> by ${f.short(last.owner)}`, `tune:${last.guess}`);
    }
  }
  S.seenIds = ids;
}

let toastTimer = 0;
function toast(html: string, act?: string) {
  const el = $("toast");
  el.innerHTML = html;
  if (act) el.dataset.act = act;
  else delete el.dataset.act;
  el.hidden = false;
  el.classList.remove("show");
  void el.offsetWidth; // restart the entrance
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (el.hidden = true), 5000);
}

// ------------------------------------------------------------------ the tuner

let tunerModel: TunerModel | null = null;

function buildTunerModel(): TunerModel | null {
  const st = S.statics;
  const live = S.live;
  if (!st || !live) return null;
  const me = S.account?.toLowerCase();
  const deadline = Number(st.deadline);
  const marks: Mark[] = stakes().map((s) => {
    const mine = !!me && s.tickets.some((t) => t.owner.toLowerCase() === me);
    const owner = s.tickets[0].owner;
    const who = s.at === deadline ? `${s.tickets.length} not before` : mine ? "you" : nameOf(owner) ?? f.short(owner);
    const listed = s.at === deadline ? undefined : listingOf(s.tickets[0].id);
    return { at: s.at, who, mine, n: s.tickets.length, sale: listed ? usdOrEth(listed.price) : undefined };
  });
  const from = Math.max(nowS(), Number(st.startTime));
  return {
    marks,
    from,
    earliest: live.salesOpen ? earliestGuess() : from,
    deadline,
    chain: chainMoment(),
    genesis: cfg.BEACON_GENESIS,
    slotSeconds: cfg.SLOT_SECONDS,
    open: live.salesOpen,
    cart: S.cart.map(slotTime),
  };
}

function renderTuner() {
  const el = $("tuner");
  el.hidden = !S.statics || !S.live || !indexReady;
  if (el.hidden) return;
  tunerModel = buildTunerModel();
  if (!tuner.ready) {
    // Open with one sweep from the earliest slot to the starting one: it shows what the dial does.
    tuner.set(tunerModel!.earliest);
    tuner.set(slotTime(startSlot()), true);
  } else tuner.redraw();

  // During the climb: whose stretch the projected moment falls in.
  const cm = chainMoment();
  const list = stakes();
  let hint = "Drag the dial. The closest guess wins, so each guess has a window: the time closer to it than to any other guess.";
  if (cm && list.length) {
    const near = list.reduce((a, b) => (Math.abs(b.at - cm.ts) < Math.abs(a.at - cm.ts) ? b : a));
    hint = `${cm.kind === "moment" ? "The moment falls" : "At the current pace, 200M lands"} in <strong>${ownersLabel(near.tickets)}</strong>’s window.`;
  }
  setHTML("tuner-hint", hint);
  renderPick();
}

const shown = new Map<string, string>();
/** Sets innerHTML only when it changed, so buttons under the pointer survive a redraw. */
function setHTML(id: string, html: string) {
  if (shown.get(id) === html) return;
  shown.set(id, html);
  $(id).innerHTML = html;
}

const isFocused = (id: string) => document.activeElement === document.getElementById(id);

/** Everything under the dial: the moment, what it would win, the price and the button. Runs on every move. */
function renderPick() {
  const st = S.statics;
  const live = S.live;
  if (!st || !live || S.pick === null) return;
  const later = S.pick === "later";
  const slot = pickedSlot();
  const g = pickedGuess()!;
  const deadline = Number(st.deadline);

  // The readout.
  setHTML("ro-date-text", later ? f.esc(notBefore()) : f.day(g));
  setHTML("ro-time-text", later ? "" : f.clock(g));
  $("ro-time-wrap").hidden = later;
  $("ro-slot-wrap").hidden = later;
  if (!isFocused("ro-date")) {
    const day = $("ro-date") as HTMLInputElement;
    day.value = new Date(g * 1000).toISOString().slice(0, 10);
    day.min = new Date(Number(st.startTime) * 1000).toISOString().slice(0, 10);
    day.max = new Date(deadline * 1000).toISOString().slice(0, 10);
  }
  if (!isFocused("ballot-time")) ($("ballot-time") as HTMLInputElement).value = f.clock(g);
  if (!isFocused("ballot-slot") && slot !== null) ($("ballot-slot") as HTMLInputElement).value = String(slot);
  const said = later ? notBefore() : f.utc(g);
  wheel.describe(slot ?? 0, said);
  $("dial").setAttribute("aria-valuetext", said);

  // What it would win, given everyone else's guesses.
  const list = stakes();
  const owner = slot !== null ? slotOwner(slot) : null;
  let stake: string;
  if (!live.salesOpen && !owner) {
    stake = `<span class="stake-len">Closed</span><span class="stake-sub">Ticket sales are over.</span>`;
  } else if (later) {
    const { from } = stretchFor(deadline, list);
    const others = list.find((s) => s.at === deadline)?.tickets.length ?? 0;
    const len = from === null ? "" : `${f.duration(deadline - from)}+`;
    stake = `<span class="stake-len">${len || "All"}<span class="stake-unit">window</span></span><span class="stake-sub">${from === null ? "Yours wherever it lands" : `Yours if 200M lands after ${SHORT.format(new Date(from * 1000))} UTC`}, or not at all. Shared with ${others ? plural(others, "other ticket", "other tickets") : "anyone else who picks it"}.</span>`;
  } else {
    const { from, to } = stretchFor(g, list);
    const a = Math.max(from ?? nowS(), nowS()); // what's left of it: time already gone can't win
    const len = to === null ? `${f.duration(deadline - a)}+` : f.duration(to - a);
    if (owner) {
      const me = S.account && owner.toLowerCase() === S.account.toLowerCase();
      const next = nextFreeSlot(slot! + 1);
      const listing = listingOf(BigInt(slot!));
      const offer = bestOfferOf(BigInt(slot!));
      const offerLine = offer ? ` Best offer: <strong>${moneyText(offer.price, "WETH")}</strong> from ${isMe(offer.maker) ? "you" : addrWithName(offer.maker)}.` : "";
      stake = me
        ? (() => {
            const w = myWindows().find((x) => g >= x.first && g <= x.last);
            const many = w && w.count > 1 ? `With your ${w.count} slots here, your` : "Your";
            const listed = listing ? ` Listed for <strong>${moneyText(listing.price)}</strong>.` : "";
            return `<span class="stake-len">Yours</span><span class="stake-sub">${many} window is ${f.duration(w?.len ?? 0)}: you win if 200M lands ${windowText(w?.from ?? from, w?.to ?? to)}.${listed}${offerLine}</span>`;
          })()
        : listing
          ? `<span class="stake-len sale">For sale</span><span class="stake-sub">${addrWithName(owner)} sells it for <strong>${moneyText(listing.price)}</strong>. Its window: ${len}, ${windowText(from, to)}.${offerLine}</span>`
          : `<span class="stake-len taken">Taken</span><span class="stake-sub">${addrWithName(owner)} owns it, with a ${len} window.${offerLine} <button type="button" class="text" data-act="slot:${next}">Take ${f.clock(slotTime(next))} instead</button></span>`;
    } else if (S.cart.length) {
      // A cart: what all your slots win together, and what this one adds.
      const n = S.cart.length;
      const inCart = S.cart.includes(slot!);
      const total = cartCoverage(null);
      const prize = Number(live.pot) / 1e18 + n * priceAt(nowS());
      const prizeText = S.usd === null ? `${prize.toLocaleString("en-US", { maximumFractionDigits: 4 })} ETH` : f.dollarsOf(prize, S.usd);
      const adds = inCart ? "This one is in your cart." : `This one would add <strong>${f.duration(cartCoverage(g) - total)}</strong> to that.`;
      const wins = n === 1 ? `Your slot wins <strong>${prizeText}</strong> if 200M lands in its window.` : `Your ${n} slots win <strong>${prizeText}</strong> if 200M lands in any of their windows.`;
      stake = `<span class="stake-len">${f.duration(total)}<span class="stake-unit">${n === 1 ? "window" : "of windows"}</span></span><span class="stake-sub">${wins} ${adds}</span>`;
    } else {
      const prize = Number(live.pot) / 1e18 + priceAt(nowS()); // your ticket joins the pot
      const prizeText = S.usd === null ? `${prize.toLocaleString("en-US", { maximumFractionDigits: 4 })} ETH` : f.dollarsOf(prize, S.usd);
      stake = `<span class="stake-len">${len}<span class="stake-unit">window</span></span><span class="stake-sub">You win <strong>${prizeText}</strong> if 200M lands ${windowText(from, to)}.</span>`;
    }
  }
  setHTML("stake", stake);

  // The price and the buttons. With a cart, Buy takes every slot in it, in one transaction.
  const n = S.cart.length;
  const inCart = slot !== null && S.cart.includes(slot);
  const add = !live.salesOpen || later || owner || slot === null
    ? ""
    : inCart
      ? `<button type="button" class="secondary" data-act="cart-del-here">Remove</button>`
      : `<button type="button" class="secondary" data-act="cart-add" ${n >= CART_MAX ? "disabled" : ""}>+ Add</button>`;
  // (No slot number in these buttons: while the dial moves they must not be rebuilt every frame, or a tap
  // that lands between two rebuilds is lost. The click reads the slot under the needle instead.)
  const buyLabel = n ? `Buy ${plural(n, "slot", "slots")}` : later ? "Buy ticket" : "Buy this slot";
  let buttons: string;
  let tradePrice = "";
  if (owner && !n) {
    // Someone's slot (or yours): the market, through Seaport.
    const t = trade(BigInt(slot!), owner);
    buttons = t.buttons;
    tradePrice = t.price;
  } else {
    buttons = `${add}${!live.salesOpen ? "" : action("buy", buyLabel, "Buying…")}`;
  }
  setHTML("ballot-action", buttons);
  $("ballot-price").hidden = !live.salesOpen || (!!owner && !n);
  setHTML("trade-price", tradePrice);
  setHTML("trade-form", owner && !n ? tradeForm() : "");
  setHTML("cart", cartChips());
  setHTML("ballot-feedback", feedback("cart") + feedback("buy") + feedback("trade"));
  setHTML("bb-when", n ? plural(n, "slot", "slots") : later ? f.esc(notBefore()) : `${f.day(g).replace(/, \d{4}$/, "")}, ${f.clock(g)} <span>UTC</span>`);
  setHTML("bb-action", owner && !n ? buttons : !live.salesOpen ? "" : action("buy", buyLabel, "Buying…"));
  tickMeters();
}

// ------------------------------------------------------------------ the market (Seaport)

/** Whether tickets can trade on a marketplace now. The pool's transfer rule: free before the result
 *  is known, frozen from the first proof (or the deadline) until finalization. After it only an
 *  unclaimed winner moves, and only by its owner's own hand, so no marketplace order fills. */
function canMove(): boolean {
  const live = S.live;
  const st = S.statics;
  if (!live || !st || live.finalized) return false;
  return live.crossingTime === 0n && live.blockTime < st.deadline;
}

/** Whether this page offers trading: as long as the pool allows it, except once a 200M block is on
 *  chain but not yet proven. Then the result is all but known and a sale is a trap for the buyer,
 *  so trading pauses here (your own orders stay listed, to cancel). */
function tradable(): boolean {
  return canMove() && !crossedUnproven(S.live!, S.statics!);
}

/** The cheapest live listing of a ticket. */
function listingOf(id: bigint): MarketOrder | undefined {
  return S.market.filter((o) => o.kind === "listing" && o.tokenId === id).sort((a, b) => (a.price < b.price ? -1 : 1))[0];
}

/** The highest live offer on a ticket. */
function bestOfferOf(id: bigint): MarketOrder | undefined {
  return S.market.filter((o) => o.kind === "offer" && o.tokenId === id).sort((a, b) => (a.price > b.price ? -1 : 1))[0];
}

const isMe = (a: string) => !!S.account && a.toLowerCase() === S.account.toLowerCase();

/** "$16", or "0.01 ETH" without a dollar price. */
function usdOrEth(wei: bigint, unit = "ETH"): string {
  return S.usd === null ? `${f.ethNum(wei)} ${unit}` : f.dollarsOf(Number(formatEther(wei)), S.usd);
}

/** Where money is involved, a name (.gwei / .wei / .eth) comes with the address, so a look-alike
 *  name can't stand in for someone on its own. */
function nameAndAddr(a: string): string {
  const name = nameOf(a);
  return name ? `${name} (${f.short(a)})` : f.short(a);
}

/** "0.01 ETH ($16)" */
function moneyText(wei: bigint, unit = "ETH"): string {
  return `${f.ethNum(wei)} ${unit}${S.usd === null ? "" : ` (${f.dollarsOf(Number(formatEther(wei)), S.usd)})`}`;
}

/** An address with its name, linked: where money is involved, the name never stands alone. */
function addrWithName(a: string): string {
  const label = f.esc(nameAndAddr(a));
  return explorer ? `<a href="${explorer}/address/${a}" target="_blank" rel="noopener">${label}</a>` : label;
}

/** The buttons (and the price shown) for a slot someone owns. */
function trade(id: bigint, owner: Address): { buttons: string; price: string } {
  if (!tradable()) return { buttons: "", price: "" }; // frozen: the result is all but known
  const listing = listingOf(id);
  const offer = bestOfferOf(id);
  const price = listing ? `<span class="pay-eth">${f.ethNum(listing.price)}<span class="unit">ETH</span></span><span class="pay-usd">${S.usd === null ? "" : usdOrEth(listing.price)}</span>` : "";
  if (isMe(owner)) {
    const accept = offer && !isMe(offer.maker) ? action(`accept:${offer.hash}`, `Accept ${f.ethNum(offer.price)} WETH`, "Accepting…") : "";
    const sell = listing
      ? action(`cancel:${listing.hash}`, "Cancel listing", "Cancelling…", "secondary")
      : `<button type="button" class="${accept || S.form === "sell" ? "secondary" : "primary"}" data-act="form:sell" aria-expanded="${S.form === "sell"}">${S.form === "sell" ? "Close" : "Sell"}</button>`;
    return { buttons: `${sell}${accept}`, price };
  }
  const mine = S.myOrders.find((o) => o.kind === "offer" && o.tokenId === id);
  const offerBtn = mine
    ? action(`cancel:${mine.hash}`, "Cancel offer", "Cancelling…", "secondary")
    : `<button type="button" class="${listing || S.form === "offer" ? "secondary" : "primary"}" data-act="form:offer" aria-expanded="${S.form === "offer"}">${S.form === "offer" ? "Close" : "Make offer"}</button>`;
  const buy = listing ? action(`fill:${listing.hash}`, "Buy", "Buying…") : "";
  return { buttons: `${offerBtn}${buy}`, price };
}

/** The small form for a price (selling) or an amount (offering), opened by Sell / Make offer. */
function tradeForm(): string {
  if (!S.form) return "";
  const sell = S.form === "sell";
  const which = pickedSlot();
  const slot = which === null ? "" : `Slot ${which.toLocaleString("en-US")}, ${f.utc(slotTime(which))}. `;
  const hint = sell ? `${slot}No fees. Buyers pay in ETH, straight to you.` : `${slot}Paid in WETH from your wallet, only if the owner accepts.`;
  const btn = sell ? action("list", "List for sale", "Listing…") : action("offer", "Post offer", "Posting…");
  return `<div class="trade-form"><label><input id="trade-amount" type="number" inputmode="decimal" min="0" step="0.0001" placeholder="0.01" value="${f.esc(S.tradeInput)}" aria-label="${sell ? "Price" : "Offer"} in ETH"><span class="unit">ETH</span><span id="trade-usd"></span></label>${btn}<p>${hint}</p></div>`;
}

function tradeAmount(): bigint | null {
  const v = ($("trade-amount") as HTMLInputElement | null)?.value?.trim();
  if (!v) return null;
  try {
    const wei = parseEther(v);
    return wei > 0n ? wei : null;
  } catch {
    return null;
  }
}

/** Runs a few transactions in a row (approve, then post…), with progress in the notes. A step that
 *  isn't needed returns null and is skipped. */
async function runSteps(key: string, done: string, steps: { note: string; send: (account: Address) => Promise<Hash | null> }[]) {
  if (S.pending.has(key) || !S.account) return;
  // Every step is for the account that started the flow. If the wallet switches accounts midway
  // (wrap from one, approve and post from another), stop instead of carrying on as someone else.
  const account = S.account;
  S.pending.add(key);
  S.errors.delete("trade");
  S.notes.delete("trade");
  try {
    render();
    for (let i = 0; i < steps.length; i++) {
      S.notes.set("trade", steps.length > 1 ? `${steps[i].note} (step ${i + 1} of ${steps.length})…` : `${steps[i].note}…`);
      render();
      if (S.account?.toLowerCase() !== account.toLowerCase()) throw new Error("Your wallet switched accounts. Nothing more was sent; start again.");
      const hash = await steps[i].send(account);
      if (!hash) continue;
      await confirmed(hash);
    }
    S.notes.set("trade", done);
    S.form = null;
    await refresh();
  } catch (e) {
    S.errors.set("trade", explain(e));
    S.notes.delete("trade");
  } finally {
    S.pending.delete(key);
    render();
  }
}

/** Approves Seaport to move your tickets, if it can't yet. Refuses if that would bring back old
 *  listings of yours that only stopped because the approval was gone (except `cancelling`, which an
 *  earlier step of the same flow cancels). */
async function approveSeaport(account: Address, cancelling: Set<string> = new Set()): Promise<Hash | null> {
  const ok = await client.readContract({ address: POOL!, abi: poolAbi, functionName: "isApprovedForAll", args: [account, SEAPORT] });
  if (ok) return null;
  const revived = S.myOrders.filter((o) => o.kind === "listing" && o.dormant === "Seaport not approved" && !cancelling.has(o.hash));
  if (revived.length) {
    throw new Error(
      `Approving Seaport would bring back ${plural(revived.length, "old listing", "old listings")} of yours (${revived.map((o) => `${orderWhen(o)} for ${f.ethNum(o.price)} ETH`).join(", ")}). Cancel ${revived.length === 1 ? "it" : "them"} first, under “Your open orders”.`,
    );
  }
  const { request } = await client.simulateContract({ account, address: POOL!, abi: poolAbi, functionName: "setApprovalForAll", args: [SEAPORT, true] });
  return walletClient(account).writeContract(request);
}

async function chainNow(): Promise<bigint> {
  return (await client.getBlock()).timestamp;
}

/** A step that cancels some of your open orders on Seaport, in one transaction. */
function cancelStep(orders: MarketOrder[], note: string) {
  return {
    note,
    send: async (account: Address) => {
      if (!orders.length) return null;
      const counter = await client.readContract({ address: SEAPORT, abi: seaportAbi, functionName: "getCounter", args: [account] });
      const { request } = await client.simulateContract({ account, address: SEAPORT, abi: seaportAbi, functionName: "cancel", args: [orders.map((o) => asComponents(o.params, counter))] });
      return walletClient(account).writeContract(request);
    },
  };
}

/** Your open orders on a ticket, listings and offers, live or not. When the ticket changes hands,
 *  one that can't fill now can come back at its old price (an old listing once the slot is yours
 *  again; an old offer once you've sold it), so any flow that moves the slot cancels them first. */
function myOrdersOn(id: bigint): MarketOrder[] {
  return S.myOrders.filter((o) => o.tokenId === id);
}

/** When an order's ticket is, for a person: "Feb 3, 2027, 04:05:11 UTC". */
function orderWhen(o: MarketOrder): string {
  const t = index?.tickets.get(o.tokenId);
  return t ? guessLabel(t) : `slot ${o.tokenId.toLocaleString("en-US")}`;
}

/** Trades act on your open orders (cancelling or refusing to revive them): they need a fresh read. */
function marketReady(): boolean {
  if (S.marketOk) return true;
  fail("trade", "Couldn't read the market just now, so your older orders can't be checked. Nothing was sent; try again in a moment.");
  return false;
}

const PAUSED = "Trading is paused here: a 200M block is on chain and the result is all but known. Cancel your open orders, under “Your open orders”.";

async function listForSale() {
  if (dialSettling()) return fail("trade", "Wait for the dial to stop, then list.");
  if (!tradable()) return fail("trade", PAUSED);
  const slot = pickedSlot();
  const price = tradeAmount();
  if (slot === null) return;
  if (!isMe(slotOwner(slot) ?? "")) return fail("trade", "Only the slot's owner can list it.");
  if (!price) return fail("trade", "Enter a price in ETH.");
  if (!marketReady()) return;
  const old = myOrdersOn(BigInt(slot));
  await runSteps("list", `Listed for ${moneyText(price)}. Anyone can buy it now; cancel any time.`, [
    ...(old.length ? [cancelStep(old, "Cancelling your older orders on this slot")] : []),
    { note: "Letting Seaport move your ticket when it sells", send: (a: Address) => approveSeaport(a, new Set(old.map((o) => o.hash))) },
    {
      note: "Posting the listing",
      send: async (account) => {
        const params = listingParams(account, POOL!, BigInt(slot), price, await chainNow());
        const { request } = await client.simulateContract({ account, address: SEAPORT, abi: seaportAbi, functionName: "validate", args: [[asOrder(params)]] });
        return walletClient(account).writeContract(request);
      },
    },
  ]);
}

async function makeOffer() {
  if (dialSettling()) return fail("trade", "Wait for the dial to stop, then make your offer.");
  if (!tradable()) return fail("trade", PAUSED);
  const slot = pickedSlot();
  const amount = tradeAmount();
  if (slot === null) return;
  if (isMe(slotOwner(slot) ?? "")) return fail("trade", "That's your own slot.");
  if (!amount) return fail("trade", "Enter an amount in ETH.");
  if (!marketReady()) return;
  // Your older orders on this slot go first (an old offer here would double up with this one).
  const old = myOrdersOn(BigInt(slot));
  const gone = new Set(old.map((o) => o.hash));
  // Adding WETH or allowance brings back any old offer of yours that stopped for lack of them.
  const starved = S.myOrders.filter((o) => o.kind === "offer" && o.dormant === "not enough WETH" && !gone.has(o.hash));
  if (starved.length) {
    return fail(
      "trade",
      `${plural(starved.length, "older offer", "older offers")} of yours can't fill now for lack of WETH, and would come back with this one (${starved.map((o) => `${f.ethNum(o.price)} WETH for ${orderWhen(o)}`).join(", ")}). Cancel ${starved.length === 1 ? "it" : "them"} first, under “Your open orders”.`,
    );
  }
  // WETH stays in your wallet; Seaport only takes it if the owner accepts. Every open offer of yours
  // needs its amount within the allowance.
  const committed = S.myOrders.filter((o) => o.kind === "offer" && !gone.has(o.hash)).reduce((n, o) => n + o.price, 0n);
  await runSteps("offer", `Offer of ${moneyText(amount, "WETH")} posted. The owner can accept it; cancel any time.`, [
    ...(old.length ? [cancelStep(old, "Cancelling your older orders on this slot")] : []),
    {
      // Seaport reserves nothing: each open offer needs its WETH in the wallet, or the first one
      // accepted starves the rest. So this tops up to all of them.
      note: committed ? "Wrapping ETH into WETH, enough for all your open offers" : "Wrapping ETH into WETH",
      send: async (account) => {
        const have = await client.readContract({ address: WETH, abi: wethAbi, functionName: "balanceOf", args: [account] });
        if (have >= committed + amount) return null;
        const { request } = await client.simulateContract({ account, address: WETH, abi: wethAbi, functionName: "deposit", value: committed + amount - have });
        return walletClient(account).writeContract(request);
      },
    },
    {
      note: "Letting Seaport use that WETH if your offer is accepted",
      send: async (account) => {
        const allowed = await client.readContract({ address: WETH, abi: wethAbi, functionName: "allowance", args: [account, SEAPORT] });
        if (allowed >= committed + amount) return null;
        const { request } = await client.simulateContract({ account, address: WETH, abi: wethAbi, functionName: "approve", args: [SEAPORT, committed + amount] });
        return walletClient(account).writeContract(request);
      },
    },
    {
      note: "Posting the offer",
      send: async (account) => {
        const params = offerParams(account, POOL!, BigInt(slot), amount, await chainNow());
        const { request } = await client.simulateContract({ account, address: SEAPORT, abi: seaportAbi, functionName: "validate", args: [[asOrder(params)]] });
        return walletClient(account).writeContract(request);
      },
    },
  ]);
}

async function fillListing(hash: string) {
  if (!tradable()) return fail("trade", PAUSED);
  const o = S.market.find((x) => x.hash === hash);
  if (!o) return fail("trade", "That listing is gone.");
  if (isMe(o.maker)) return fail("trade", "That's your own listing.");
  if (!marketReady()) return;
  // Your older orders on this slot (an old listing would come back once it's yours; an old offer
  // would let the slot be sold back to you) go first.
  const old = myOrdersOn(o.tokenId);
  await runSteps(`fill:${hash}`, `Bought for ${moneyText(o.price)}. The slot is yours.`, [
    ...(old.length ? [cancelStep(old, "Cancelling your older orders on this slot first")] : []),
    {
      note: "Buying",
      send: async (account) => {
        const { request } = await client.simulateContract({ account, address: SEAPORT, abi: seaportAbi, functionName: "fulfillOrder", args: [asOrder(o.params), zeroHash], value: o.price });
        return walletClient(account).writeContract(request);
      },
    },
  ]);
}

async function acceptOffer(hash: string) {
  if (!tradable()) return fail("trade", PAUSED);
  const o = S.market.find((x) => x.hash === hash);
  if (!o) return fail("trade", "That offer is gone.");
  if (!marketReady()) return;
  // Your orders on this slot would outlive the sale, and come back if the slot ever came back.
  const old = myOrdersOn(o.tokenId);
  await runSteps(`accept:${hash}`, `Sold for ${moneyText(o.price, "WETH")}.`, [
    {
      // Before any transaction: a stale offer would waste them.
      note: "Checking the offer",
      send: async (account) => {
        const [holder, movable, t] = await Promise.all([
          client.readContract({ address: POOL!, abi: poolAbi, functionName: "ownerOf", args: [o.tokenId] }),
          client.readContract({ address: POOL!, abi: poolAbi, functionName: "transferable", args: [o.tokenId] }),
          chainNow(),
        ]);
        if (holder.toLowerCase() !== account.toLowerCase()) throw new Error("This slot isn't yours any more.");
        if (!movable) throw new Error("Tickets can't change hands right now.");
        if (!(await stillFillable(client, o, t))) throw new Error("That offer can't be accepted any more (cancelled, filled, or the bidder no longer has the WETH).");
        return null;
      },
    },
    ...(old.length ? [cancelStep(old, "Cancelling your other orders on this slot")] : []),
    { note: "Letting Seaport move your ticket", send: (a: Address) => approveSeaport(a, new Set(old.map((x) => x.hash))) },
    {
      note: "Accepting the offer",
      send: async (account) => {
        const { request } = await client.simulateContract({ account, address: SEAPORT, abi: seaportAbi, functionName: "fulfillOrder", args: [asOrder(o.params), zeroHash] });
        return walletClient(account).writeContract(request);
      },
    },
  ]);
}

async function cancelOrder(hash: string) {
  const o = S.myOrders.find((x) => x.hash === hash) ?? S.market.find((x) => x.hash === hash && isMe(x.maker));
  if (!o) return fail("trade", "That order is already gone.");
  await runSteps(`cancel:${hash}`, o.kind === "listing" ? "Listing cancelled." : "Offer cancelled.", [
    cancelStep([o], o.kind === "listing" ? "Cancelling the listing" : "Cancelling the offer"),
  ]);
}

/** Every open order of yours on our tickets, in one transaction (only these: not your other Seaport
 *  orders, which a counter bump would also kill). */
async function cancelAll() {
  const orders = [...S.myOrders];
  if (!orders.length) return;
  await runSteps("cancel-all", `${plural(orders.length, "order", "orders")} cancelled.`, [cancelStep(orders, `Cancelling ${plural(orders.length, "order", "orders")}`)]);
}

/** A toast when someone lists a slot or makes an offer while you're here. */
function announceOrders() {
  const keys = new Set(S.market.map((o) => o.hash));
  if (S.seenOrders) {
    const fresh = S.market.filter((o) => !S.seenOrders!.has(o.hash) && !isMe(o.maker));
    const o = fresh.at(-1);
    const t = o && index?.tickets.get(o.tokenId);
    if (o && t) {
      const when = guessLabel(t);
      toast(o.kind === "listing" ? `For sale: <strong>${when}</strong> for ${usdOrEth(o.price)}` : `Offer: ${usdOrEth(o.price, "WETH")} for <strong>${when}</strong>`, `tune:${t.guess}`);
    }
  }
  S.seenOrders = keys;
}

/** A stub card for a slot on the market (the same look as your tickets): green for sale, dashed for an offer. */
function marketStub(o: MarketOrder): string {
  const g = slotTime(Number(o.tokenId));
  const { from, to } = stretchFor(g, stakes());
  const end = Number(S.statics!.deadline);
  const a = Math.max(from ?? nowS(), nowS());
  const len = to === null ? `${f.duration(end - a)}+` : f.duration(to - a);
  const date = new Date(g * 1000);
  const sale = o.kind === "listing";
  const owner = slotOwner(Number(o.tokenId));
  let btn = "";
  if (isMe(o.maker)) btn = action(`cancel:${o.hash}`, "Cancel", "Cancelling…", "secondary");
  else if (sale) btn = action(`fill:${o.hash}`, "Buy", "Buying…");
  else if (owner && isMe(owner)) btn = action(`accept:${o.hash}`, "Accept", "Accepting…");
  const who = isMe(o.maker) ? "you" : nameAndAddr(o.maker);
  // The amount itself, in the currency that moves (ETH for a listing, WETH for an offer).
  const usd = S.usd === null ? "" : ` title="${f.dollarsOf(Number(formatEther(o.price)), S.usd)}"`;
  const sticker = `<span class="tk-sticker${sale ? "" : " offer"}"${usd}><span><small>${sale ? "FOR SALE" : "OFFER"}</small>${f.ethNum(o.price)} ${sale ? "ETH" : "WETH"}</span></span>`;
  return `<div class="tk-wrap">${sticker}<article class="tk ${sale ? "sale" : "want"}">
      <button type="button" class="tk-face" data-act="tune:${g}" aria-label="Show ${f.esc(f.utc(g))} on the dial">
        <span class="tk-head"><span>${sale ? "For sale by" : "Wanted by"} ${f.esc(who)}</span></span>
        <span class="tk-when"><b>${date.toLocaleString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })}</b><span>${date.getUTCFullYear()}, ${f.clock(g)} UTC</span></span>
        ${ticketStrip(g, { from, to } as MyWindow, false)}
      </button>
      <div class="tk-foot"><span class="tk-len"><small>window</small><b>${len}</b></span>${btn}</div>
    </article></div>`;
}

/** The price board: the season from now to the deadline, every listing a green flag at its moment
 *  (price on it), every offer a blue one hanging below. Tap a flag to see that slot on the dial. */
function marketBoard(listings: MarketOrder[], offers: MarketOrder[]): string {
  const W = Math.max(300, $("market").clientWidth || 900);
  const t0 = nowS();
  const t1 = Number(S.statics!.deadline);
  const pad = 30;
  const x = (t: number) => pad + ((t - t0) / (t1 - t0)) * (W - 2 * pad);
  const ROW = 24;
  // Greedy rows so flags don't overlap: the first row whose last flag ends before this one starts.
  type Flag = { o: MarketOrder; g: number; label: string; w: number; px: number; left: number; row: number };
  function rows(orders: MarketOrder[], max: number): Flag[] {
    const ends: number[] = [];
    return [...orders]
      .sort((a, b) => (a.tokenId < b.tokenId ? -1 : 1))
      .map((o) => {
        const g = slotTime(Number(o.tokenId));
        const label = usdOrEth(o.price);
        const w = label.length * 7.4 + 14;
        const px = x(g);
        const left = Math.min(Math.max(px - w / 2, 0), W - w);
        let row = ends.findIndex((e) => e + 6 < left);
        if (row < 0) row = ends.length < max ? ends.length : ends.indexOf(Math.min(...ends));
        ends[row] = left + w;
        return { o, g, label, w, px, left, row };
      });
  }
  const up = rows(listings, 3);
  const down = rows(offers, 2);
  const upRows = up.length ? Math.max(...up.map((f) => f.row)) + 1 : 0;
  const downRows = down.length ? Math.max(...down.map((f) => f.row)) + 1 : 0;
  const base = upRows * ROW + 14; // the season line
  const H = base + downRows * ROW + 30;
  function place(flags: Flag[], below: boolean): string {
    return flags
      .map(({ o, g, label, w, px, left, row }) => {
        const y = below ? base + 10 + row * ROW : base - 10 - (row + 1) * ROW + 4;
        const stemFrom = below ? y : y + 20;
        return `<g class="mb-tag${below ? " offer" : ""}" data-act="tune:${g}"><title>${below ? "Offer" : "For sale"}: ${f.utc(g)}, ${moneyText(o.price)}</title>
          <line x1="${px.toFixed(1)}" x2="${px.toFixed(1)}" y1="${stemFrom}" y2="${base}"/><circle cx="${px.toFixed(1)}" cy="${base}" r="3.5"/>
          <rect x="${left.toFixed(1)}" y="${y}" width="${w.toFixed(1)}" height="20" rx="10"/>
          <text x="${(left + w / 2).toFixed(1)}" y="${y + 14}" text-anchor="middle">${label}</text></g>`;
      })
      .join("");
  }
  const months: string[] = [];
  const d = new Date(t0 * 1000);
  for (let k = 1; k < 13; k++) {
    const tm = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + k, 1) / 1000;
    if (tm >= t1) break;
    if (W < 560 && k % 2 === 0) continue;
    if (x(tm) - pad < 34 || W - pad - x(tm) < 44) continue; // leave room for "now" and "Aug 31"
    const label = new Date(tm * 1000).toLocaleString("en-US", { month: "short", timeZone: "UTC" });
    months.push(`<line class="mb-month" x1="${x(tm)}" x2="${x(tm)}" y1="${base - 4}" y2="${base + 4}"/><text class="mb-month-label" x="${x(tm)}" y="${H - 4}" text-anchor="middle">${label}</text>`);
  }
  return `<svg class="mboard" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${listings.length} for sale, ${offers.length} offers, placed on the season">
    <defs><pattern id="mb-hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="6" class="mb-hatch"/></pattern></defs>
    <rect class="mb-zone" x="${pad}" y="${base - 6}" width="${(x(Number(S.statics!.startTime) > t0 ? t0 : earliestGuess()) - pad).toFixed(1)}" height="12"/>
    <line class="mb-line" x1="${pad}" x2="${W - pad}" y1="${base}" y2="${base}"/>
    ${months.join("")}
    <text class="mb-month-label" x="${pad}" y="${H - 4}" text-anchor="start">now</text>
    <text class="mb-month-label" x="${W - pad}" y="${H - 4}" text-anchor="end">Aug 31</text>
    ${place(up, false)}${place(down, true)}
  </svg>`;
}

const DORMANT_WHY: Record<NonNullable<MyOrder["dormant"]>, string> = {
  "not yet started": "starts later",
  "trading paused": "trading is paused here, but it can still be filled on Seaport",
  "not your ticket now": "you no longer own this slot; it comes back if you get the slot back",
  "Seaport not approved": "Seaport isn't approved; it comes back if you approve it again",
  "not enough WETH": "not enough WETH; it comes back if you add WETH",
  "your own ticket": "you own this slot now; it comes back if you sell it",
  "no such ticket": "nobody owns this slot yet",
};

/** Your open orders, fillable now or not: an order that can't fill today is still valid on Seaport
 *  and comes back when its reason goes away, so each one gets a Cancel. */
function myOrdersBlock(): string {
  const list = S.myOrders;
  if (!list.length) return "";
  const rows = list
    .map((o) => {
      const what = o.kind === "listing" ? `Selling ${f.esc(orderWhen(o))} for <strong>${f.ethNum(o.price)} ETH</strong>` : `Offering <strong>${f.ethNum(o.price)} WETH</strong> for ${f.esc(orderWhen(o))}`;
      const state = o.dormant ? `<span class="my-order-why">Can't fill now: ${DORMANT_WHY[o.dormant]}.</span>` : `<span class="my-order-why">Live.</span>`;
      return `<li><span>${what}. ${state}</span>${action(`cancel:${o.hash}`, "Cancel", "Cancelling…", "secondary")}</li>`;
    })
    .join("");
  const all = list.length > 1 ? `<div class="actions">${action("cancel-all", `Cancel all ${list.length}`, "Cancelling…", "secondary")}</div>` : "";
  return `<h3>Your open orders <span class="count">${list.length}</span></h3><ul class="my-orders">${rows}</ul>${all}`;
}

/** The market: a price board over the season, then the slots for sale and the open offers as cards. */
function renderMarket() {
  const el = $("market");
  const paused = canMove() && !tradable();
  const listings = paused ? [] : S.market.filter((o) => o.kind === "listing");
  const offers = paused ? [] : S.market.filter((o) => o.kind === "offer");
  el.hidden = !listings.length && !offers.length && !S.myOrders.length;
  if (el.hidden) return;
  const byTime = [...listings].sort((a, b) => (a.tokenId < b.tokenId ? -1 : 1));
  const top = [...offers].sort((a, b) => (a.price > b.price ? -1 : 1));
  const cheapest = listings.length ? listings.reduce((a, b) => (b.price < a.price ? b : a)) : null;
  const best = offers.length ? top[0] : null;
  const summary = [cheapest ? `from ${usdOrEth(cheapest.price)}` : "", best ? `best offer ${usdOrEth(best.price, "WETH")}` : ""].filter(Boolean).join(", ");
  const head = paused
    ? `<p class="error">${PAUSED.replace(", under “Your open orders”", " below: on Seaport they can still be filled until someone proves the block")}</p>`
    : `<p>${summary ? `${summary}. ` : ""}Through Seaport, no fees.</p>`;
  setHTML(
    "market",
    `<div class="tk-head-row"><h2>Market <span class="count">${listings.length + offers.length}</span></h2>${head}</div>
    ${feedback("trade")}
    ${myOrdersBlock()}
    ${listings.length || offers.length ? marketBoard(listings, offers) : ""}
    ${listings.length ? `<h3>For sale <span class="count">${listings.length}</span></h3><div class="tickets">${byTime.map(marketStub).join("")}</div>` : ""}
    ${offers.length ? `<h3>Offers <span class="count">${offers.length}</span></h3><div class="tickets">${top.map(marketStub).join("")}</div>` : ""}`,
  );
}

// ------------------------------------------------------------------ the cart: several slots, one transaction

const CART_MAX = 100;

/** How much of now..deadline your cart wins (each slot's stretch, together), plus `extra` if given. */
function cartCoverage(extra: number | null): number {
  const mine = new Set(S.cart.map(slotTime));
  if (extra !== null) mine.add(extra);
  const all = [...new Set([...stakes().map((s) => s.at), ...mine])].sort((a, b) => a - b);
  const from = nowS();
  const to = Number(S.statics!.deadline);
  let sum = 0;
  all.forEach((t, i) => {
    if (!mine.has(t)) return;
    const a = i > 0 ? (all[i - 1] + t) / 2 : -Infinity;
    const b = i < all.length - 1 ? (t + all[i + 1]) / 2 : Infinity;
    sum += Math.max(0, Math.min(b, to) - Math.max(a, from));
  });
  return sum;
}

function cartChips(): string {
  if (!S.cart.length) return "";
  const chips = S.cart
    .map((slot) => {
      const t = slotTime(slot);
      return `<span class="chip${slot === pickedSlot() ? " on" : ""}"><button type="button" class="chip-t" data-act="tune:${t}">${f.day(t).replace(/, \d{4}$/, "")}, ${f.clock(t)}</button><button type="button" class="chip-x" data-act="cart-del:${slot}" aria-label="Remove ${f.utc(t)}">×</button></span>`;
    })
    .join("");
  return `${chips}<button type="button" class="text" data-act="cart-clear">Clear</button>`;
}

function setCart(slots: number[]) {
  S.cart = [...new Set(slots)].sort((a, b) => a - b).slice(0, CART_MAX);
  S.errors.delete("buy");
  const keep = location.hash.replace(/#?slots=[\d,]*/, "").replace(/^#$/, "");
  history.replaceState(null, "", `${location.pathname}${location.search}${S.cart.length ? `#slots=${S.cart.join(",")}` : keep}`);
  tunerModel = buildTunerModel();
  tuner.redraw();
  renderPick();
}

/** Drops slots someone else just bought, or that are now too soon to guess. */
function pruneCart() {
  if (!S.cart.length || !S.statics) return;
  const me = S.account?.toLowerCase();
  const gone = S.cart.filter((s) => {
    const owner = slotOwner(s);
    return (owner && owner.toLowerCase() !== me) || slotTime(s) < earliestGuess() || slotTime(s) >= Number(S.statics!.deadline);
  });
  const mineNow = S.cart.filter((s) => slotOwner(s)?.toLowerCase() === me && me);
  if (!gone.length && !mineNow.length) return;
  if (gone.length) S.notes.set("cart", `${gone.map((s) => f.clock(slotTime(s))).join(", ")} ${gone.length === 1 ? "is" : "are"} no longer available and left your cart.`);
  const out = new Set([...gone, ...mineNow]);
  setCart(S.cart.filter((s) => !out.has(s)));
}

function renderResolve() {
  const el = $("resolve");
  const st = S.statics;
  const live = S.live;
  if (!st || !live) return void (el.hidden = true);
  const t = now();
  const parts: string[] = [];

  if (!live.finalized) {
    const c = S.crossing;
    // A first proof is refused once the pool can finalize without one (deadline + NO_PROOF_DELAY).
    const provable = live.crossingTime !== 0n ? c && c.timestamp < live.crossingTime : t < st.deadline + st.noProofDelay;
    if (c && provable) {
      parts.push(`<p>Block ${c.number} hit ${f.gas(st.threshold)} at ${f.utc(c.timestamp)}.</p>`);
      parts.push(`<div class="actions">${action("prove", "Prove it", "Proving…")}</div>${feedback("prove")}`);
    } else if (S.notes.has("prove") || S.errors.has("prove")) {
      parts.push(feedback("prove")); // the proof landed (or someone else's did first): still say so
    }
    // Tickets bought at or after the proven moment can't win: anyone voids them before finalizing.
    if (live.crossingTime !== 0n && S.late.length) {
      parts.push(`<p>${plural(S.late.length, "ticket was", "tickets were")} bought after the 200M block, when the moment was already known. ${S.late.length === 1 ? "It" : "They"} can't win.</p>`);
      if (S.lateSlots.length >= LATE_SLOTS_WORTH_CLEARING) {
        parts.push(`<p>That many make finalizing cost more gas than one transaction allows. Clear them first (as many per transaction as fit).</p>`);
        parts.push(`<div class="actions">${action("void", "Clear them", "Clearing…")}</div>${feedback("void")}`);
      }
    }
    if (live.crossingTime !== 0n && S.late.length && S.lateSlots.length < LATE_SLOTS_WORTH_CLEARING && (S.notes.has("void") || S.errors.has("void"))) {
      parts.push(feedback("void")); // the last batch cleared: still say so
    }
    const ready = live.crossingTime !== 0n ? t >= live.finalizeAt : t >= st.deadline + st.noProofDelay;
    if (ready) parts.push(`<div class="actions">${action("finalize", "Finalize", "Finalizing…")}</div>${feedback("finalize")}`);
  } else {
    parts.push(feedback("finalize")); // the finalize that just landed, if it was yours
    // Winners were found on-chain when the pool finalized; each one claims from their ticket.
    if (live.winnerCount > 0n) {
      const off = live.bestDistance === 0n ? "on the exact block" : `${f.duration(live.bestDistance)} off`;
      parts.push(`<p>${plural(live.winnerCount, "winner", "winners")}, ${off}: ${money(live.payout || live.pot / live.winnerCount)} each.</p>`);
    } else {
      parts.push(`<p>Nobody won: no ticket was bought before the moment. The ticket money stays in the contract for good. Anyone who seeded the pot can take their seed back.</p>`);
      if (S.seed > 0n) parts.push(`<div class="actions">${action("refund-seed", `Take back your ${f.eth(S.seed)} seed`, "Refunding…")}</div>`);
      parts.push(feedback("refund-seed"));
    }
  }
  el.hidden = parts.length === 0;
  el.innerHTML = `<h2>Settle</h2>${parts.join("")}`;
}

// Your tickets, as tickets: one stub per NFT, with its window on a little season strip.
let seenMine: Set<bigint> | null = null; // tickets already drawn, so only new ones stamp in

function ticketStrip(g: number, w: MyWindow | undefined, later: boolean): string {
  const st = S.statics!;
  const t0 = nowS();
  const t1 = Number(st.deadline);
  const W = 300;
  const cap = 22; // the "not before" end
  const x = (t: number) => (t >= t1 ? W - cap / 2 : Math.max(0, Math.min(W - cap, ((t - t0) / (t1 - t0)) * (W - cap))));
  const a = later ? x(w?.from ?? t1) : x(w?.from ?? t0);
  const b = later ? W : x(w?.to ?? t1);
  const cm = chainMoment();
  const chain = cm && cm.ts > t0 ? `<line class="tk-chain" x1="${x(cm.ts)}" x2="${x(cm.ts)}" y1="0" y2="22"/>` : "";
  const months: string[] = [];
  const d = new Date(t0 * 1000);
  for (let k = 1; k < 13; k++) {
    const tm = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + k, 1) / 1000;
    if (tm >= t1) break;
    months.push(`<line class="tk-month" x1="${x(tm)}" x2="${x(tm)}" y1="14" y2="18"/>`);
  }
  return `<svg class="tk-strip" viewBox="0 0 ${W} 22" preserveAspectRatio="none" aria-hidden="true">
    <rect class="tk-season" x="0" y="6" width="${W}" height="10" rx="2"/>${months.join("")}
    <rect class="tk-window" x="${a.toFixed(1)}" y="4" width="${Math.max(2, b - a).toFixed(1)}" height="14" rx="2"/>
    <line class="tk-pin" x1="${x(g)}" x2="${x(g)}" y1="0" y2="22"/>${chain}
  </svg>`;
}

/** A barcode drawn from the slot number: every ticket looks a little different. */
function barcode(n: bigint): string {
  let x = 4;
  const bars: string[] = [];
  for (let i = 0; i < 18; i++) {
    const bit = Number((n >> BigInt(i)) & 1n);
    const w = bit ? 2.4 : 1;
    bars.push(`<rect x="${x.toFixed(1)}" y="0" width="${w}" height="18"/>`);
    x += w + (Number((n >> BigInt(i + 7)) & 1n) ? 2.2 : 1.3);
  }
  return `<svg class="tk-code" viewBox="0 0 ${(x + 4).toFixed(1)} 18" width="${(x + 4).toFixed(1)}" height="18" aria-hidden="true">${bars.join("")}</svg>`;
}

function renderMine() {
  const el = $("mine");
  const list = mine().sort((a, b) => (a.guess < b.guess ? -1 : 1));
  el.hidden = list.length === 0;
  if (!list.length || !S.statics) {
    seenMine = new Set();
    return;
  }
  const deadline = Number(S.statics.deadline);
  const ws = myWindows();
  const stakesNow = stakes();
  const cm = chainMoment();
  const finalized = !!S.live?.finalized;
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;

  // One stub per ticket, like the paper kind: each knows only its own guess and its own window
  // (the time closer to it than to any other guess, yours included).
  const cards = list.map((t) => {
    const g = Number(t.guess);
    const later = g === deadline;
    const w = ticketWindow(g, stakesNow);
    const date = new Date(g * 1000);
    const big = later ? "Not before" : date.toLocaleString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
    const small = later ? f.day(g) : `${date.getUTCFullYear()}, ${f.clock(g)} UTC`;
    const name = later ? `not before #${(t.id - (1n << 64n)).toString()}` : `slot ${t.id.toLocaleString("en-US")}`;
    const inWindow = cm && (w.from === null || cm.ts >= w.from) && (w.to === null || cm.ts < w.to);
    const fresh = !reduce && seenMine !== null && !seenMine.has(t.id);

    let foot: string;
    if (S.late.includes(t.id)) {
      foot = `<span>bought after the 200M block</span><span class="tk-badge">late: can't win</span>`;
    } else if (finalized) {
      const dist = distance(t);
      const fl = S.flags.get(t.id);
      const flag = fl?.claimed ? `<span class="tk-badge">claimed</span>` : fl?.winner ? `<span class="tk-badge">winner</span>` : "";
      const btns = canClaim(t) ? action(`claim:${t.id}`, "Claim", "Claiming…") : "";
      foot = `<span>off by <b>${dist === null ? "?" : f.duration(dist)}</b></span>${flag}${btns ? `<span class="tk-actions">${btns}</span>` : ""}${feedback(`claim:${t.id}`)}`;
    } else {
      const bid = bestOfferOf(t.id);
      const accept = bid && !isMe(bid.maker) ? action(`accept:${bid.hash}`, `Accept ${f.ethNum(bid.price)} WETH`, "Accepting…") : "";
      foot = `<span class="tk-len"><small>window</small><b>${f.duration(w.len) + (w.to === null ? "+" : "")}</b></span>${accept || barcode(t.id)}`;
    }
    const listed = listingOf(t.id);
    const sticker = listed ? `<span class="tk-sticker"><span><small>LISTED</small>${f.ethNum(listed.price)} ETH</span></span>` : "";
    return `<div class="tk-wrap">${sticker}<article class="tk${fresh ? " fresh" : ""}${later ? " later" : ""}">
      <button type="button" class="tk-face" data-act="tune:${g}" aria-label="Show ${f.esc(guessLabel(t))} on the dial">
        <span class="tk-head"><span>Gas limit 200M</span><span>${listed ? "" : name}</span></span>
        <span class="tk-when"><b>${big}</b><span>${small}</span></span>
        ${inWindow ? `<span class="tk-pace">${cm!.kind === "moment" ? "it landed here" : "on pace"}</span>` : ""}
        ${ticketStrip(g, w, later)}
      </button>
      <div class="tk-foot">${foot}</div>
    </article></div>`;
  });
  seenMine = new Set(list.map((t) => t.id));

  const covered = ws.reduce((n, w) => n + w.len, 0);
  const left = Math.max(1, deadline - nowS());
  const pct = Math.round((covered / left) * 100);
  el.innerHTML = `<div class="tk-head-row"><h2>Your tickets <span class="count">${list.length}</span></h2><p>${f.duration(covered)} of windows, ${pct < 1 ? "under 1" : pct}% of what's left of the season</p></div><div class="tickets">${cards.join("")}</div>`;
}

function renderBoard() {
  const feedEl = $("feed");
  const allEl = $("all");
  const all = tickets();
  feedEl.hidden = all.length === 0;
  allEl.hidden = !S.showAll || all.length === 0;
  if (!all.length) return;
  const me = S.account?.toLowerCase();

  // The latest few. Tap one to see it on the dial.
  const feed = latest(6)
    .map((t) => {
      const at = S.blockTimes.get(t.block);
      const you = me && t.owner.toLowerCase() === me;
      return `<li class="${you ? "you" : ""}"><button type="button" class="g" data-act="tune:${t.guess}">${guessLabel(t)}</button><span class="o">${you ? "you" : addr(t.owner)}</span><span class="ago">${at ? f.ago(nowS() - at) : ""}</span></li>`;
    })
    .join("");
  feedEl.innerHTML = `<div class="guesses-head"><h2>Latest guesses</h2><button class="text" data-act="all">${S.showAll ? "Hide the full list" : `All ${all.length} guesses`}</button></div><ul class="feed">${feed}</ul>`;

  if (!S.showAll) return;
  const live = S.live;
  const cm = chainMoment();
  const ref = cm ? BigInt(Math.round(cm.ts)) : null;
  const winners = new Set(live?.finalized ? closest().map((t) => t.id) : []);
  const late = new Set(S.late);
  const sorted = [...all].sort((a, b) => (a.guess < b.guess ? -1 : a.guess > b.guess ? 1 : Number(a.id - b.id)));
  const rows: string[] = [];
  let markerDone = ref === null;
  const marker = () => `<tr class="marker"><td colspan="4">${cm!.kind === "moment" ? "The moment" : "Estimate"}: ${f.utc(ref!)}</td></tr>`;
  for (const t of sorted) {
    if (!markerDone && t.guess >= ref!) { rows.push(marker()); markerDone = true; }
    const d = ref === null ? "" : f.duration(t.guess > ref ? t.guess - ref : ref - t.guess);
    const you = me && t.owner.toLowerCase() === me;
    const flag = winners.has(t.id) ? `<span class="flag">closest</span>` : late.has(t.id) ? `<span class="flag">late</span>` : "";
    rows.push(`<tr class="${you ? "you" : ""}"><td class="id">${ticketName(t)}</td><td>${guessLabel(t)}${flag}</td><td>${d}</td><td>${you ? "you" : addr(t.owner)}</td></tr>`);
  }
  if (!markerDone) rows.push(marker());
  allEl.innerHTML = `<h2>All guesses <span class="count">${all.length}</span></h2><div class="scroll"><table><tbody>${rows.join("")}</tbody></table></div>`;
}

// Footer marks, in the page's ink: GitHub's and OpenSea's (Simple Icons, CC0) and Etherscan's own logo.
const GITHUB_ICON = `<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12"/></svg>`;
const ETHERSCAN_ICON = `<svg viewBox="0 0 123 123" aria-hidden="true"><path fill="currentColor" d="M25.79 58.4149C25.7901 57.7357 25.9244 57.0633 26.1851 56.4361C26.4458 55.809 26.8278 55.2396 27.3092 54.7605C27.7907 54.2814 28.3619 53.9021 28.9903 53.6444C29.6187 53.3867 30.2918 53.2557 30.971 53.2589L39.561 53.2869C40.9305 53.2869 42.244 53.831 43.2124 54.7994C44.1809 55.7678 44.725 57.0813 44.725 58.4509V90.9309C45.692 90.6439 46.934 90.3379 48.293 90.0179C49.237 89.7962 50.0783 89.262 50.6805 88.5019C51.2826 87.7418 51.6102 86.8006 51.61 85.8309V45.5409C51.61 44.1712 52.154 42.8576 53.1224 41.889C54.0908 40.9204 55.4043 40.3762 56.774 40.3759H65.381C66.7506 40.3762 68.0641 40.9204 69.0325 41.889C70.0009 42.8576 70.545 44.1712 70.545 45.5409V82.9339C70.545 82.9339 72.7 82.0619 74.799 81.1759C75.5787 80.8462 76.2441 80.2941 76.7122 79.5886C77.1803 78.8832 77.4302 78.0555 77.431 77.2089V32.6309C77.431 31.2615 77.9749 29.9481 78.9431 28.9797C79.9113 28.0113 81.2245 27.4672 82.5939 27.4669H91.201C92.5706 27.4669 93.884 28.0109 94.8525 28.9794C95.8209 29.9478 96.365 31.2613 96.365 32.6309V69.3399C103.827 63.9319 111.389 57.4279 117.39 49.6069C118.261 48.4717 118.837 47.1386 119.067 45.7267C119.297 44.3148 119.174 42.8678 118.709 41.5149C115.931 33.5227 111.516 26.1983 105.745 20.0105C99.974 13.8228 92.9749 8.90785 85.1955 5.58032C77.4161 2.2528 69.0277 0.585938 60.5671 0.686416C52.1065 0.786893 43.7601 2.6525 36.062 6.16383C28.3638 9.67517 21.4834 14.7549 15.8611 21.078C10.2388 27.401 5.99842 34.8282 3.41131 42.8842C0.824207 50.9401 -0.0526487 59.4474 0.836851 67.8617C1.72635 76.276 4.36263 84.4119 8.57696 91.7489C9.31111 93.0145 10.3912 94.0444 11.6903 94.7175C12.9894 95.3906 14.4536 95.679 15.911 95.5489C17.539 95.4059 19.566 95.2029 21.976 94.9199C23.0251 94.8008 23.9937 94.2999 24.6972 93.5126C25.4008 92.7253 25.7901 91.7067 25.791 90.6509L25.79 58.4149Z"/><path fill="currentColor" opacity="0.5" d="M25.6021 110.51C34.6744 117.11 45.3959 121.072 56.5802 121.957C67.7646 122.841 78.9757 120.615 88.9731 115.523C98.9705 110.431 107.364 102.673 113.226 93.1068C119.087 83.5405 122.188 72.539 122.185 61.3197C122.185 59.9197 122.12 58.5347 122.027 57.1577C99.808 90.2957 58.7831 105.788 25.604 110.505"/></svg>`;
const OPENSEA_ICON = `<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 0C5.374 0 0 5.374 0 12s5.374 12 12 12 12-5.374 12-12S18.629 0 12 0ZM5.92 12.403l.051-.081 3.123-4.884a.107.107 0 0 1 .187.014c.52 1.169.972 2.623.76 3.528-.088.372-.335.876-.614 1.342a2.405 2.405 0 0 1-.117.199.106.106 0 0 1-.09.045H6.013a.106.106 0 0 1-.091-.163zm13.914 1.68a.109.109 0 0 1-.065.101c-.243.103-1.07.485-1.414.962-.878 1.222-1.548 2.97-3.048 2.97H9.053a4.019 4.019 0 0 1-4.013-4.028v-.072c0-.058.048-.106.108-.106h3.485c.07 0 .12.063.115.132-.026.226.017.459.125.67.206.42.636.682 1.099.682h1.726v-1.347H9.99a.11.11 0 0 1-.089-.173l.063-.09c.16-.231.391-.586.621-.992.156-.274.308-.566.43-.86.024-.052.043-.107.065-.16.033-.094.067-.182.091-.269a4.57 4.57 0 0 0 .065-.223c.057-.25.081-.514.081-.787 0-.108-.004-.221-.014-.327-.005-.117-.02-.235-.034-.352a3.415 3.415 0 0 0-.048-.312 6.494 6.494 0 0 0-.098-.468l-.014-.06c-.03-.108-.056-.21-.09-.317a11.824 11.824 0 0 0-.328-.972 5.212 5.212 0 0 0-.142-.355c-.072-.178-.146-.339-.213-.49a3.564 3.564 0 0 1-.094-.197 4.658 4.658 0 0 0-.103-.213c-.024-.053-.053-.104-.072-.152l-.211-.388c-.029-.053.019-.118.077-.101l1.32.357h.01l.173.05.192.054.07.019v-.783c0-.379.302-.686.679-.686a.66.66 0 0 1 .477.202.69.69 0 0 1 .2.484V6.65l.141.039c.01.005.022.01.031.017.034.024.084.062.147.11.05.038.103.086.165.137a10.351 10.351 0 0 1 .574.504c.214.199.454.432.684.691.065.074.127.146.192.226.062.079.132.156.19.232.079.104.16.212.235.324.033.053.074.108.105.161.096.142.178.288.257.435.034.067.067.141.096.213.089.197.159.396.202.598a.65.65 0 0 1 .029.132v.01c.014.057.019.12.024.184a2.057 2.057 0 0 1-.106.874c-.031.084-.06.17-.098.254-.075.17-.161.343-.264.502-.034.06-.075.122-.113.182-.043.063-.089.123-.127.18a3.89 3.89 0 0 1-.173.221c-.053.072-.106.144-.166.209-.081.098-.16.19-.245.278-.048.058-.1.118-.156.17-.052.06-.108.113-.156.161-.084.084-.15.147-.208.202l-.137.122a.102.102 0 0 1-.072.03h-1.051v1.346h1.322c.295 0 .576-.104.804-.298.077-.067.415-.36.816-.802a.094.094 0 0 1 .05-.03l3.65-1.057a.108.108 0 0 1 .138.103z"/></svg>`;
const REPO = "https://github.com/lucadonnoh/wen200m";
const COLLECTION = "https://opensea.io/collection/wen-200m";

function renderFoot() {
  if (!POOL) return;
  const code = explorer ? `<a class="foot-icon" href="${explorer}/address/${POOL}#code" target="_blank" rel="noopener" title="The pool contract on Etherscan" aria-label="The pool contract on Etherscan">${ETHERSCAN_ICON}</a>` : "";
  const repo = `<a class="foot-icon" href="${REPO}" target="_blank" rel="noopener" title="Source code on GitHub" aria-label="Source code on GitHub">${GITHUB_ICON}</a>`;
  // The collection page only exists for the mainnet pool.
  const opensea = cfg.CHAIN_ID === 1 ? `<a class="foot-icon" href="${COLLECTION}" target="_blank" rel="noopener" title="The tickets on OpenSea" aria-label="The tickets on OpenSea">${OPENSEA_ICON}</a>` : "";
  setHTML(
    "foot",
    `<div><p>Settled from block headers. No oracle, no admin, no fees.</p><p>Not externally audited. The <a href="${REPO}/tree/main/audits" target="_blank" rel="noopener">internal reviews</a> are in the repo. Use at your own risk.</p></div><nav class="foot-links" aria-label="Contract, collection and code">${code}${opensea}${repo}</nav>`,
  );
}

/** Draws the page. Each section on its own: one that fails (bad data from the chain, say) must not
 *  take the rest down, nor leave a button stuck on its spinner. */
function render() {
  for (const section of [pruneCart, renderWallet, renderWalletModal, renderHero, renderStrip, renderTally, renderNews, renderTuner, renderResolve, renderMine, renderMarket, renderBoard, renderFoot]) {
    try {
      section();
    } catch (e) {
      console.error(`${section.name}:`, e);
    }
  }
}

// ------------------------------------------------------------------ boot

// A cart in the link (#slots=a,b,c) comes back.
{
  const m = /#slots=([\d,]+)/.exec(location.hash);
  // Bounded, so a crafted link can't hold dates no clock can show; pruneCart drops the rest once the pool loads.
  if (m) S.cart = [...new Set(m[1].split(",").map(Number).filter((n) => Number.isInteger(n) && n > 0 && n < 2 ** 32))].sort((a, b) => a - b).slice(0, 100);
}
const wheel = createWheel($("wheel"), { label: "Roll the slot, 12 seconds per notch", onTurn: (d) => tuner.step(d) });
const tuner = createTuner({ season: $("season"), link: $("zoomlink") as unknown as SVGSVGElement, dial: $("dial") }, () => tunerModel, onTune);

document.addEventListener("click", (e) => {
  const el = (e.target as HTMLElement).closest<HTMLElement>("[data-act]");
  if (el) {
    e.preventDefault();
    onClick(el.dataset.act!, el);
  }
});
// The Buy bar shows while the dial is on screen but its own Buy button isn't. Pressing it also
// brings the full panel into view, where the wallet list, errors and the receipt appear.
{
  let tunerSeen = false;
  let paySeen = false;
  const update = () => {
    const show = tunerSeen && !paySeen && !!S.live?.salesOpen && !!$("bb-action").innerHTML;
    $("buybar").hidden = !show;
  };
  new IntersectionObserver(([e]) => { tunerSeen = e.isIntersecting; update(); }).observe($("dial"));
  new IntersectionObserver(([e]) => { paySeen = e.isIntersecting; update(); }, { threshold: 0.9 }).observe($("ballot-action"));
  new MutationObserver(update).observe($("bb-action"), { childList: true });
  $("buybar").addEventListener("click", (e) => {
    if ((e.target as HTMLElement).closest("button")) $("ballot-action").scrollIntoView({ behavior: "smooth", block: "center" });
  });
}

// Typing a day, a time or a slot moves the needle there.
$("ro-date").addEventListener("change", () => {
  const v = ($("ro-date") as HTMLInputElement).value;
  const g = pickedGuess();
  if (!v || g === null) return;
  const tod = S.pick === "later" ? 12 * 3600 + 11 : g - dayOf(g);
  tuneTo(Date.parse(`${v}T00:00:00Z`) / 1000 + tod);
});
$("ballot-time").addEventListener("input", () => {
  const v = ($("ballot-time") as HTMLInputElement).value;
  const g = pickedGuess();
  if (!v || g === null || S.pick === "later") return;
  const [h, m, s = 0] = v.split(":").map(Number);
  tuneTo(dayOf(g) + h * 3600 + m * 60 + s, false);
});
$("ballot-slot").addEventListener("change", () => {
  const n = Number(($("ballot-slot") as HTMLInputElement).value);
  if (Number.isInteger(n) && n > 0 && n < 2 ** 32) tuner.set(slotTime(n), true);
});
// The trade form shows the dollar value of what you type.
document.addEventListener("input", (e) => {
  const el = e.target as HTMLInputElement;
  if (el.id !== "trade-amount") return;
  S.tradeInput = el.value;
  const out = document.getElementById("trade-usd");
  const v = Number(el.value);
  if (out) out.textContent = S.usd !== null && v > 0 ? f.dollarsOf(v, S.usd) : "";
});
$("ballot-slot").addEventListener("keydown", (e) => {
  if (e.key === "Enter") ($("ballot-slot") as HTMLInputElement).blur();
});
// Desktop browsers open the native date and time pickers only when asked.
for (const id of ["ro-date", "ballot-time"]) {
  $(id).addEventListener("click", () => {
    try {
      ($(id) as HTMLInputElement).showPicker();
    } catch {
      // Not supported: the field still takes typing.
    }
  });
}
let resizeTimer = 0;
window.addEventListener("resize", () => {
  clearTimeout(resizeTimer);
  resizeTimer = window.setTimeout(() => fitStakes(true), 120);
});
/** The price beside the buy bar's button: what that button would pay. */
function buyBarPrice(): string {
  const live = S.live;
  if (!live || S.pick === null) return "";
  const n = S.cart.length;
  const each = priceAt(nowS());
  if (n) return S.usd === null ? `${(n * each).toPrecision(4)} ETH` : f.dollarsOf(n * each, S.usd);
  const slot = pickedSlot();
  if (slot !== null && slotOwner(slot)) {
    const l = tradable() ? listingOf(BigInt(slot)) : undefined; // the market's Buy pays the listing price
    return l ? `${f.ethNum(l.price)} ETH` : "";
  }
  return live.salesOpen ? meterUsd() || `${each.toPrecision(4)} ETH` : "";
}

// The price meters tick every second without re-rendering the page.
function tickMeters() {
  if (!S.statics) return;
  const m = meter();
  const u = meterUsd();
  for (const el of document.querySelectorAll<HTMLElement>("[data-meter]")) el.innerHTML = m;
  for (const el of document.querySelectorAll<HTMLElement>("[data-meter-usd]")) el.textContent = u;
  const bb = document.getElementById("bb-price");
  if (bb) bb.textContent = buyBarPrice();
  const n = S.cart.length;
  const total = document.getElementById("pay-total");
  if (total) {
    const sum = n * priceAt(nowS());
    total.textContent = n ? `${S.usd === null ? `${sum.toPrecision(4)} ETH` : f.dollarsOf(sum, S.usd)} for ${plural(n, "slot", "slots")}` : "";
  }
  // The stakes line: the ticket in dollars (ETH ticking under it), and what one winning ticket pays.
  const tk = document.getElementById("s-ticket");
  if (tk && S.live) {
    $("s-ticket-eth").innerHTML = `${u ? `<span class="s-eth">${m} ETH</span>` : ""}${climbLine()}`;
    const price = priceAt(nowS());
    const pot = Number(S.live.pot) / 1e18;
    const mult = (pot + price) / price; // your own ticket joins the pot
    const multEl = $("s-mult");
    multEl.textContent = mult >= 1.5 ? `×${mult >= 10 ? Math.round(mult).toLocaleString("en-US") : mult.toFixed(1)}` : "";
    const path = multEl.closest<HTMLElement>(".s-path")!;
    path.classList.toggle("bare", !multEl.textContent);
    path.title = `If the closest guess is yours alone, the pot pays about ${multEl.textContent} the ticket price.`;
  }
}
setInterval(tickMeters, 1000);

/** "0.84" in full, then the next 12 digits stacked small in two rows ("137,264," over "991,234"),
 *  like a supply ticker: the bottom row spins, so you can watch the price climb. */
function stacked(x: number, digits: number, prefix = ""): string {
  const [int, dec] = x.toFixed(digits + 12).split(".");
  const rest = dec.slice(digits);
  const row = (r: string) => `${r.slice(0, 3)},${r.slice(3)}`;
  return `<span class="cd">${prefix}${int}.${dec.slice(0, digits)}<span class="cd-stack" aria-hidden="true"><i>${row(rest.slice(0, 6))},</i><i>${row(rest.slice(6))}</i></span></span>`;
}

// The live ticket price, every frame: [data-live="usd"] in dollars (ETH if the dollar price is
// unknown), [data-live="eth"] in ETH to the wei.
{
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const spin = () => {
    if (S.statics && !document.hidden) {
      const eth = priceAt(nowS());
      for (const el of document.querySelectorAll<HTMLElement>("[data-live]")) {
        const usd = el.dataset.live === "usd" && S.usd !== null;
        el.innerHTML = usd ? stacked(eth * S.usd!, 2, "$") : `${stacked(eth, 6)}${el.dataset.live === "usd" ? `<span class="unit">ETH</span>` : ""}`;
        el.setAttribute("aria-label", usd ? f.dollarsOf(eth, S.usd) : `${eth.toPrecision(6)} ETH`);
      }
    }
    if (reduce) setTimeout(spin, 1000);
    else requestAnimationFrame(spin);
  };
  spin();
}

discover(render);
// The wallet modal closes on Esc (the dialog's own cancel) and on a click outside it.
modal().addEventListener("cancel", (e) => {
  e.preventDefault();
  closeWalletModal(true);
});
modal().addEventListener("click", (e) => {
  if (e.target === modal()) closeWalletModal(true);
});
render();
void restoreWallet();
refreshBlocks();
refreshUsd();
setInterval(refreshUsd, 60_000);
// One poller per chain: mainnet drives the live strip; the pool's chain drives the game state.
if (cfg.CHAIN_ID === 1) {
  client.watchBlockNumber({ emitOnBegin: true, poll: true, pollingInterval: cfg.POLL_MS, onBlockNumber: (n) => { refresh(); refreshBlocks(n); } });
} else {
  mainnetClient.watchBlockNumber({ poll: true, pollingInterval: cfg.POLL_MS, onBlockNumber: (n) => refreshBlocks(n) });
  if (POOL) client.watchBlockNumber({ emitOnBegin: true, poll: true, pollingInterval: cfg.POLL_MS, onBlockNumber: () => refresh() });
}
