// Trading tickets on Seaport 1.6: OpenSea's audited exchange protocol, which charges no fees itself.
// Everything is on-chain, with no order book server and no signatures:
// - The maker posts an order with Seaport's `validate` (allowed without a signature when the maker
//   sends it), so anyone can find it in Seaport's logs.
// - Listings ask for ETH. Offers pay in WETH, which stays in the bidder's wallet until the owner
//   accepts (Seaport pulls it then).
// - Anyone fills an order with `fulfillOrder`; the maker cancels with `cancel`.
// The order shapes here are the ones exercised against the real Seaport in
// test/MomentPool.seaport.t.sol.

import { type Address, type Hash, type Hex, type PublicClient, parseAbi, zeroAddress, zeroHash } from "viem";
import { poolAbi } from "./abi";

export const SEAPORT: Address = "0x0000000000000068F116a894984e2DB1123eB395"; // v1.6, same address on every chain
export const WETH: Address = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2"; // mainnet (and mainnet forks)
const MULTICALL3: Address = "0xcA11bde05977b3631167028862bE2a173976CA11";
const ORDER_LIFETIME = 120n * 86_400n; // orders expire after 120 days unless cancelled or filled sooner

export const seaportAbi = parseAbi([
  "struct OfferItem { uint8 itemType; address token; uint256 identifierOrCriteria; uint256 startAmount; uint256 endAmount; }",
  "struct ConsiderationItem { uint8 itemType; address token; uint256 identifierOrCriteria; uint256 startAmount; uint256 endAmount; address recipient; }",
  "struct OrderParameters { address offerer; address zone; OfferItem[] offer; ConsiderationItem[] consideration; uint8 orderType; uint256 startTime; uint256 endTime; bytes32 zoneHash; uint256 salt; bytes32 conduitKey; uint256 totalOriginalConsiderationItems; }",
  "struct Order { OrderParameters parameters; bytes signature; }",
  "struct OrderComponents { address offerer; address zone; OfferItem[] offer; ConsiderationItem[] consideration; uint8 orderType; uint256 startTime; uint256 endTime; bytes32 zoneHash; uint256 salt; bytes32 conduitKey; uint256 counter; }",
  "function validate(Order[] orders) returns (bool)",
  "function fulfillOrder(Order order, bytes32 fulfillerConduitKey) payable returns (bool)",
  "function cancel(OrderComponents[] orders) returns (bool)",
  "function incrementCounter() returns (uint256 newCounter)",
  "function getCounter(address offerer) view returns (uint256)",
  "function getOrderHash(OrderComponents order) view returns (bytes32)",
  "function getOrderStatus(bytes32 orderHash) view returns (bool isValidated, bool isCancelled, uint256 totalFilled, uint256 totalSize)",
  "event OrderValidated(bytes32 orderHash, OrderParameters orderParameters)",
  "error InvalidTime(uint256 startTime, uint256 endTime)",
  "error OrderIsCancelled(bytes32 orderHash)",
  "error OrderAlreadyFilled(bytes32 orderHash)",
  "error InsufficientNativeTokensSupplied()",
  "error TokenTransferGenericFailure(address token, address from, address to, uint256 identifier, uint256 amount)",
  "error NotTransferable()", // the pool's own rule, bubbled up through Seaport
]);

export const wethAbi = parseAbi([
  "function deposit() payable",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function balanceOf(address who) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
]);

const NATIVE = 0;
const ERC20 = 1;
const ERC721 = 2;

type OfferItem = { itemType: number; token: Address; identifierOrCriteria: bigint; startAmount: bigint; endAmount: bigint };
type ConsiderationItem = OfferItem & { recipient: Address };
export type OrderParams = {
  offerer: Address;
  zone: Address;
  offer: readonly OfferItem[];
  consideration: readonly ConsiderationItem[];
  orderType: number;
  startTime: bigint;
  endTime: bigint;
  zoneHash: Hex;
  salt: bigint;
  conduitKey: Hex;
  totalOriginalConsiderationItems: bigint;
};

