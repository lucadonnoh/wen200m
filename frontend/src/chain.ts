// Everything the page reads from the chain. No DOM and no env here, so scripts/smoke.ts can run it in Node.
import { type Address, type Hex, type PublicClient, keccak256, parseAbiItem, toRlp } from "viem";
import { poolAbi } from "./abi";

// ------------------------------------------------------------------ pool state

export type Statics = {
  threshold: bigint;
  startTime: bigint;
  deadline: bigint;
  minHorizon: bigint;
  doublingPeriod: bigint;
  capTime: bigint;
  basePrice: bigint;
  maxPrice: bigint;
  noProofDelay: bigint; // without a proof, finalizing waits this long after the deadline
  genesisTime: bigint; // slot ticket times: genesisTime + slot × slotSeconds
  slotSeconds: bigint;
};

const STATIC_FIELDS = [
  "threshold",
  "startTime",
  "deadline",
  "minHorizon",
  "doublingPeriod",
  "capTime",
  "basePrice",
  "maxPrice",
  "NO_PROOF_DELAY",
  "genesisTime",
  "slotSeconds",
] as const;

export async function readStatics(client: PublicClient, pool: Address): Promise<Statics> {
  const v = await Promise.all(
    STATIC_FIELDS.map((functionName) => client.readContract({ address: pool, abi: poolAbi, functionName })),
  );
  const [threshold, startTime, deadline, minHorizon, doublingPeriod, capTime, basePrice, maxPrice, fd, genesisTime, slotSeconds] =
    v.map((x) => BigInt(x as bigint | number));
  return { threshold, startTime, deadline, minHorizon, doublingPeriod, capTime, basePrice, maxPrice, noProofDelay: fd, genesisTime, slotSeconds };
}

export type Live = {
  blockNumber: bigint;
  blockTime: bigint;
  gasLimit: bigint;
  price: bigint;
  salesOpen: boolean;
  ticketsSold: bigint;
  pot: bigint;
  crossingTime: bigint;
  crossingBlock: bigint;
  finalizeAt: bigint;
  finalized: boolean;
  target: bigint;
  bestDistance: bigint; // set at finalization: the winners' distance from the target
  winnerCount: bigint;
  payout: bigint;
  // The winners, as the pool found them at finalization (late tickets never among them).
  belowWins: boolean;
  aboveWins: boolean;
  winningSlotBelow: bigint;
  winningSlotAbove: bigint;
  laterWins: boolean;
  laterCounted: bigint; // "not before" ids LATER_BASE + 1 ..= LATER_BASE + laterCounted win if laterWins
};

const LIVE_FIELDS = [
  "price",
  "salesOpen",
  "ticketsSold",
  "crossingTime",
  "crossingBlock",
  "finalizeAt",
  "finalized",
  "target",
  "bestDistance",
  "winnerCount",
  "payout",
  "belowWins",
  "aboveWins",
  "winningSlotBelow",
  "winningSlotAbove",
  "laterWins",
  "laterCounted",
] as const;

/** One consistent snapshot, all read at the same block. */
export async function readLive(client: PublicClient, pool: Address): Promise<Live> {
  const block = await client.getBlock();
  const at = { blockNumber: block.number };
  const [values, pot] = await Promise.all([
    Promise.all(LIVE_FIELDS.map((functionName) => client.readContract({ address: pool, abi: poolAbi, functionName, ...at }))),
    client.getBalance({ address: pool, ...at }),
  ]);
  const r = Object.fromEntries(LIVE_FIELDS.map((k, i) => [k, values[i]])) as Record<string, unknown>;
  const big = (k: string) => BigInt(r[k] as bigint | number);
  return {
    blockNumber: block.number,
    blockTime: block.timestamp,
    gasLimit: block.gasLimit,
    price: big("price"),
    salesOpen: r.salesOpen as boolean,
    ticketsSold: big("ticketsSold"),
    pot,
    crossingTime: big("crossingTime"),
    crossingBlock: big("crossingBlock"),
    finalizeAt: big("finalizeAt"),
    finalized: r.finalized as boolean,
    target: big("target"),
    bestDistance: big("bestDistance"),
    winnerCount: big("winnerCount"),
    payout: big("payout"),
    belowWins: r.belowWins as boolean,
    aboveWins: r.aboveWins as boolean,
    winningSlotBelow: big("winningSlotBelow"),
    winningSlotAbove: big("winningSlotAbove"),
    laterWins: r.laterWins as boolean,
    laterCounted: big("laterCounted"),
  };
}

