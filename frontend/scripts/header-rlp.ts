// Prints a block's RLP header, rebuilt exactly as the site does it (src/chain.ts rawHeader,
// Glamsterdam fields included) and checked against the block hash. For proving without the site:
//
//   cd frontend
//   H=$(RPC_URL=$MAINNET_RPC_URL npx tsx scripts/header-rlp.ts <blockNumber>)
//   cast send <pool> "proveCrossing(bytes)" $H --rpc-url $MAINNET_RPC_URL --ledger
//
// Don't use `cast block <n> --raw` for this: Foundry 1.5.1 drops Glamsterdam's two new header
// fields, so its output doesn't hash to the block hash on post-Glamsterdam chains.
import { type PublicClient, createPublicClient, http, keccak256 } from "viem";
import { rawHeader } from "../src/chain";

const HISTORY_WINDOW = 8191n;

async function main() {
  const arg = process.argv[2];
  if (!arg || !/^\d+$/.test(arg)) {
    console.error("usage: RPC_URL=<rpc> npx tsx scripts/header-rlp.ts <blockNumber>");
    process.exit(1);
  }
  const n = BigInt(arg);
  const client = createPublicClient({ transport: http(process.env.RPC_URL ?? "https://ethereum-rpc.publicnode.com") }) as PublicClient;
  const [raw, block, tip] = await Promise.all([rawHeader(client, n), client.getBlock({ blockNumber: n }), client.getBlockNumber()]);
  if (keccak256(raw) !== block.hash) throw new Error("rebuilt header does not hash to the block hash");
  const age = tip - n;
  console.error(
    `block ${n}: gasLimit ${block.gasLimit}, time ${new Date(Number(block.timestamp) * 1000).toISOString()}, hash ${block.hash} (matches)`,
  );
  console.error(
    age < HISTORY_WINDOW
      ? `${age} blocks old: provable for about ${HISTORY_WINDOW - age} more blocks (~${(Number(HISTORY_WINDOW - age) * 12 / 3600).toFixed(1)}h)`
      : `${age} blocks old: OUTSIDE the 8191-block history window, proveCrossing will revert OutOfWindow`,
  );
  console.log(raw);
  if (age >= HISTORY_WINDOW) process.exit(2); // printed anyway, but scripts should stop here
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