/** A live order on one of our tickets: a listing (ETH asked) or an offer (WETH offered). */
export type MarketOrder = {
  kind: "listing" | "offer";
  hash: Hash;
  params: OrderParams;
  maker: Address;
  tokenId: bigint;
  price: bigint; // wei: ETH asked, or WETH offered
};

function salt(): bigint {
  const b = crypto.getRandomValues(new Uint8Array(32));
  return BigInt(`0x${[...b].map((x) => x.toString(16).padStart(2, "0")).join("")}`);
}

function base(maker: Address, now: bigint) {
  return {
    offerer: maker,
    zone: zeroAddress,
    orderType: 0, // FULL_OPEN: anyone can fill it, all at once
    startTime: now - 60n, // a minute of slack for clock skew between the page and the chain
    endTime: now + ORDER_LIFETIME,
    zoneHash: zeroHash,
    salt: salt(),
    conduitKey: zeroHash, // approvals go to Seaport itself, not a conduit
    totalOriginalConsiderationItems: 1n,
  };
}

/** The seller's ticket for `price` ETH, paid to the seller. */
export function listingParams(seller: Address, pool: Address, tokenId: bigint, price: bigint, now: bigint): OrderParams {
  return {
    ...base(seller, now),
    offer: [{ itemType: ERC721, token: pool, identifierOrCriteria: tokenId, startAmount: 1n, endAmount: 1n }],
    consideration: [{ itemType: NATIVE, token: zeroAddress, identifierOrCriteria: 0n, startAmount: price, endAmount: price, recipient: seller }],
  };
}

/** `amount` WETH from the bidder for the ticket, delivered to the bidder. */
export function offerParams(bidder: Address, pool: Address, tokenId: bigint, amount: bigint, now: bigint): OrderParams {
  return {
    ...base(bidder, now),
    offer: [{ itemType: ERC20, token: WETH, identifierOrCriteria: 0n, startAmount: amount, endAmount: amount }],
    consideration: [{ itemType: ERC721, token: pool, identifierOrCriteria: tokenId, startAmount: 1n, endAmount: 1n, recipient: bidder }],
  };
}

export function asOrder(params: OrderParams) {
  return { parameters: params, signature: "0x" as Hex };
}

export function asComponents(params: OrderParams, counter: bigint) {
  const { totalOriginalConsiderationItems: _, ...rest } = params;
  return { ...rest, counter };
}

/** Reads a listing or offer on `pool` out of Seaport's OrderParameters; null for anything else,
 *  including orders that look like ours but could never fill (anyone can post any order, and a
 *  junk one must not pass as the best price). Only the shapes this page itself posts pass: a
 *  slot ticket (id below 2^64) for a non-zero amount of ETH or WETH, no conduit, no zone, one
 *  consideration item that the order's hash covers. */
function classify(hash: Hash, p: OrderParams, pool: Address): MarketOrder | null {
  if (p.offer.length !== 1 || p.consideration.length !== 1 || p.orderType !== 0 || p.zone !== zeroAddress) return null;
  if (p.conduitKey !== zeroHash || p.totalOriginalConsiderationItems !== 1n) return null;
  const [o] = p.offer;
  const [c] = p.consideration;
  const same = (a: Address, b: Address) => a.toLowerCase() === b.toLowerCase();
  const ticket = (x: OfferItem) => x.itemType === ERC721 && same(x.token, pool) && x.startAmount === 1n && x.endAmount === 1n && x.identifierOrCriteria < 1n << 64n;
  const fixed = (x: OfferItem) => x.identifierOrCriteria === 0n && x.startAmount === x.endAmount && x.startAmount > 0n;
  if (!same(c.recipient, p.offerer)) return null;
  if (ticket(o) && c.itemType === NATIVE && c.token === zeroAddress && fixed(c)) {
    return { kind: "listing", hash, params: p, maker: p.offerer, tokenId: o.identifierOrCriteria, price: c.startAmount };
  }
  if (o.itemType === ERC20 && same(o.token, WETH) && fixed(o) && ticket(c)) {
    return { kind: "offer", hash, params: p, maker: p.offerer, tokenId: c.identifierOrCriteria, price: o.startAmount };
  }
  return null;
}