/** Winner and claimed flags for a few tickets (the user's). Winners are found on-chain at
 *  finalization, so these are final. One multicall, however many tickets. */
export async function readTicketFlags(client: PublicClient, pool: Address, ids: bigint[]) {
  const flags = new Map<bigint, { winner: boolean; claimed: boolean }>();
  if (!ids.length) return flags;
  const r = await client.multicall({
    multicallAddress: MULTICALL3,
    allowFailure: false,
    contracts: ids.flatMap((id) => [
      { address: pool, abi: poolAbi, functionName: "isWinner", args: [id] } as const,
      { address: pool, abi: poolAbi, functionName: "claimed", args: [id] } as const,
    ]),
  });
  ids.forEach((id, i) => flags.set(id, { winner: r[2 * i] as boolean, claimed: r[2 * i + 1] as boolean }));
  return flags;
}

export const MULTICALL3: Address = "0xcA11bde05977b3631167028862bE2a173976CA11";

// ------------------------------------------------------------------ tickets, from events

export type Ticket = { id: bigint; guess: bigint; owner: Address; buyer: Address; price: bigint; block: bigint };

const BOUGHT = parseAbiItem("event Bought(uint256 indexed tokenId, address indexed buyer, uint64 guess, uint256 price)");
const TRANSFER = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 indexed id)");
const LOG_CHUNK = 9_000n; // stays under common getLogs range limits

/** Incrementally indexes Bought and Transfer logs, so owners stay current after NFT trades. */
const TAIL = 8n; // blocks re-read on every sync: a lagging RPC node may have returned nothing for them

export class TicketIndex {
  readonly tickets = new Map<bigint, Ticket>();
  private owners = new Map<bigint, Address>();
  private next: bigint;
  private synced = -1n;

  constructor(private client: PublicClient, private pool: Address, private fromBlock: bigint) {
    this.next = fromBlock;
  }

  async sync(toBlock: bigint) {
    if (toBlock === this.synced) return;
    // Read the last few blocks again. Replaying them is harmless: tickets are keyed by id, and their
    // transfers come back in order, so each owner ends up as the latest one.
    if (this.next > this.fromBlock + TAIL) this.next -= TAIL;
    while (this.next <= toBlock) {
      const end = this.next + LOG_CHUNK - 1n < toBlock ? this.next + LOG_CHUNK - 1n : toBlock;
      const range = { address: this.pool, fromBlock: this.next, toBlock: end } as const;
      const [bought, transfers] = await Promise.all([
        this.client.getLogs({ ...range, event: BOUGHT }),
        this.client.getLogs({ ...range, event: TRANSFER }),
      ]);
      for (const l of transfers) this.owners.set(l.args.id!, l.args.to!);
      for (const l of bought) {
        const id = l.args.tokenId!;
        this.tickets.set(id, {
          id,
          guess: BigInt(l.args.guess!),
          buyer: l.args.buyer!,
          price: l.args.price!,
          block: l.blockNumber,
          owner: l.args.buyer!,
        });
      }
      this.next = end + 1n;
    }
    this.synced = toBlock;
    for (const t of this.tickets.values()) t.owner = this.owners.get(t.id) ?? t.owner;
  }

  list(): Ticket[] {
    return [...this.tickets.values()];
  }
}

// ------------------------------------------------------------------ recent blocks (the live strip)

export type BlockLite = { number: bigint; timestamp: number; gasLimit: bigint; gasUsed: bigint };

export async function blockRange(client: PublicClient, from: bigint, to: bigint): Promise<BlockLite[]> {
  const numbers = Array.from({ length: Number(to - from + 1n) }, (_, i) => from + BigInt(i));
  const blocks = await Promise.all(numbers.map((blockNumber) => client.getBlock({ blockNumber })));
  return blocks.map((b) => ({ number: b.number, timestamp: Number(b.timestamp), gasLimit: b.gasLimit, gasUsed: b.gasUsed }));
}

/** Gas limit votes in a run of blocks: each block moves the limit toward its proposer's target. */
export function votes(blocks: BlockLite[]) {
  let up = 0;
  let down = 0;
  for (let i = 1; i < blocks.length; i++) {
    if (blocks[i].gasLimit > blocks[i - 1].gasLimit) up++;
    else if (blocks[i].gasLimit < blocks[i - 1].gasLimit) down++;
  }
  return { up, down, total: Math.max(0, blocks.length - 1) };
}

