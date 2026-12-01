// End-to-end check of the page's data layer (src/chain.ts), without a browser.
//   1. Rebuilds real headers from mainnet and from Sepolia (post-Glamsterdam) and checks their hashes.
//   2. On a local anvil node: deploys a pool, buys tickets, indexes them, raises the block gas limit
//      past the threshold (the "200M" moment), lets a sniper buy right after it, proves the crossing
//      with a header built by the page, finalizes (which finds the winner on-chain, skipping the
//      sniper's late ticket) and claims the pot.
// Usage: anvil --port 8546 & npm run smoke
import assert from "node:assert/strict";
import { type Address, type PublicClient, createPublicClient, createTestClient, createWalletClient, http, keccak256, parseEther } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { foundry, mainnet, sepolia } from "viem/chains";
import { poolAbi, poolBytecode } from "../src/abi";
import { CrossingWatch, MULTICALL3, TicketIndex, gasTrend, rawHeader, readLive, readStatics, readTicketFlags } from "../src/chain";
import { createNames } from "../src/names";

const MAINNET = process.env.MAINNET_RPC_URL ?? "https://ethereum-rpc.publicnode.com";
const SEPOLIA = process.env.SEPOLIA_RPC_URL ?? "https://ethereum-sepolia-rpc.publicnode.com";
const ANVIL = process.env.ANVIL_URL ?? "http://127.0.0.1:8546";
const GENESIS = 1_606_824_023n; // mainnet beacon genesis (anvil runs on real time)

async function headerMatches(name: string, client: PublicClient) {
  const n = (await client.getBlockNumber()) - 3n;
  const raw = await rawHeader(client, n);
  const block = await client.getBlock({ blockNumber: n });
  assert.equal(keccak256(raw), block.hash, `${name} header hash`);
  console.log(`✓ ${name}: rebuilt header for block ${n} hashes to the block hash (${(raw.length - 2) / 2} bytes)`);
}

