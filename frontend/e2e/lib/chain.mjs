// Chain access for the tests, independent of the app's own code: our own ABIs (only what the tests
// read), viem clients straight to anvil, and helpers for balances, receipts and time.
import {
  encodeFunctionData,
  getAddress,
  createPublicClient,
  createTestClient,
  decodeEventLog,
  decodeFunctionData,
  http,
  parseAbi,
  zeroAddress,
} from "viem";
import { foundry } from "viem/chains";

export const RPC = process.env.E2E_RPC ?? "http://127.0.0.1:8552";
if (!process.env.E2E_POOL) throw new Error("E2E_POOL is not set: run the tests through e2e/run.sh");
export const POOL = getAddress(process.env.E2E_POOL);
export const DEPLOY_BLOCK = BigInt(process.env.E2E_DEPLOY_BLOCK ?? 0);

export const SEAPORT = "0x0000000000000068F116a894984e2DB1123eB395";
export const WETH = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
export const GENESIS = 1_606_824_023; // mainnet beacon genesis (the deploy script's)
export const SLOT = 12;
export const LATER_BASE = 1n << 64n;

// The anvil dev accounts (unlocked on the fork). Who plays what in the tests.
export const ACCOUNTS = {
  alice: "0x90F79bf6EB2c4f870365E785982E1f101E93b906", // #3
  bob: "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65", // #4
  carol: "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc", // #5
  dave: "0x976EA74026E726554dB657fA54763abd0C3a0aa9", // #6
  erin: "0x14dC79964da2C08b23698B3D3cc7Ca32193d9955", // #7
  frank: "0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8f", // #8
  grace: "0xa0Ee7A142d267C1f36714E4a8F75612F20a79720", // #9
};

export const poolAbi = parseAbi([
  "function buy(uint64 slot) payable returns (uint256)",
  "function buyMany(uint64[] slots) payable returns (uint256)",
  "function buyLater() payable returns (uint256)",
  "function price() view returns (uint256)",
  "function salesOpen() view returns (bool)",
  "function ownerOf(uint256 id) view returns (address)",
  "function balanceOf(address owner) view returns (uint256)",
  "function isApprovedForAll(address owner, address operator) view returns (bool)",
  "function setApprovalForAll(address operator, bool approved)",
  "function deadline() view returns (uint64)",
  "function startTime() view returns (uint64)",
  "function minHorizon() view returns (uint64)",
  "function threshold() view returns (uint256)",
  "function laterSold() view returns (uint256)",
  "function ticketsSold() view returns (uint256)",
  "function crossingTime() view returns (uint64)",
  "function crossingBlock() view returns (uint64)",
  "function finalizeAt() view returns (uint64)",
  "function finalized() view returns (bool)",
  "function target() view returns (uint64)",
  "function winnerCount() view returns (uint256)",
  "function payout() view returns (uint256)",
  "function isWinner(uint256 id) view returns (bool)",
  "function claimed(uint256 id) view returns (bool)",
  "function isLate(uint256 id) view returns (bool)",
  "function proveCrossing(bytes header)",
  "function proveCrossingNow()",
  "function finalize()",
  "function claim(uint256 id)",
  "event Bought(uint256 indexed tokenId, address indexed buyer, uint64 guess, uint256 price)",
  "event Claimed(uint256 indexed tokenId, address indexed to, uint256 amount)",
  "event CrossingProven(uint256 indexed blockNumber, uint64 timestamp, uint256 gasLimit, address prover)",
  "event Finalized(uint64 target, bool reachedBeforeDeadline, uint256 distance, uint256 winnerCount)",
  "event Transfer(address indexed from, address indexed to, uint256 indexed id)",
  "error SlotTaken(uint64 slot)",
]);

export const seaportAbi = parseAbi([
  "struct OfferItem { uint8 itemType; address token; uint256 identifierOrCriteria; uint256 startAmount; uint256 endAmount; }",
  "struct ConsiderationItem { uint8 itemType; address token; uint256 identifierOrCriteria; uint256 startAmount; uint256 endAmount; address recipient; }",
  "struct OrderParameters { address offerer; address zone; OfferItem[] offer; ConsiderationItem[] consideration; uint8 orderType; uint256 startTime; uint256 endTime; bytes32 zoneHash; uint256 salt; bytes32 conduitKey; uint256 totalOriginalConsiderationItems; }",
  "struct Order { OrderParameters parameters; bytes signature; }",
  "struct OrderComponents { address offerer; address zone; OfferItem[] offer; ConsiderationItem[] consideration; uint8 orderType; uint256 startTime; uint256 endTime; bytes32 zoneHash; uint256 salt; bytes32 conduitKey; uint256 counter; }",
  "function validate(Order[] orders) returns (bool)",
  "function fulfillOrder(Order order, bytes32 fulfillerConduitKey) payable returns (bool)",
  "function cancel(OrderComponents[] orders) returns (bool)",
  "function getCounter(address offerer) view returns (uint256)",
  "function getOrderStatus(bytes32 orderHash) view returns (bool isValidated, bool isCancelled, uint256 totalFilled, uint256 totalSize)",
  "event OrderValidated(bytes32 orderHash, OrderParameters orderParameters)",
  "event OrderCancelled(bytes32 orderHash, address indexed offerer, address indexed zone)",
  "event OrderFulfilled(bytes32 orderHash, address indexed offerer, address indexed zone, address recipient, (uint8 itemType, address token, uint256 identifier, uint256 amount)[] offer, (uint8 itemType, address token, uint256 identifier, uint256 amount, address recipient)[] consideration)",
]);

