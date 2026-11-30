// Display names for addresses across ENS (.eth), the Gwei Name Service (.gwei) and the Wei Name
// Service (.wei), via @1001-digital/ethereum-names. Names are read from Ethereum mainnet whatever
// chain the pool is on. Presentation only: a name never decides where money goes.
//
// The same rules as calldata-chat: GNS first, then WNS, then ENS; every reverse record is forward-
// verified (the name must resolve back to the address); and a name is shown only as ENSIP-15 writes
// it, so look-alikes (a Cyrillic "а" in "vitalik"), bidi and zero-width tricks can't pass as
// someone else.
import { createEthereumNames } from "@1001-digital/ethereum-names";
import { type Address, type PublicClient, createPublicClient, http } from "viem";
import { mainnet } from "viem/chains";
import { normalize } from "viem/ens";

const ORDER = ["gns", "wns", "ens"] as const;

export function isNormalized(name: string | null | undefined): name is string {
  try {
    return !!name && normalize(name) === name;
  } catch {
    return false;
  }
}

/** Returns a lookup: an address's verified, normalized primary name, or null. Throws if the RPC fails. */
export function createNames(rpcUrl: string): (address: Address) => Promise<string | null> {
  // No CCIP-Read: off-chain gateways would learn which addresses this page shows.
  const client = createPublicClient({
    chain: mainnet,
    transport: http(rpcUrl, { timeout: 8_000, retryCount: 1 }),
    batch: { multicall: true },
    ccipRead: false,
  }) as PublicClient;
  const names = createEthereumNames({ client, verify: true, priority: [...ORDER] });
  return async (address) => {
    const found = await names.lookup(address);
    if (found.status === "error") throw found.matches.find((m) => m.error)?.error ?? new Error("Name lookup failed");
    let name = found.status === "resolved" && found.verified ? found.name : null;
    if (name && !isNormalized(name)) {
      // A look-alike: take the next system's verified name, if that one is clean.
      const all = await names.reverseAll(address);
      name = ORDER.map((id) => all[id]).find(isNormalized) ?? null;
    }
    return name;
  };
}