const LOG_CHUNK = 9_000n;

/** Finds every order posted for our tickets in Seaport's logs, and keeps the ones that can still be filled. */
/** Whether one order would go through right now: started and not expired, not cancelled or filled,
 *  posted under the maker's current counter, and (for an offer) the bidder still has the WETH and
 *  the allowance. The ticket side (owner, approval) is checked by the caller. */
export async function stillFillable(client: PublicClient, o: MarketOrder, now: bigint): Promise<boolean> {
  if (o.params.startTime > now || o.params.endTime <= now) return false;
  const [status, counter, balance, allowance] = await client.multicall({
    multicallAddress: MULTICALL3,
    allowFailure: false,
    contracts: [
      { address: SEAPORT, abi: seaportAbi, functionName: "getOrderStatus", args: [o.hash] },
      { address: SEAPORT, abi: seaportAbi, functionName: "getCounter", args: [o.maker] },
      { address: WETH, abi: wethAbi, functionName: "balanceOf", args: [o.maker] },
      { address: WETH, abi: wethAbi, functionName: "allowance", args: [o.maker, SEAPORT] },
    ],
  });
  const [validated, cancelled, filled] = status as readonly [boolean, boolean, bigint, bigint];
  if (!validated || cancelled || filled > 0n) return false;
  const hash = await client.readContract({ address: SEAPORT, abi: seaportAbi, functionName: "getOrderHash", args: [asComponents(o.params, counter as bigint)] });
  if (hash !== o.hash) return false;
  return o.kind === "listing" || ((balance as bigint) >= o.price && (allowance as bigint) >= o.price);
}

/** Why one of your open orders can't fill right now. It's still valid on Seaport, so it comes
 *  back to life if that changes (you get the ticket back, re-approve Seaport, add WETH). */
export type Dormant = "not yet started" | "trading paused" | "not your ticket now" | "Seaport not approved" | "not enough WETH" | "your own ticket" | "no such ticket" | null;

export type MyOrder = MarketOrder & { dormant: Dormant };

const TAIL = 8n; // blocks re-read on every sync: a lagging RPC node may have returned nothing for them

export class MarketIndex {
  private seen = new Map<Hash, MarketOrder>();
  private next: bigint;
  private synced = -1n;
  /** Orders anyone can fill right now, for the market. */
  live: MarketOrder[] = [];
  /** Every open order of the connected account, fillable now or not, so it can be cancelled. */
  mine: MyOrder[] = [];

  constructor(private client: PublicClient, private pool: Address, private fromBlock: bigint) {
    this.next = fromBlock;
  }

  async sync(toBlock: bigint) {
    if (toBlock === this.synced) return;
    // Read the last few blocks again (orders are keyed by hash, so seeing one twice is harmless).
    if (this.next > this.fromBlock + TAIL) this.next -= TAIL;
    while (this.next <= toBlock) {
      const end = this.next + LOG_CHUNK - 1n < toBlock ? this.next + LOG_CHUNK - 1n : toBlock;
      const logs = await this.client.getContractEvents({ address: SEAPORT, abi: seaportAbi, eventName: "OrderValidated", fromBlock: this.next, toBlock: end });
      for (const l of logs) {
        const order = classify(l.args.orderHash!, l.args.orderParameters as unknown as OrderParams, this.pool);
        if (order) this.seen.set(order.hash, order);
      }
      this.next = end + 1n;
    }
    this.synced = toBlock;
  }

