// Launch rehearsal on an anvil fork of Sepolia (Glamsterdam, ~200M gas limit). Run it through
// script/rehearse-sepolia-fork.sh, which starts the fork on port 8553, deploys pool A with the real
// deploy script, runs the post-deploy check, then runs this file. See docs/REHEARSAL.md.
//
// Pool A (the launch config, threshold just above the fork's gas limit), on blocks anvil mines:
//   buys, buyMany, buyLater, seed -> warp 9 days -> evm_setBlockGasLimit(threshold) mines the crossing
//   block X -> a sniper buys in X+1 -> proveCrossingNow() in X+2 (path b) -> proveCrossing(header X)
//   via BLOCKHASH (path a) replaces it -> voidLate(sniper) -> finalize after 24h -> claim.
// Pool B (same code, custom config) on REAL Sepolia headers from before the fork point: 23-field
//   Glamsterdam headers, checked against the real EIP-2935 contract state and BLOCKHASH:
//   a late buy and a seed -> prove block F-20, then the earlier F-2000 (EIP-2935) replaces it ->
//   tampered / out-of-window headers rejected -> finalize with no winner -> refundSeed.
// The monitor (monitoring/monitor.mjs --once) runs at each checkpoint and its alerts are asserted.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import {
  type Address,
  type Hex,
  type PublicClient,
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient,
  createTestClient,
  createWalletClient,
  fromRlp,
  http,
  keccak256,
  parseEther,
  toHex,
} from "viem";
import { type PrivateKeyAccount, generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { poolAbi, poolBytecode } from "../src/abi";
import { rawHeader } from "../src/chain";

const need = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`missing env ${k} (run script/rehearse-sepolia-fork.sh)`);
  return v;
};
const ROOT = need("ROOT");
const WORK = need("WORK");
const ANVIL = need("ANVIL_URL");
const SEPOLIA = process.env.SEPOLIA_RPC_URL ?? "https://ethereum-sepolia-rpc.publicnode.com";
const POOL_A = need("POOL") as Address;
const DEPLOY_BLOCK_A = BigInt(need("DEPLOY_BLOCK"));
const FORK_BLOCK = BigInt(need("FORK_BLOCK"));
const HISTORY: Address = "0x0000F90827F1C53a10cb7A02335B175320002935";
const SEPOLIA_GENESIS = 1_655_733_600n;
const DAY = 86_400n;

// The rehearsal must run the code that would ship.
const artifact = JSON.parse(readFileSync(`${ROOT}/out/MomentPool.sol/MomentPool.json`, "utf8"));
assert.equal(poolBytecode.toLowerCase(), artifact.bytecode.object.toLowerCase(), "frontend/src/abi.ts is stale: run npm run abi");

const chain = { ...sepolia, rpcUrls: { default: { http: [ANVIL] } } };
const client = createPublicClient({ chain, transport: http(ANVIL), cacheTime: 0 }) as PublicClient;
const sep = createPublicClient({ chain: sepolia, transport: http(SEPOLIA) }) as PublicClient;
const test = createTestClient({ chain, mode: "anvil", transport: http(ANVIL) });
// Fresh random keys, funded with anvil_setBalance. Not anvil's well-known dev keys: on real Sepolia
// every one of them carries an EIP-7702 delegation to a sweeper that forwards any ETH it receives,
// so on a fork their refunds and payouts vanish (see docs/REHEARSAL.md).
const [alice, bob, carol, dave, erin, sniper, frank, grace, heidi] = Array.from({ length: 9 }, () => privateKeyToAccount(generatePrivateKey()));
const names = new Map<string, string>(
  Object.entries({ alice, bob, carol, dave, erin, sniper, frank, grace, heidi }).map(([n, a]) => [a.address, n]),
);

const summary: Record<string, unknown> = {};
let stepNo = 0;
const step = (title: string) => console.log(`\n== ${++stepNo}. ${title}`);
const ok = (msg: string) => console.log(`   ✓ ${msg}`);

// ------------------------------------------------------------------ helpers

type Fn = (typeof poolAbi)[number] extends infer T ? (T extends { type: "function"; name: infer N } ? N : never) : never;

