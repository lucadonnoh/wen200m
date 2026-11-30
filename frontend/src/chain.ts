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
] as const;

export async function readStatics(client: PublicClient, pool: Address): Promise<Statics> {
  const v = await Promise.all(
    STATIC_FIELDS.map((functionName) => client.readContract({ address: pool, abi: poolAbi, functionName })),
  );
  const [threshold, startTime, deadline, minHorizon, doublingPeriod, capTime, basePrice, maxPrice, fd] =
    v.map((x) => BigInt(x as bigint | number));
  return { threshold, startTime, deadline, minHorizon, doublingPeriod, capTime, basePrice, maxPrice, noProofDelay: fd };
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

/** Winner and claimed flags for a few tickets (the user's, and the closest). Winners are found
 *  on-chain at finalization, so these are final. */
export async function readTicketFlags(client: PublicClient, pool: Address, ids: bigint[]) {
  const flags = new Map<bigint, { winner: boolean; claimed: boolean }>();
  await Promise.all(
    ids.map(async (id) => {
      const [winner, claimed] = await Promise.all([
        client.readContract({ address: pool, abi: poolAbi, functionName: "isWinner", args: [id] }),
        client.readContract({ address: pool, abi: poolAbi, functionName: "claimed", args: [id] }),
      ]);
      flags.set(id, { winner, claimed });
    }),
  );
  return flags;
}

// ------------------------------------------------------------------ tickets, from events

export type Ticket = { id: bigint; guess: bigint; owner: Address; buyer: Address; price: bigint; block: bigint };

const BOUGHT = parseAbiItem("event Bought(uint256 indexed tokenId, address indexed buyer, uint64 guess, uint256 price)");
const TRANSFER = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 indexed id)");
const LOG_CHUNK = 9_000n; // stays under common getLogs range limits

/** Incrementally indexes Bought and Transfer logs, so owners stay current after NFT trades. */
export class TicketIndex {
  readonly tickets = new Map<bigint, Ticket>();
  private owners = new Map<bigint, Address>();
  private next: bigint;

  constructor(private client: PublicClient, private pool: Address, fromBlock: bigint) {
    this.next = fromBlock;
  }

  async sync(toBlock: bigint) {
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
const SCAN_CHUNK = 64n;

/**
 * Earliest block with gasLimit >= threshold that is still provable (inside the ~27h history window).
 * Walks back from the tip, and stops once the limit is clearly below the threshold.
 */
export async function findEarliestCrossing(
  client: PublicClient,
  threshold: bigint,
  notBefore: bigint,
): Promise<{ number: bigint; timestamp: bigint } | null> {
  const tip = await client.getBlockNumber();
  const floor = tip > HISTORY_WINDOW ? tip - HISTORY_WINDOW : 0n;
  let earliest: { number: bigint; timestamp: bigint } | null = null;
  for (let hi = tip; hi >= floor; hi -= SCAN_CHUNK) {
    const lo = hi - SCAN_CHUNK + 1n > floor ? hi - SCAN_CHUNK + 1n : floor;
    const numbers = Array.from({ length: Number(hi - lo + 1n) }, (_, i) => lo + BigInt(i));
    const blocks = await Promise.all(numbers.map((blockNumber) => client.getBlock({ blockNumber })));
    let max = 0n;
    let beforeStart = false;
    for (const b of blocks) {
      if (b.timestamp < notBefore) { beforeStart = true; continue; }
      if (b.gasLimit > max) max = b.gasLimit;
      if (b.gasLimit >= threshold && (!earliest || b.number < earliest.number)) {
        earliest = { number: b.number, timestamp: b.timestamp };
      }
    }
    if (beforeStart || max * 100n < threshold * 99n || lo === floor) break;
  }
  return earliest;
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
