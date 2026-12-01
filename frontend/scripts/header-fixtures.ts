// Writes test/fixtures/headers.json: real block headers from every mainnet fork since London, plus
// post-Glamsterdam Sepolia, with the fields the node reports. test/HeaderLib.diff.t.sol checks that
// HeaderLib decodes each one to exactly those fields (a differential test against the client's own
// decoding). The RLP is rebuilt by the site's code and checked against the block hash.
//
// Usage: npx tsx scripts/header-fixtures.ts   (MAINNET_RPC_URL / SEPOLIA_RPC_URL to override)
import { writeFileSync } from "node:fs";
import { type PublicClient, createPublicClient, http, keccak256 } from "viem";
import { mainnet, sepolia } from "viem/chains";
import { rawHeader } from "../src/chain";

const MAINNET = process.env.MAINNET_RPC_URL ?? "https://ethereum-rpc.publicnode.com";
const SEPOLIA = process.env.SEPOLIA_RPC_URL ?? "https://ethereum-sepolia-rpc.publicnode.com";

async function headers(client: PublicClient, label: string, numbers: bigint[]) {
  const out = [];
  for (const n of numbers) {
    const block = await client.getBlock({ blockNumber: n });
    const rlp = await rawHeader(client, n);
    if (keccak256(rlp) !== block.hash) throw new Error(`${label} ${n}: rebuilt header doesn't hash to the block`);
    out.push({
      label: `${label} ${n}`,
      rlp,
      number: Number(block.number),
      gasLimit: Number(block.gasLimit),
      timestamp: Number(block.timestamp),
      baseFee: block.baseFeePerGas!.toString(),
    });
    console.log(`✓ ${label} ${n}`);
  }
  return out;
}

async function main() {
  const main_ = createPublicClient({ chain: mainnet, transport: http(MAINNET) }) as PublicClient;
  const sep = createPublicClient({ chain: sepolia, transport: http(SEPOLIA) }) as PublicClient;
  const tipM = await main_.getBlockNumber();
  const tipS = await sep.getBlockNumber();
  const all = [
    // London (first block with a base fee), Paris (first PoS block), Shanghai, Cancun, Prague, now.
    ...(await headers(main_, "mainnet", [12_965_000n, 15_537_394n, 17_034_870n, 19_426_587n, 22_431_084n, tipM - 64n])),
    // Sepolia runs Glamsterdam: headers carry its new trailing fields.
    ...(await headers(sep, "sepolia", [tipS - 64n, tipS - 1000n])),
  ];
  writeFileSync(new URL("../../test/fixtures/headers.json", import.meta.url), `${JSON.stringify({ headers: all }, null, 1)}\n`);
  console.log(`wrote ${all.length} headers`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