async function read<T = bigint>(pool: Address, functionName: Fn, args: unknown[] = []): Promise<T> {
  return (await client.readContract({ address: pool, abi: poolAbi, functionName, args } as never)) as T;
}

async function send(who: PrivateKeyAccount, pool: Address, functionName: Fn, args: unknown[] = [], value = 0n) {
  const { request } = await client.simulateContract({ account: who, address: pool, abi: poolAbi, functionName, args, value } as never);
  const hash = await createWalletClient({ account: who, chain, transport: http(ANVIL) }).writeContract(request as never);
  const receipt = await client.waitForTransactionReceipt({ hash });
  assert.equal(receipt.status, "success", `${functionName} failed`);
  return receipt;
}

async function expectRevert(who: PrivateKeyAccount, pool: Address, functionName: Fn, args: unknown[], error: string, value = 0n) {
  try {
    await client.simulateContract({ account: who, address: pool, abi: poolAbi, functionName, args, value } as never);
  } catch (e) {
    const r = (e as BaseError).walk((x) => x instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null;
    assert.equal(r?.data?.errorName, error, `${functionName}: expected ${error}, got ${r?.data?.errorName ?? (e as Error).message}`);
    ok(`${functionName} reverts ${error}`);
    return;
  }
  assert.fail(`${functionName} should revert ${error}`);
}

const slotAt = (ts: bigint, genesis: bigint) => (ts - genesis + 11n) / 12n; // first slot at or after ts
const latest = () => client.getBlock();
const balanceOf = (a: Address) => client.getBalance({ address: a });
const priceWithMargin = async (pool: Address) => {
  const p = await read(pool, "price");
  return p + p / 100n;
};

/** Mines a block at the first slot time at or after `ts` (real blocks only land on slot times). */
async function warpTo(ts: bigint) {
  await test.setNextBlockTimestamp({ timestamp: SEPOLIA_GENESIS + slotAt(ts, SEPOLIA_GENESIS) * 12n });
  await test.mine({ blocks: 1 });
}

/** BLOCKHASH(n) as the EVM sees it right now (an eth_call of tiny init code). */
async function opcodeBlockhash(n: bigint): Promise<Hex> {
  const init = `0x7f${n.toString(16).padStart(64, "0")}4060005260206000f3` as Hex;
  const { data } = await client.call({ data: init });
  return (data ?? "0x") as Hex;
}
/** What the EIP-2935 history contract answers for block n right now. */
async function historyHash(n: bigint): Promise<Hex | "revert"> {
  try {
    const { data } = await client.call({ to: HISTORY, data: toHex(n, { size: 32 }) });
    return (data ?? "0x") as Hex;
  } catch {
    return "revert";
  }
}

function monitor(label: string, pool: Address, deployBlock: bigint, state: string, expect: { exit: number; has?: string[] }) {
  const r = spawnSync(process.execPath, [`${ROOT}/monitoring/monitor.mjs`, "--once"], {
    env: {
      ...process.env,
      RPC_URL: ANVIL,
      POOL: pool,
      DEPLOY_BLOCK: String(deployBlock),
      STATE_FILE: `${WORK}/${state}.json`,
      CONFIRMATIONS: "0",
      STALE_SECONDS: "0", // anvil's clock runs days ahead after the warps
      LARGE_BUY_ETH: "0.05",
      LARGE_BATCH: "5",
      WEBHOOK_URL: "",
    },
    encoding: "utf8",
  });
  const out = `${r.stdout}${r.stderr}`;
  console.log(`   monitor (${label}), exit ${r.status}:`);
  for (const line of out.trim().split("\n")) console.log(`     | ${line.replace(/^\S+Z /, "")}`);
  assert.equal(r.status, expect.exit, `monitor ${label}: exit ${r.status}, expected ${expect.exit}`);
  for (const s of expect.has ?? []) assert.ok(out.includes(s), `monitor ${label}: missing "${s}"`);
  ok(`monitor: exit ${expect.exit}${expect.has?.length ? `, saw ${expect.has.map((s) => `"${s}"`).join(", ")}` : ""}`);
}

// ------------------------------------------------------------------ the run

async function main() {
  const fork = await client.getBlock({ blockNumber: FORK_BLOCK });
  console.log(`anvil fork of Sepolia at block ${FORK_BLOCK} (${new Date(Number(fork.timestamp) * 1000).toISOString()}), gas limit ${fork.gasLimit}`);
  summary.forkBlock = FORK_BLOCK;
  summary.forkGasLimit = fork.gasLimit;
  // Like the real chain: one block per 12s slot. Without this anvil stamps blocks mined in the same
  // wall-clock second with the same time, which no real chain does (and which makes a ticket bought
  // in the block before a proof look late).
  await test.setBlockTimestampInterval({ interval: 12 });
  for (const a of [alice, bob, carol, dave, erin, sniper, frank, grace, heidi]) {
    await test.setBalance({ address: a.address, value: parseEther("100") });
    assert.equal(await client.getCode({ address: a.address }), undefined, "players are plain EOAs");
  }
  await warpTo((await latest()).timestamp + 1n);

  // ---------------------------------------------------------------- what anvil gives us
  step("Probe the fork: real Glamsterdam headers, BLOCKHASH, EIP-2935");
  const realHead = await sep.getBlock({ blockNumber: FORK_BLOCK });
  assert.equal(fork.hash, realHead.hash, "fork head hash == real Sepolia hash");
  const headRaw = await rawHeader(client, FORK_BLOCK);
  const fields = (fromRlp(headRaw) as Hex[]).length;
  ok(`fork head header rebuilt through anvil: ${fields} RLP fields, hashes to the real block hash`);
  assert.equal(fields, 23, "Sepolia headers carry Glamsterdam's two extra fields (23 in all)");
  const h2935Head = await historyHash(FORK_BLOCK);
  const anvilWritesHistory = h2935Head === realHead.hash;
  console.log(`   EIP-2935 for the fork head (written by the first locally mined block): ${anvilWritesHistory ? "correct" : `stale (${h2935Head})`}`);
  summary.anvilWritesEip2935ForLocalBlocks = anvilWritesHistory;
  const localProbe = (await latest()).number;
  if (!anvilWritesHistory) {
    console.log("   -> anvil does not run the EIP-2935 system call for blocks it mines: local blocks are provable only via BLOCKHASH (256 blocks).");
  }

  // ---------------------------------------------------------------- pool B: real headers
  step("Pool B: deploy the same code with a config that covers real Sepolia blocks");
  const R1 = FORK_BLOCK - 20n; // inside BLOCKHASH's 256
  const R2 = FORK_BLOCK - 2000n; // only in EIP-2935
  const R3 = FORK_BLOCK - 9000n; // out of both windows
  const [b1, b2] = await Promise.all([sep.getBlock({ blockNumber: R1 }), sep.getBlock({ blockNumber: R2 })]);
  const hdr1 = await rawHeader(client, R1);
  const hdr2 = await rawHeader(client, R2);
  const hdr3 = await rawHeader(sep, R3);
  assert.equal(keccak256(hdr1), b1.hash);
  assert.equal(keccak256(hdr2), b2.hash);
  ok(`real headers ${R1} and ${R2}: ${(fromRlp(hdr1) as Hex[]).length} fields each, hash to Sepolia's block hashes`);
  const cli = spawnSync("npx", ["tsx", "scripts/header-rlp.ts", String(R2)], { cwd: `${ROOT}/frontend`, env: { ...process.env, RPC_URL: SEPOLIA }, encoding: "utf8" });
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(cli.stdout.trim(), hdr2, "scripts/header-rlp.ts prints the same header");
  ok(`scripts/header-rlp.ts ${R2} prints the same bytes (${cli.stderr.trim().split("\n").pop()})`);
  const thresholdB = b1.gasLimit < b2.gasLimit ? b1.gasLimit : b2.gasLimit;
  const startB = b2.timestamp - 3600n;
  const deadlineB = 1_819_670_400n + 1n; // 2027-08-31, nudged off Sepolia's slot grid as the deploy script does
  const deployB = await createWalletClient({ account: alice, chain, transport: http(ANVIL) }).deployContract({
    abi: poolAbi,
    bytecode: poolBytecode,
    args: [
      {
        name: "rehearsal B",
        symbol: "REHB",
        threshold: thresholdB,
        startTime: startB,
        deadline: deadlineB,
        minHorizon: 7n * DAY,
        doublingPeriod: 7n * DAY,
        basePrice: parseEther("0.0005"),
        capTime: 1_801_267_200n,
        genesisTime: SEPOLIA_GENESIS,
        slotSeconds: 12n,
      },
    ],
  });
  const recB = await client.waitForTransactionReceipt({ hash: deployB });
  const POOL_B = recB.contractAddress as Address;
  ok(`pool B at ${POOL_B}, threshold ${thresholdB} (gas limits: ${R1} -> ${b1.gasLimit}, ${R2} -> ${b2.gasLimit})`);
  summary.poolB = { address: POOL_B, threshold: thresholdB, R1, R2 };

  step("Pool B: a buy after the (already happened) crossing, and a seed");
  const now = (await latest()).timestamp;
  const graceSlot = slotAt(now + 7n * DAY + 300n, SEPOLIA_GENESIS);
  await send(grace, POOL_B, "buy", [graceSlot], await priceWithMargin(POOL_B));
  await send(heidi, POOL_B, "seed", [], parseEther("0.01"));
  ok(`grace bought slot ${graceSlot}; heidi seeded 0.01 ETH`);

  step("Pool B: prove real block R1 = fork-20 (BLOCKHASH path), then the earlier R2 = fork-2000 (EIP-2935)");
  const tip = (await latest()).number;
  const bh1 = await opcodeBlockhash(R1);
  const pathR1 = bh1 === b1.hash ? "BLOCKHASH" : "EIP-2935 (anvil returned no BLOCKHASH for a pre-fork block)";
  console.log(`   R1 is ${tip - R1} blocks back; BLOCKHASH(R1) = ${bh1 === b1.hash ? "real hash" : bh1}: path ${pathR1}`);
  assert.equal(await opcodeBlockhash(R2), `0x${"0".repeat(64)}`, "R2 is past BLOCKHASH's 256");
  assert.equal(await historyHash(R2), b2.hash, "EIP-2935 serves R2's real hash");
  ok(`R2 is ${tip - R2} blocks back: BLOCKHASH returns 0, EIP-2935 returns the real hash`);
  await expectRevert(frank, POOL_B, "proveCrossing", [hdr3], "OutOfWindow");
  const tampered = (hdr2.slice(0, -2) + (hdr2.endsWith("00") ? "01" : "00")) as Hex; // last byte of slotNumber
  await expectRevert(frank, POOL_B, "proveCrossing", [tampered], "NotCanonical");
  const rB1 = await send(frank, POOL_B, "proveCrossing", [hdr1]);
  assert.equal(await read(POOL_B, "crossingBlock"), R1);
  ok(`proveCrossing(header ${R1}) accepted via ${pathR1} (gas ${rB1.gasUsed})`);
  await expectRevert(frank, POOL_B, "proveCrossing", [hdr1], "NotEarlier");
  const rB2 = await send(frank, POOL_B, "proveCrossing", [hdr2]);
  assert.equal(await read(POOL_B, "crossingBlock"), R2);
  assert.equal(await read(POOL_B, "crossingTime"), b2.timestamp);
  ok(`proveCrossing(header ${R2}) accepted via EIP-2935, replaces the later proof (gas ${rB2.gasUsed})`);
  assert.equal(await read<boolean>(POOL_B, "isLate", [graceSlot]), true);
  assert.equal(await read<boolean>(POOL_B, "salesOpen"), false);
  await expectRevert(grace, POOL_B, "buy", [graceSlot + 1n], "SalesClosed", parseEther("0.01"));
  ok("grace's ticket (bought after the real crossing block) is late; sales are closed");
  summary.poolBProofs = { R1: { path: pathR1, gas: rB1.gasUsed }, R2: { path: "EIP-2935", gas: rB2.gasUsed } };

  // ---------------------------------------------------------------- pool A: the launch config
  step("Pool A (deployed by DeployMomentPool.s.sol): read the config");
  const threshold = await read(POOL_A, "threshold");
  const start = await read(POOL_A, "startTime");
  const genesis = await read(POOL_A, "genesisTime");
  assert.equal(genesis, SEPOLIA_GENESIS);
  ok(`threshold ${threshold} (fork gas limit ${fork.gasLimit}), start ${new Date(Number(start) * 1000).toISOString()}, deadline ${await read(POOL_A, "deadline")}`);
  monitor("fresh pool", POOL_A, DEPLOY_BLOCK_A, "monA", { exit: 0, has: ["Gas limit"] });

  step("Pool A: players buy");
  const aliceSlot = slotAt(start + 8n * DAY + DAY / 2n, genesis);
  await send(alice, POOL_A, "buy", [aliceSlot], await priceWithMargin(POOL_A));
  const bobSlots = Array.from({ length: 6 }, (_, i) => slotAt(start + 12n * DAY, genesis) + BigInt(i));
  const pB = await priceWithMargin(POOL_A);
  await send(bob, POOL_A, "buyMany", [bobSlots], pB * 6n);
  await send(carol, POOL_A, "buyLater", [], await priceWithMargin(POOL_A));
  await send(dave, POOL_A, "seed", [], parseEther("0.05"));
  ok(`alice slot ${aliceSlot} (start + 8.5d), bob 6 slots at start + 12d, carol a "not before" ticket, dave seeds 0.05 ETH`);
  await expectRevert(erin, POOL_A, "buy", [aliceSlot], "SlotTaken", parseEther("0.01"));
  await expectRevert(erin, POOL_A, "buy", [slotAt(start + 6n * DAY, genesis)], "GuessTooSoon", parseEther("0.01"));
  await expectRevert(erin, POOL_A, "proveCrossingNow", [], "BelowThreshold");
  monitor("after buys", POOL_A, DEPLOY_BLOCK_A, "monA", { exit: 0, has: ["LARGE BUY: Bought 6 ticket(s)", "Seeded 0.050000 ETH", "not-before #1"] });

  step("Pool A: nine days pass; erin buys a far slot in time");
  await warpTo(start + 9n * DAY);
  const erinSlot = slotAt((await latest()).timestamp + 7n * DAY + 3600n, genesis);
  await send(erin, POOL_A, "buy", [erinSlot], await priceWithMargin(POOL_A));
  ok(`price now ${await read(POOL_A, "price")} wei (~2^(9/7) x base); erin bought slot ${erinSlot}`);

  step("Pool A: the crossing. evm_setBlockGasLimit(threshold) and mine block X");
  await test.setBlockGasLimit({ gasLimit: threshold });
  await test.mine({ blocks: 1 });
  const X = await latest();
  assert.equal(X.gasLimit, threshold);
  ok(`block X = ${X.number}, gasLimit ${X.gasLimit}, time ${new Date(Number(X.timestamp) * 1000).toISOString()}`);
  monitor("crossing block mined, unproven", POOL_A, DEPLOY_BLOCK_A, "monA", { exit: 2, has: [`UNPROVEN CROSSING: block ${X.number}`] });

  step("Pool A: a sniper buys in X+1 (before any proof: the pool can't refuse it)");
  const sniperSlot = slotAt((await latest()).timestamp + 7n * DAY + 120n, genesis);
  const rs = await send(sniper, POOL_A, "buy", [sniperSlot], await priceWithMargin(POOL_A));
  assert.equal(rs.blockNumber, X.number + 1n);
  ok(`sniper bought slot ${sniperSlot} in block ${rs.blockNumber}`);

  step("Pool A, path (b): proveCrossingNow() in X+2");
  const rNow = await send(frank, POOL_A, "proveCrossingNow");
  assert.equal(rNow.blockNumber, X.number + 2n);
  assert.equal(await read(POOL_A, "crossingBlock"), X.number + 2n);
  assert.equal(await read<boolean>(POOL_A, "salesOpen"), false);
  assert.equal(await read<boolean>(POOL_A, "isLate", [sniperSlot]), false, "bought before X+2");
  ok(`crossing recorded at block ${rNow.blockNumber} (gas ${rNow.gasUsed}); sales closed; the sniper is not late yet`);
  monitor("proven at X+2, X provable", POOL_A, DEPLOY_BLOCK_A, "monA", { exit: 2, has: ["CrossingProven", `EARLIER BLOCK PROVABLE: block ${X.number}`] });

  step("Pool A, path (a): proveCrossing(header of X), BLOCKHASH");
  const X2 = await client.getBlock({ blockNumber: X.number + 2n });
  console.log(`   gas limits: X ${X.gasLimit}, X+1 ${(await client.getBlock({ blockNumber: X.number + 1n })).gasLimit}, X+2 ${X2.gasLimit}`);
  await test.mine({ blocks: 1 }); // anvil runs eth_call at the latest block's number; a real tx lands one block later
  const hdrX = await rawHeader(client, X.number);
  assert.equal(keccak256(hdrX), X.hash);
  const hdrBelow = await rawHeader(client, X.number - 1n);
  const hdrNow = await rawHeader(client, X.number + 2n);
  await expectRevert(frank, POOL_A, "proveCrossing", [hdrBelow], "BelowThreshold");
  await expectRevert(frank, POOL_A, "proveCrossing", [hdrNow], "NotEarlier");
  const badX = (hdrX.slice(0, 20) + (hdrX[20] === "0" ? "1" : "0") + hdrX.slice(21)) as Hex; // a parentHash nibble
  await expectRevert(frank, POOL_A, "proveCrossing", [badX], "NotCanonical");
  assert.equal(await opcodeBlockhash(X.number), X.hash);
  const rX = await send(frank, POOL_A, "proveCrossing", [hdrX]);
  assert.equal(await read(POOL_A, "crossingBlock"), X.number);
  assert.equal(await read(POOL_A, "crossingTime"), X.timestamp);
  assert.equal(await read<boolean>(POOL_A, "isLate", [sniperSlot]), true);
  assert.equal(await read<boolean>(POOL_A, "isLate", [erinSlot]), false);
  ok(`header of X (${(fromRlp(hdrX) as Hex[]).length} fields, anvil's Prague format) accepted via BLOCKHASH (gas ${rX.gasUsed}); it replaces X+2; the sniper is now late, erin is not`);
  monitor("proven at X", POOL_A, DEPLOY_BLOCK_A, "monA", { exit: 0, has: [`CrossingProven: block ${X.number}`] });
  summary.poolAProofs = { now: { block: rNow.blockNumber, gas: rNow.gasUsed }, header: { block: X.number, path: "BLOCKHASH", gas: rX.gasUsed } };

  const ll = spawnSync(process.execPath, [`${ROOT}/monitoring/monitor.mjs`, "--list-late"], { env: { ...process.env, RPC_URL: ANVIL, POOL: POOL_A }, encoding: "utf8" });
  assert.equal(ll.status, 0, ll.stderr);
  assert.equal(ll.stdout.trim(), `[${sniperSlot}]`);
  ok(`monitor --list-late prints the voidLate batch: ${ll.stdout.trim()}`);

  step("Pool A: the gas limit dips back; 300 blocks pass; EIP-2935 for local blocks");
  await test.setBlockGasLimit({ gasLimit: fork.gasLimit });
  await test.mine({ blocks: 300 });
  const histX = await historyHash(X.number);
  console.log(`   EIP-2935 for local block X after 300 blocks: ${histX === X.hash ? "correct" : `stale (${histX})`}`);
  assert.equal(await opcodeBlockhash(X.number), `0x${"0".repeat(64)}`);
  if (histX !== X.hash) {
    // The pool reads a stale ring-buffer entry for X, so even X's real header no longer verifies.
    await expectRevert(frank, POOL_A, "proveCrossing", [hdrX], "NotCanonical");
    console.log("   (on real chains every block writes its parent's hash; this is an anvil limitation, see docs/REHEARSAL.md)");
  }

  step("Pool A: voidLate the sniper; finalize is not due yet");
  await expectRevert(frank, POOL_A, "voidLate", [[aliceSlot]], "NotLate");
  const rv = await send(frank, POOL_A, "voidLate", [[sniperSlot]]);
  assert.equal(await read<boolean>(POOL_A, "voided", [sniperSlot]), true);
  ok(`voidLate([sniper]) (gas ${rv.gasUsed})`);
  await expectRevert(frank, POOL_A, "finalize", [], "NotFinalizable");
  await expectRevert(sniper, POOL_A, "transferFrom", [sniper.address, frank.address, sniperSlot], "NotTransferable");
  ok("tickets are frozen between the proof and finalization");

  step("Pool A: solvency alarm check (anvil_setBalance one wei short, then restored)");
  const potBefore = await balanceOf(POOL_A);
  await test.setBalance({ address: POOL_A, value: potBefore - 1n });
  monitor("balance short by 1 wei", POOL_A, DEPLOY_BLOCK_A, "monA", { exit: 2, has: ["SOLVENCY"] });
  await test.setBalance({ address: POOL_A, value: potBefore });

  step("Pool A: 24h later, finalize()");
  const finalizeAt = await read(POOL_A, "finalizeAt");
  await warpTo(finalizeAt);
  monitor("finalize due", POOL_A, DEPLOY_BLOCK_A, "monA", { exit: 0, has: ["finalize() is callable"] });
  const rf = await send(erin, POOL_A, "finalize");
  assert.equal(await read<boolean>(POOL_A, "finalized"), true);
  assert.equal(await read(POOL_A, "winnerCount"), 1n);
  assert.equal(await read<boolean>(POOL_A, "belowWins"), true);
  assert.equal(await read(POOL_A, "winningSlotBelow"), aliceSlot);
  assert.equal(await read<boolean>(POOL_A, "isWinner", [aliceSlot]), true);
  const dist = await read(POOL_A, "bestDistance");
  ok(`finalized (gas ${rf.gasUsed}): alice's slot ${aliceSlot} wins alone, ${dist}s (${Number(dist) / 3600}h) before the moment`);
  monitor("finalized", POOL_A, DEPLOY_BLOCK_A, "monA", { exit: 0, has: ["Finalized: target", "1 of 1 winning ticket(s) not claimed"] });

  step("Pool A: claim");
  await expectRevert(bob, POOL_A, "claim", [aliceSlot], "NotOwner");
  await expectRevert(bob, POOL_A, "claim", [bobSlots[0]], "NotWinner");
  await expectRevert(bob, POOL_A, "transferFrom", [bob.address, frank.address, bobSlots[0]], "NotTransferable");
  const pot = await balanceOf(POOL_A);
  const before = await balanceOf(alice.address);
  const rc = await send(alice, POOL_A, "claim", [aliceSlot]);
  const after = await balanceOf(alice.address);
  assert.equal(after - before + rc.gasUsed * rc.effectiveGasPrice, pot);
  assert.equal(await balanceOf(POOL_A), 0n);
  assert.equal(await read(POOL_A, "payout"), pot);
  await expectRevert(alice, POOL_A, "claim", [aliceSlot], "AlreadyClaimed");
  ok(`alice claimed the whole pot: ${pot} wei (gas ${rc.gasUsed}); pool balance 0`);
  monitor("claimed", POOL_A, DEPLOY_BLOCK_A, "monA", { exit: 0, has: [`Claimed 0.0`, "by " + alice.address.toLowerCase()] });
  summary.poolA = { address: POOL_A, threshold, crossingBlock: X.number, winner: aliceSlot, pot, finalizeGas: rf.gasUsed, claimGas: rc.gasUsed };

  // ---------------------------------------------------------------- pool B: no winner, seed back
  step("Pool B: finalize with no winner (grace's ticket is late), heidi takes her seed back");
  const deployBlockB = recB.blockNumber;
  const rfB = await send(frank, POOL_B, "finalize");
  assert.equal(await read(POOL_B, "winnerCount"), 0n);
  monitor("pool B finalized", POOL_B, deployBlockB, "monB", { exit: 0, has: ["No ticket can win: seeders can call refundSeed"] });
  const hb = await balanceOf(heidi.address);
  const rr = await send(heidi, POOL_B, "refundSeed", [heidi.address]);
  assert.equal((await balanceOf(heidi.address)) - hb + rr.gasUsed * rr.effectiveGasPrice, parseEther("0.01"));
  const left = await balanceOf(POOL_B);
  ok(`finalized (gas ${rfB.gasUsed}); refundSeed paid heidi 0.01 ETH; ${left} wei (grace's late ticket) stays in the pool, as documented`);
  summary.poolBEnd = { finalizeGas: rfB.gasUsed, stuck: left };

  console.log(`\nREHEARSAL PASSED (${names.size} players, probe block ${localProbe})`);
  writeFileSync(`${WORK}/summary.json`, JSON.stringify(summary, (_, v) => (typeof v === "bigint" ? v.toString() : v), 1));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