/** Trend from a run of recent blocks (same maths as gasTrend). */
export function trendFrom(blocks: BlockLite[], threshold: bigint): Trend | null {
  if (blocks.length < 2) return null;
  const first = blocks[0];
  const last = blocks[blocks.length - 1];
  const n = Number(last.number - first.number) || 1;
  const drift = (Math.log(Number(last.gasLimit)) - Math.log(Number(first.gasLimit))) / n;
  const upShare = Math.min(1, Math.max(0, (drift * 1024 + 1) / 2));
  const climbing = Number(last.gasLimit) >= Number(first.gasLimit) * CLIMB;
  let eta: number | null = null;
  if (last.gasLimit >= threshold) eta = last.timestamp;
  else if (climbing) eta = last.timestamp + (Math.log(Number(threshold) / Number(last.gasLimit)) / drift) * 12;
  return { gasLimit: last.gasLimit, upShare, eta, climbing };
}

// ------------------------------------------------------------------ gas limit trend

export type Trend = {
  gasLimit: bigint;
  /** Net share of recent proposers voting the limit up (0..1), from the average drift. */
  upShare: number;
  /** Estimated unix time the limit reaches the threshold, or null if it isn't climbing. */
  eta: number | null;
  /** A real climb, not validators jostling around a target: up at least 0.5% across the window. */
  climbing: boolean;
};

const CLIMB = 1.005;

/** Each block moves the limit at most 1/1024 toward the proposer's target. */
export async function gasTrend(client: PublicClient, threshold: bigint, lookback = 256n): Promise<Trend> {
  const latest = await client.getBlock();
  const past = await client.getBlock({ blockNumber: latest.number > lookback ? latest.number - lookback : 0n });
  const blocks = Number(latest.number - past.number) || 1;
  const drift = (Math.log(Number(latest.gasLimit)) - Math.log(Number(past.gasLimit))) / blocks;
  const upShare = Math.min(1, Math.max(0, (drift * 1024 + 1) / 2));
  const climbing = Number(latest.gasLimit) >= Number(past.gasLimit) * CLIMB;
  let eta: number | null = null;
  if (latest.gasLimit >= threshold) eta = Number(latest.timestamp);
  else if (climbing) eta = Number(latest.timestamp) + (Math.log(Number(threshold) / Number(latest.gasLimit)) / drift) * 12;
  return { gasLimit: latest.gasLimit, upShare, eta, climbing };
}

// ------------------------------------------------------------------ proving the crossing

const HISTORY_WINDOW = 8_000n; // EIP-2935 serves 8191 blocks; keep a margin for the tx to land
const SCAN_CHUNK = 32n; // blocks read together near the threshold, where few can be skipped
const DENSE = 8n; // below this many skippable blocks, read in chunks instead of one at a time
const RECHECK = 4n; // the newest blocks are read again each time (reorgs, lagging RPC nodes)
// Each block moves the gas limit by less than 1/1024 of its parent's. Skipping assumes half that
// pace (1/512), so a future fork that loosens the rule a little doesn't make the scan miss a block.
const MAX_STEP = Math.log(1 + 1 / 512);

/** How many blocks after one with gas limit `g` surely stay below `threshold`. */
function blocksBelow(g: bigint, threshold: bigint): bigint {
  if (g >= threshold) return 0n;
  const n = Math.floor(Math.log(Number(threshold) / Number(g)) / MAX_STEP) - 1;
  return n > 0 ? BigInt(n) : 0n;
}

export type Crossing = { number: bigint; timestamp: bigint };

/**
 * A quick answer while the full scan runs: the first block of the run of qualifying blocks that
 * ends at `tip` (walking back from it until a block falls short). The full scan may still find an
 * earlier one, before a dip.
 */
