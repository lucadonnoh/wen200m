// Seeds a local mainnet fork with Seaport listings and offers on the demo pool's tickets, and checks
// that src/seaport.ts reads them back exactly (live orders kept; filled and cancelled ones dropped).
//
// Usage: anvil --fork-url <mainnet rpc> --chain-id 31337, deploy the pool, buy some tickets, then
//   POOL=0x... FROM_BLOCK=<deploy block> npx tsx scripts/demo-market.ts

import assert from "node:assert/strict";
import { type Address, createPublicClient, createWalletClient, http, parseAbiItem, parseEther } from "viem";
import { foundry } from "viem/chains";
import { poolAbi } from "../src/abi";
import { MarketIndex, SEAPORT, WETH, asComponents, asOrder, listingParams, offerParams, seaportAbi, wethAbi } from "../src/seaport";

const RPC = process.env.ANVIL_URL ?? "http://127.0.0.1:8545";
const POOL = process.env.POOL as Address;
const FROM = BigInt(process.env.FROM_BLOCK ?? "0");
assert.ok(POOL, "set POOL");

const client = createPublicClient({ chain: foundry, transport: http(RPC) });
const wallet = (account: Address) => createWalletClient({ account, chain: foundry, transport: http(RPC) });
const send = async (p: Promise<`0x${string}`>) => {
  const r = await client.waitForTransactionReceipt({ hash: await p });
  assert.equal(r.status, "success");
};
const now = async () => (await client.getBlock()).timestamp;

async function main() {
  const bought = await client.getLogs({ address: POOL, event: parseAbiItem("event Bought(uint256 indexed tokenId, address indexed buyer, uint64 guess, uint256 price)"), fromBlock: FROM });
  const slots = bought.filter((l) => l.args.tokenId! < 1n << 64n).sort((a, b) => Number(a.args.guess! - b.args.guess!));
  const owner = async (id: bigint) => (await client.readContract({ address: POOL, abi: poolAbi, functionName: "ownerOf", args: [id] })) as Address;
  const accounts = await createWalletClient({ chain: foundry, transport: http(RPC) }).getAddresses();

  async function list(id: bigint, eth: string) {
    const seller = await owner(id);
    await send(wallet(seller).writeContract({ address: POOL, abi: poolAbi, functionName: "setApprovalForAll", args: [SEAPORT, true] }));
    const params = listingParams(seller, POOL, id, parseEther(eth), await now());
    await send(wallet(seller).writeContract({ address: SEAPORT, abi: seaportAbi, functionName: "validate", args: [[asOrder(params)]] }));
    return params;
  }

  async function offer(bidder: Address, id: bigint, eth: string) {
    const amount = parseEther(eth);
    await send(wallet(bidder).writeContract({ address: WETH, abi: wethAbi, functionName: "deposit", value: amount }));
    const allowance = await client.readContract({ address: WETH, abi: wethAbi, functionName: "allowance", args: [bidder, SEAPORT] });
    await send(wallet(bidder).writeContract({ address: WETH, abi: wethAbi, functionName: "approve", args: [SEAPORT, allowance + amount] }));
    const params = offerParams(bidder, POOL, id, amount, await now());
    await send(wallet(bidder).writeContract({ address: SEAPORT, abi: seaportAbi, functionName: "validate", args: [[asOrder(params)]] }));
    return params;
  }

  // Three listings and two offers that stay up for the demo.
  const pick = (i: number) => slots[Math.min(i, slots.length - 1)].args.tokenId!;
  await list(pick(2), "0.002");
  await list(pick(7), "0.004");
  await list(pick(10), "0.01");
  await offer(accounts[9], pick(3), "0.0015");
  await offer(accounts[8], pick(7), "0.003");
  console.log("✓ posted 3 listings and 2 WETH offers on Seaport");

  // One listing gets bought, another cancelled: both must drop out.
  const sold = await list(pick(5), "0.001");
  const buyer = accounts[9];
  await send(wallet(buyer).writeContract({ address: SEAPORT, abi: seaportAbi, functionName: "fulfillOrder", args: [asOrder(sold), `0x${"0".repeat(64)}`], value: parseEther("0.001") }));
  assert.equal((await owner(pick(5))).toLowerCase(), buyer.toLowerCase());
  const gone = await list(pick(6), "0.5");
  const counter = await client.readContract({ address: SEAPORT, abi: seaportAbi, functionName: "getCounter", args: [gone.offerer] });
  await send(wallet(gone.offerer).writeContract({ address: SEAPORT, abi: seaportAbi, functionName: "cancel", args: [[asComponents(gone, counter)]] }));
  console.log("✓ a listing was bought through Seaport, another cancelled");

  const index = new MarketIndex(client as never, POOL, FROM);
  await index.sync(await client.getBlockNumber());
  const owners = new Map<bigint, Address>();
  for (const l of slots) owners.set(l.args.tokenId!, await owner(l.args.tokenId!));
  await index.check(await now(), (id) => owners.get(id) ?? null, { canMove: true, show: true }, null);
  const live = index.live.map((o) => `${o.kind} ${o.tokenId} ${o.price}`).sort();
  console.log(live);
  assert.equal(index.live.filter((o) => o.kind === "listing").length, 3);
  assert.equal(index.live.filter((o) => o.kind === "offer").length, 2);
  console.log("✓ the index sees exactly the 3 live listings and 2 live offers");
}

main().then(
  () => console.log("demo market: all good"),
  (e) => {
    console.error(e);
    process.exit(1);
  },
);