export const wethAbi = parseAbi([
  "function deposit() payable",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function balanceOf(address who) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
]);

export const ITEM = { NATIVE: 0, ERC20: 1, ERC721: 2 };

export const client = createPublicClient({ chain: foundry, transport: http(RPC), cacheTime: 0 });
export const testClient = createTestClient({ chain: foundry, mode: "anvil", transport: http(RPC) });

export async function rpc(method, params = []) {
  const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw Object.assign(new Error(`${method}: ${j.error.message}`), { code: j.error.code, data: j.error.data });
  return j.result;
}

export const read = (functionName, args = [], blockNumber) => client.readContract({ address: POOL, abi: poolAbi, functionName, args, ...(blockNumber !== undefined ? { blockNumber } : {}) });
export const seaport = (functionName, args = []) => client.readContract({ address: SEAPORT, abi: seaportAbi, functionName, args });
export const weth = (functionName, args = []) => client.readContract({ address: WETH, abi: wethAbi, functionName, args });
export const ownerOf = (id) => read("ownerOf", [BigInt(id)]).catch(() => null);
export const balance = (who, blockNumber) => client.getBalance({ address: who, ...(blockNumber !== undefined ? { blockNumber } : {}) });

export const slotTime = (slot) => GENESIS + Number(slot) * SLOT;
/** The first slot at or after a unix time (the UI's "type a time" rule). */
export const slotAtOrAfter = (ts) => Math.ceil((ts - GENESIS) / SLOT);

export async function chainTime() {
  return Number((await client.getBlock()).timestamp);
}

/** A transaction's full cost to its sender: value plus gas (no blobs here). */
export async function txCost(hash) {
  const [tx, r] = await Promise.all([client.getTransaction({ hash }), client.getTransactionReceipt({ hash })]);
  return { tx, receipt: r, gas: r.gasUsed * r.effectiveGasPrice, value: tx.value };
}

export function decodeLogs(receipt, abi, address) {
  const out = [];
  for (const l of receipt.logs) {
    if (address && l.address.toLowerCase() !== address.toLowerCase()) continue;
    try {
      out.push({ ...decodeEventLog({ abi, data: l.data, topics: l.topics }), address: l.address });
    } catch {}
  }
  return out;
}

/** Decodes a wallet request's calldata against whichever of our ABIs matches its `to`. */
export function decodeCall(tx) {
  const to = tx.to?.toLowerCase();
  const abi = to === POOL.toLowerCase() ? poolAbi : to === SEAPORT.toLowerCase() ? seaportAbi : to === WETH.toLowerCase() ? wethAbi : null;
  if (!abi) return { to, functionName: null };
  const d = tx.data && tx.data !== "0x" ? decodeFunctionData({ abi, data: tx.data }) : { functionName: "(none)", args: [] };
  return { to, ...d, value: BigInt(tx.value ?? 0) };
}

export async function boughtBy(buyer) {
  const logs = await client.getLogs({ address: POOL, event: poolAbi.find((x) => x.name === "Bought"), args: { buyer }, fromBlock: DEPLOY_BLOCK });
  return logs.map((l) => ({ id: l.args.tokenId, guess: Number(l.args.guess), price: l.args.price, block: l.blockNumber, tx: l.transactionHash }));
}

export async function allBought() {
  const logs = await client.getLogs({ address: POOL, event: poolAbi.find((x) => x.name === "Bought"), fromBlock: DEPLOY_BLOCK });
  return logs.map((l) => ({ id: l.args.tokenId, buyer: l.args.buyer, guess: Number(l.args.guess), price: l.args.price, block: l.blockNumber }));
}

/** Buys a slot directly (not through the UI), as `from` (an unlocked anvil account). */
export async function buyDirect(from, slot) {
  const price = await read("price");
  const hash = await rpc("eth_sendTransaction", [{ from, to: POOL, value: `0x${((price * 101n) / 100n).toString(16)}`, data: encodeBuy(slot) }]);
  const r = await client.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error(`direct buy of ${slot} reverted`);
  return r;
}

export const encodeBuy = (slot) => encodeFunctionData({ abi: poolAbi, functionName: "buy", args: [BigInt(slot)] });
export const encode = (abi, functionName, args = []) => encodeFunctionData({ abi, functionName, args });

export async function send(from, to, data, value = 0n) {
  const hash = await rpc("eth_sendTransaction", [{ from, to, data, value: `0x${value.toString(16)}` }]);
  const r = await client.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error(`tx to ${to} reverted`);
  return r;
}

export async function mine(n = 1) {
  await rpc("anvil_mine", [`0x${n.toString(16)}`]);
}

export { zeroAddress };