export async function runStart(client: PublicClient, tip: bigint, threshold: bigint, notBefore: bigint, before: bigint): Promise<Crossing | null> {
  const floor = tip > HISTORY_WINDOW ? tip - HISTORY_WINDOW : 0n;
  let earliest: Crossing | null = null;
  for (let hi = tip; hi >= floor; hi -= 8n) {
    const lo = hi - 7n > floor ? hi - 7n : floor;
    const numbers = Array.from({ length: Number(hi - lo + 1n) }, (_, i) => hi - BigInt(i));
    const blocks = await Promise.all(numbers.map((blockNumber) => client.getBlock({ blockNumber })));
    for (const b of blocks) {
      if (b.gasLimit < threshold || b.timestamp < notBefore) return earliest;
      if (b.timestamp < before) earliest = { number: b.number, timestamp: b.timestamp };
    }
    if (lo === floor) break;
  }
  return earliest;
}

/**
 * Finds the earliest block with gasLimit >= threshold that the pool would accept and that is still
 * provable (inside the ~27h history window). Reads each block at most once, apart from the newest
 * few: far below the threshold it skips the blocks that can't reach it yet, and after the first
 * scan it only reads the new ones. Keep one per page.
 */
export class CrossingWatch {
  private cursor: bigint | null = null; // every block below this has been checked
  private anchor: { number: bigint; gasLimit: bigint } | null = null; // the last block read
  private found: Crossing[] = []; // qualifying blocks seen, ascending
  private lastTip = -1n;
  private skipping = true; // off for good once a chain breaks the gas limit rule (a local test chain can)

  constructor(
    private client: PublicClient,
    private threshold: bigint,
    private notBefore: bigint, // the pool's startTime
    private before: bigint, // the pool's deadline
  ) {}

  /** The highest gas limit block `n` can have, given the anchor's, under the rule (with margin). */
  private most(anchor: { number: bigint; gasLimit: bigint }, n: bigint): number {
    return Number(anchor.gasLimit) * Math.exp(MAX_STEP * Number(n - anchor.number));
  }

  private breaksRule() {
    this.skipping = false;
    if (this.cursor !== null && this.anchor && this.cursor > this.anchor.number + 1n) this.cursor = this.anchor.number + 1n;
    this.anchor = null;
    this.lastTip = -1n;
  }

  /** The earliest qualifying block in the window, or null. `tip` is the latest block number and
   *  `tipGasLimit` its gas limit. After a proof only earlier blocks matter: `upTo` stops there. */
  async scan(tip: bigint, tipGasLimit: bigint, upTo: bigint = tip): Promise<Crossing | null> {
    const floor = tip > HISTORY_WINDOW ? tip - HISTORY_WINDOW : 0n;
    // The skips trust the gas limit rule. If the tip climbed faster than it allows (anvil's
    // setBlockGasLimit does), stop skipping and read again what was skipped since the last block read.
    if (this.skipping && this.anchor && tip > this.anchor.number && Number(tipGasLimit) > this.most(this.anchor, tip)) {
      this.breaksRule();
    }
    if (tip !== this.lastTip) {
      const redo = tip > RECHECK ? tip - RECHECK : 0n;
      if (this.cursor !== null && this.cursor > redo) {
        this.cursor = redo;
        this.anchor = null;
        this.found = this.found.filter((c) => c.number < redo);
      }
      if (this.cursor === null || this.cursor < floor) {
        this.cursor = floor;
        this.anchor = null;
      }
      const end = upTo < tip ? upTo : tip;
      for (;;) {
        const cursor: bigint = this.cursor;
        if (cursor > end) break;
        const skip = this.anchor && this.skipping ? this.anchor.number + blocksBelow(this.anchor.gasLimit, this.threshold) : -1n;
        if (cursor <= skip) {
          this.cursor = skip + 1n;
          continue;
        }
        // Far below the threshold one block tells us to skip hundreds: read one at a time. Near it
        // (or on a chain that breaks the rule) nearly every block must be read: read in chunks.
        const dense = !this.skipping || (this.anchor !== null && blocksBelow(this.anchor.gasLimit, this.threshold) < DENSE);
        const from: bigint = cursor;
        const size = dense ? SCAN_CHUNK : 1n;
        const to: bigint = from + size - 1n < end ? from + size - 1n : end;
        const numbers = Array.from({ length: Number(to - from + 1n) }, (_, i) => from + BigInt(i));
        const blocks = await Promise.all(numbers.map((blockNumber) => this.client.getBlock({ blockNumber })));
        if (this.skipping && this.anchor && Number(blocks[0].gasLimit) > this.most(this.anchor, blocks[0].number)) {
          this.breaksRule(); // the blocks skipped to get here may hold a crossing: read them
          continue;
        }
        for (const b of blocks) {
          if (b.gasLimit >= this.threshold && b.timestamp >= this.notBefore && b.timestamp < this.before) {
            this.found.push({ number: b.number, timestamp: b.timestamp });
          }
        }
        const last = blocks[blocks.length - 1];
        this.anchor = { number: last.number, gasLimit: last.gasLimit };
        this.cursor = to + 1n;
      }
      this.lastTip = tip;
    }
    this.found = this.found.filter((c) => c.number >= floor);
    return this.found[0] ?? null;
  }
}

