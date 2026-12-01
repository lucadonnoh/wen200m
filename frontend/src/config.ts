import { type Address, isAddress } from "viem";

const env = import.meta.env;

/** The deployed MomentPool. Without it the page explains how to configure one. */
export const POOL = (isAddress(env.VITE_POOL_ADDRESS ?? "") ? env.VITE_POOL_ADDRESS : undefined) as Address | undefined;
export const CHAIN_ID = Number(env.VITE_CHAIN_ID || 1);
/** Free public mainnet RPCs that answer browsers (CORS) and the page's 9,000-block log queries,
 *  then two that answer only small ones (the page falls back past them on a range error). */
const PUBLIC_RPCS = ["https://ethereum-rpc.publicnode.com", "https://rpc.mevblocker.io", "https://eth.drpc.org", "https://1rpc.io/eth"];
const absolute = (u: string) => (u.startsWith("/") ? new URL(u, window.location.origin).toString() : u);
const list = (v: string | undefined) => (v ?? "").split(",").map((u) => u.trim()).filter(Boolean).map(absolute);
/** The pool's chain, tried in order (each one's failure moves to the next). Comma-separated in
 *  VITE_RPC_URL; a path like "/rpc" resolves against the page (the dev proxy in vite.config.ts). */
export const RPC_URLS: string[] = list(env.VITE_RPC_URL).length ? list(env.VITE_RPC_URL) : PUBLIC_RPCS;
export const RPC_URL: string = RPC_URLS[0];
/** WalletConnect (Reown) project for phone wallets: "wen 200M", allowlisted for gaslimit.fun and
 *  www.gaslimit.fun only. Set VITE_WALLETCONNECT_PROJECT_ID to change it, or to empty to turn
 *  WalletConnect off. */
export const WALLETCONNECT_PROJECT_ID: string = env.VITE_WALLETCONNECT_PROJECT_ID ?? "05581dfb85efb76807c874bd51c9a88d";
/** Block the pool was deployed in. Ticket history is read from here. */
export const DEPLOY_BLOCK = BigInt(env.VITE_DEPLOY_BLOCK || 0);
/** The game is about mainnet, so the live gas limit, block strip, ENS names and the Chainlink
 *  ETH/USD price are always read from mainnet, even when the pool runs on a test chain. */
export const MAINNET_RPC_URLS: string[] = list(env.VITE_MAINNET_RPC_URL).length ? list(env.VITE_MAINNET_RPC_URL) : CHAIN_ID === 1 ? RPC_URLS : PUBLIC_RPCS;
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