  /**
   * Sorts the orders posted for our tickets.
   * - `canMove`: whether the pool lets a marketplace move tickets at all (free before the first
   *   proof and the deadline, never after). While it does, any open order can still fill.
   * - `show`: whether this page offers trading (it pauses once a 200M block is on chain, before
   *   anyone proves it).
   * `live` keeps the orders that would go through right now: not filled, cancelled or expired, the
   * maker's counter unchanged, a listing's seller still owns the ticket and has approved Seaport,
   * and an offer's bidder still has the WETH and the allowance. `mine` keeps every open order of
   * `me`, fillable now or not, with the reason it can't fill if so.
   */
  async check(now: bigint, owner: (id: bigint) => Address | null, open: { canMove: boolean; show: boolean }, me: Address | null) {
    const orders = open.canMove ? [...this.seen.values()].filter((o) => o.params.endTime > now) : [];
    if (!orders.length) {
      this.live = [];
      this.mine = [];
      return;
    }
    const makers = [...new Set(orders.map((o) => o.maker))];
    const status = await this.client.multicall({
      multicallAddress: MULTICALL3,
      allowFailure: true,
      contracts: [
        ...orders.map((o) => ({ address: SEAPORT, abi: seaportAbi, functionName: "getOrderStatus", args: [o.hash] }) as const),
        ...makers.map((m) => ({ address: SEAPORT, abi: seaportAbi, functionName: "getCounter", args: [m] }) as const),
        ...makers.map((m) => ({ address: this.pool, abi: poolAbi, functionName: "isApprovedForAll", args: [m, SEAPORT] }) as const),
        ...makers.map((m) => ({ address: WETH, abi: wethAbi, functionName: "balanceOf", args: [m] }) as const),
        ...makers.map((m) => ({ address: WETH, abi: wethAbi, functionName: "allowance", args: [m, SEAPORT] }) as const),
      ],
    });
    const n = orders.length;
    const k = makers.length;
    const at = (i: number) => (status[i].status === "success" ? status[i].result : undefined);
    const counter = new Map(makers.map((m, i) => [m, at(n + i) as bigint | undefined]));
    const approved = new Map(makers.map((m, i) => [m, at(n + k + i) as boolean | undefined]));
    const balance = new Map(makers.map((m, i) => [m, (at(n + 2 * k + i) as bigint | undefined) ?? 0n]));
    const allowance = new Map(makers.map((m, i) => [m, (at(n + 3 * k + i) as bigint | undefined) ?? 0n]));

    // An order hash covers the maker's counter: if it moved (cancel-all), the hash no longer matches.
    const hashes = await this.client.multicall({
      multicallAddress: MULTICALL3,
      allowFailure: true,
      contracts: orders.map(
        (o) => ({ address: SEAPORT, abi: seaportAbi, functionName: "getOrderHash", args: [asComponents(o.params, counter.get(o.maker) ?? 0n)] }) as const,
      ),
    });

    const why = (o: MarketOrder): Dormant => {
      const holder = owner(o.tokenId)?.toLowerCase();
      const maker = o.maker.toLowerCase();
      if (!holder) return "no such ticket";
      if (o.params.startTime > now) return "not yet started";
      if (o.kind === "listing") {
        if (holder !== maker) return "not your ticket now";
        if (approved.get(o.maker) !== true) return "Seaport not approved";
      } else {
        if (holder === maker) return "your own ticket";
        if (balance.get(o.maker)! < o.price || allowance.get(o.maker)! < o.price) return "not enough WETH";
      }
      return open.show ? null : "trading paused";
    };
    const me_ = me?.toLowerCase();
    const live: MarketOrder[] = [];
    const mine: MyOrder[] = [];
    orders.forEach((o, i) => {
      const s = at(i) as readonly [boolean, boolean, bigint, bigint] | undefined;
      if (!s || !s[0] || s[1] || s[2] > 0n) return; // not posted, cancelled, or filled
      if (hashes[i].status !== "success" || hashes[i].result !== o.hash) return;
      const dormant = why(o);
      if (dormant === null) live.push(o);
      if (o.maker.toLowerCase() === me_) mine.push({ ...o, dormant });
    });
    this.live = live;
    this.mine = mine;
  }
}