/** Execution-layer header fields in RLP order. Forks only append. */
const HEADER_FIELDS: [string, "data" | "qty"][] = [
  ["parentHash", "data"],
  ["sha3Uncles", "data"],
  ["miner", "data"],
  ["stateRoot", "data"],
  ["transactionsRoot", "data"],
  ["receiptsRoot", "data"],
  ["logsBloom", "data"],
  ["difficulty", "qty"],
  ["number", "qty"],
  ["gasLimit", "qty"],
  ["gasUsed", "qty"],
  ["timestamp", "qty"],
  ["extraData", "data"],
  ["mixHash", "data"],
  ["nonce", "data"],
  ["baseFeePerGas", "qty"], // London
  ["withdrawalsRoot", "data"], // Shanghai
  ["blobGasUsed", "qty"], // Cancun
  ["excessBlobGas", "qty"],
  ["parentBeaconBlockRoot", "data"],
  ["requestsHash", "data"], // Prague
  ["blockAccessListHash", "data"], // Glamsterdam (EIP-7928)
  ["slotNumber", "qty"], // Glamsterdam
];
const REQUIRED_FIELDS = 15;

function qty(v: string): Hex {
  const n = BigInt(v);
  if (n === 0n) return "0x";
  const h = n.toString(16);
  return `0x${h.length % 2 ? "0" : ""}${h}`;
}

/** Rebuilds a header's RLP from eth_getBlockByNumber JSON. The caller checks it against the hash. */
export function buildHeaderRlp(block: Record<string, unknown>): Hex {
  const items: Hex[] = [];
  for (const [i, [key, kind]] of HEADER_FIELDS.entries()) {
    const v = block[key];
    if (typeof v !== "string") {
      if (i < REQUIRED_FIELDS) throw new Error(`block JSON is missing ${key}`);
      break; // older fork: no more fields
    }
    items.push(kind === "qty" ? qty(v) : (v as Hex));
  }
  return toRlp(items);
}

/** The exact header bytes that hash to the block hash, ready for proveCrossing. */
export async function rawHeader(client: PublicClient, number: bigint): Promise<Hex> {
  const tag = `0x${number.toString(16)}` as Hex;
  const block = (await client.request({ method: "eth_getBlockByNumber", params: [tag, false] })) as Record<string, unknown> | null;
  if (!block) throw new Error(`block ${number} not found`);
  const rebuilt = buildHeaderRlp(block);
  if (keccak256(rebuilt) === block.hash) return rebuilt;
  try {
    // Fallback for header fields this page doesn't know about yet (a future fork).
    const raw = (await client.request({ method: "debug_getRawHeader" as "eth_chainId", params: [tag] as never })) as Hex;
    if (keccak256(raw) === block.hash) return raw;
  } catch {
    // RPC doesn't expose the debug namespace
  }
  throw new Error("Couldn't rebuild this block's header. The chain may have new header fields this page doesn't know yet.");
}

// ------------------------------------------------------------------ prices and names (mainnet)

const FEED_ABI = [
  {
    type: "function",
    name: "latestRoundData",
    stateMutability: "view",
    inputs: [],
    outputs: [
      { name: "roundId", type: "uint80" },
      { name: "answer", type: "int256" },
      { name: "startedAt", type: "uint256" },
      { name: "updatedAt", type: "uint256" },
      { name: "answeredInRound", type: "uint80" },
    ],
  },
] as const;

/** USD per ETH from Chainlink, or null if the read fails or the answer is stale. */
export async function ethUsd(mainnet: PublicClient, feed: Address): Promise<number | null> {
  try {
    const [, answer, , updatedAt] = await mainnet.readContract({ address: feed, abi: FEED_ABI, functionName: "latestRoundData" });
    if (answer <= 0n || Date.now() / 1000 - Number(updatedAt) > 6 * 3600) return null;
    return Number(answer) / 1e8;
  } catch {
    return null;
  }
}
