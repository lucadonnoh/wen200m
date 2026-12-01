import { type Address, isAddress } from "viem";

const env = import.meta.env;

/** The deployed MomentPool. Without it the page explains how to configure one. */
export const POOL = (isAddress(env.VITE_POOL_ADDRESS ?? "") ? env.VITE_POOL_ADDRESS : undefined) as Address | undefined;
export const CHAIN_ID = Number(env.VITE_CHAIN_ID || 1);
/** Use a dedicated RPC in production. The public default is rate limited.
 *  A path like "/rpc" resolves against the page, for the dev proxy in vite.config.ts. */
const rpc = env.VITE_RPC_URL || "https://ethereum-rpc.publicnode.com";
export const RPC_URL: string = rpc.startsWith("/") ? new URL(rpc, window.location.origin).toString() : rpc;
/** WalletConnect (Reown) project, for phone wallets: the same one gwei-names uses. Its allowed
 *  domains must include this site's. Set VITE_WALLETCONNECT_PROJECT_ID to change it, or to empty to
 *  turn WalletConnect off. */
export const WALLETCONNECT_PROJECT_ID: string = env.VITE_WALLETCONNECT_PROJECT_ID ?? "1e8390ef1c1d8a185e035912a1409749";
/** Block the pool was deployed in. Ticket history is read from here. */
export const DEPLOY_BLOCK = BigInt(env.VITE_DEPLOY_BLOCK || 0);
/** The game is about mainnet, so the live gas limit, block strip, ENS names and the Chainlink
 *  ETH/USD price are always read from mainnet, even when the pool runs on a test chain. */
const mainnetRpc: string = env.VITE_MAINNET_RPC_URL || (CHAIN_ID === 1 ? RPC_URL : "https://ethereum-rpc.publicnode.com");
export const MAINNET_RPC_URL: string = mainnetRpc.startsWith("/") ? new URL(mainnetRpc, window.location.origin).toString() : mainnetRpc;
/** Beacon chain genesis times. Blocks only happen at slot times: genesis + 12s × slot.
 *  A local chain mimics mainnet. */
const GENESIS: Record<number, number> = { 1: 1_606_824_023, 11155111: 1_655_733_600, 560048: 1_742_213_400 };
export const BEACON_GENESIS = GENESIS[CHAIN_ID] ?? GENESIS[1];
export const SLOT_SECONDS = 12;
/** How many recent mainnet blocks the live strip shows. */
export const STRIP_BLOCKS = 96;

export const POLL_MS = 4_000;
/** Chainlink ETH/USD on mainnet (EACAggregatorProxy, 8 decimals). */
export const ETH_USD_FEED: Address = "0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419";

export const EXPLORERS: Record<number, string> = {
  1: "https://etherscan.io",
  11155111: "https://sepolia.etherscan.io",
  560048: "https://hoodi.etherscan.io",
};