async function main() {
  await headerMatches("mainnet", createPublicClient({ chain: mainnet, transport: http(MAINNET) }) as PublicClient);
  await headerMatches("sepolia (Glamsterdam)", createPublicClient({ chain: sepolia, transport: http(SEPOLIA) }) as PublicClient);

  // Names: asked of GNS (.gwei), then WNS (.wei), then ENS (.eth), forward-verified, from mainnet.
  const nameOf = createNames(MAINNET);
  assert.equal(await nameOf("0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045"), "vitalik.eth");
  assert.equal(await nameOf("0x000000000000000000000000000000000000dEaD"), null);
  console.log("✓ names: vitalik's address shows as vitalik.eth (GNS and WNS asked first); a nameless one as nothing");

  // ---- local end to end
  // No block-number cache: the test mines blocks and reads them back straight away.
  const client = createPublicClient({ chain: foundry, transport: http(ANVIL), cacheTime: 0 }) as PublicClient;
  const test = createTestClient({ chain: foundry, mode: "anvil", transport: http(ANVIL) });
  const [alice, bob] = [
    privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"),
    privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d"),
  ];
  const wallet = (account: typeof alice) => createWalletClient({ account, chain: foundry, transport: http(ANVIL) });
  // The page batches reads through Multicall3, which every real chain has: give the bare node mainnet's.
  const multicallCode = await createPublicClient({ chain: mainnet, transport: http(MAINNET) }).getCode({ address: MULTICALL3 });
  await test.setCode({ address: MULTICALL3, bytecode: multicallCode! });
  const day = 86_400n;
  const start = (await client.getBlock()).timestamp;
  // The pool wants a deadline off the 12s slot grid, so no slot can tie the "not before" tickets.
  const deadline = start + 400n * day + ((start + 400n * day - GENESIS) % 12n === 0n ? 1n : 0n);
  const gasLimit = (await client.getBlock()).gasLimit;

  const deployHash = await wallet(alice).deployContract({
    abi: poolAbi,
    bytecode: poolBytecode,
    args: [{
      name: "Local Moment", symbol: "LOCAL",
      threshold: gasLimit + 1n, // just above anvil's blocks: the test raises the limit to cross it
      startTime: start, deadline, minHorizon: 7n * day,
      doublingPeriod: 7n * day, capTime: start + 60n * day, basePrice: parseEther("0.0005"),
      genesisTime: GENESIS, slotSeconds: 12n,
    }],
  });
  const deployReceipt = await client.waitForTransactionReceipt({ hash: deployHash });
  const pool = deployReceipt.contractAddress as Address;
  console.log(`✓ deployed local pool at ${pool}`);

  const st = await readStatics(client, pool);
  assert.equal(st.threshold, gasLimit + 1n);
  assert.equal(st.maxPrice > st.basePrice, true);

  // Tickets are slots: buy the first slot at or after a time, and return its id (the slot number).
  const slotAt = (ts: bigint) => (ts - GENESIS + 11n) / 12n;
  const buy = async (who: typeof alice, ts: bigint) => {
    const slot = slotAt(ts);
    const live = await readLive(client, pool);
    const value = live.price + live.price / 100n;
    const { request } = await client.simulateContract({ account: who, address: pool, abi: poolAbi, functionName: "buy", args: [slot], value });
    const hash = await wallet(who).writeContract(request);
    await client.waitForTransactionReceipt({ hash });
    return slot;
  };
  const now = (await client.getBlock()).timestamp;
  const s1 = await buy(alice, now + 8n * day);
  const s2 = await buy(bob, now + 9n * day);
  const s3 = await buy(alice, now + 30n * day);
  // A slot is exclusive: buying it again must fail.
  await assert.rejects(buy(bob, now + 8n * day), /SlotTaken/);

  const index = new TicketIndex(client, pool, deployReceipt.blockNumber);
  await index.sync(await client.getBlockNumber({ cacheTime: 0 }));
  assert.equal(index.list().length, 3);
  assert.equal(index.tickets.get(s2)!.owner, bob.address);

  // Trade ticket 3 to bob; the index must pick up the new owner.
  const tx = await wallet(alice).writeContract({ address: pool, abi: poolAbi, functionName: "transferFrom", args: [alice.address, bob.address, s3] });
  await client.waitForTransactionReceipt({ hash: tx });
  await index.sync(await client.getBlockNumber({ cacheTime: 0 }));
  assert.equal(index.tickets.get(s3)!.owner, bob.address);
  console.log("✓ bought 3 slots (a taken slot is rejected); the index tracks owners through an NFT transfer");

  const trend = await gasTrend(client, st.threshold);
  assert.equal(trend.eta, null); // a flat gas limit below the threshold: no estimate

  // The moment: blocks start meeting the threshold. Before anyone proves it, a sniper buys the
  // earliest slot allowed, about 7 days after the moment: closer to it than alice's 8 days.
  // One watch, as the page keeps: it reads the window once, then only new blocks.
  const watch = new CrossingWatch(client, st.threshold, st.startTime, st.deadline);
  const scan = async () => {
    const b = await client.getBlock();
    return watch.scan(b.number, b.gasLimit);
  };
  assert.equal(await scan(), null);
  await test.increaseTime({ seconds: 60 }); // anvil can stamp blocks within one second alike; mainnet's are 12s apart
  await test.setBlockGasLimit({ gasLimit: st.threshold });
  await test.mine({ blocks: 1 });
  const sniperAt = (await client.getBlock()).timestamp;
  const late = await buy(bob, sniperAt + 7n * day + 600n);

  // Prove the earliest qualifying block, using the header the page would build.
  const crossing = await scan();
  assert.ok(crossing, "expected a qualifying block");
  assert.ok(crossing.timestamp <= sniperAt);
  const header = await rawHeader(client, crossing.number);
  const { request: proveReq } = await client.simulateContract({ account: bob, address: pool, abi: poolAbi, functionName: "proveCrossing", args: [header] });
  await client.waitForTransactionReceipt({ hash: await wallet(bob).writeContract(proveReq) });
  let live = await readLive(client, pool);
  assert.equal(live.crossingTime, crossing.timestamp);
  assert.equal(live.salesOpen, false);
  const isLate = (id: bigint) => client.readContract({ address: pool, abi: poolAbi, functionName: "isLate", args: [id] });
  assert.equal(await isLate(late), true);
  assert.equal(await isLate(s1), false);
  console.log(`✓ proved crossing at block ${crossing.number} with a page-built header; sales closed, the sniper's ticket is late`);

  await test.increaseTime({ seconds: 25 * 3600 });
  await test.mine({ blocks: 1 });
  await client.waitForTransactionReceipt({ hash: await wallet(bob).writeContract({ address: pool, abi: poolAbi, functionName: "finalize" }) });
  live = await readLive(client, pool);
  assert.equal(live.finalized, true);

  // Finalizing found the winner on-chain: the closest guess bought in time is the first slot
  // (alice, 8 days out). The sniper's is closer but late, and nobody had to void it. Nobody submits
  // anything, and the winner can claim right away.
  assert.equal(live.winnerCount, 1n);
  assert.equal(live.aboveWins && live.winningSlotAbove === s1, true);
  assert.equal(live.belowWins, false);
  const flags = await readTicketFlags(client, pool, [s1, s2, late]);
  assert.equal(flags.get(s1)!.winner, true);
  assert.equal(flags.get(s2)!.winner, false);
  assert.equal(flags.get(late)!.winner, false);

  live = await readLive(client, pool);
  const before = await client.getBalance({ address: alice.address });
  const claim = await client.waitForTransactionReceipt({ hash: await wallet(alice).writeContract({ address: pool, abi: poolAbi, functionName: "claim", args: [s1] }) });
  const after = await client.getBalance({ address: alice.address });
  const gasCost = claim.gasUsed * claim.effectiveGasPrice;
  assert.equal(after - before + gasCost, live.pot);
  assert.equal(await client.getBalance({ address: pool }), 0n);
  console.log(`✓ finalized (winner found on-chain) and claimed the whole pot right away (${live.pot} wei)`);
}

main().then(
  () => console.log("smoke: all good"),
  (e) => {
    console.error(e);
    process.exit(1);
  },
);
