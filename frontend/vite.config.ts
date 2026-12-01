import { existsSync } from "node:fs";
import { type Plugin, defineConfig, loadEnv } from "vite";

// Dev only: `VITE_RPC_URL=/rpc` sends chain requests through this server to a local node, so the
// page also works from other devices on the LAN (their "localhost" isn't this machine).
//
// `VITE_MAINNET_RPC_URL=/mainnet` does the same for mainnet reads, through a token-protected RPC
// (e.g. a homelab rpc-gateway). The token stays in this server process (MAINNET_RPC_TOKEN, never a
// VITE_ variable), so it never reaches the browser.
const mainnetTarget = process.env.MAINNET_RPC_TARGET;
const mainnetToken = process.env.MAINNET_RPC_TOKEN;

/** A Content-Security-Policy for the built page (not the dev server, whose HMR and local RPCs it
 *  would block). Scripts only from this site and the pinned WalletConnect build (which also has
 *  SRI); no plugins, no <base> tricks, no forms. Static hosts and IPFS can't send headers, so it
 *  goes in a <meta>; frame-ancestors (clickjacking) only works as a header: set it at the host. */
function csp(): Plugin {
  const test = !!process.env.ALLOW_TEST_BUILD; // a local build may talk to anvil over http
  const policy = [
    "default-src 'self'",
    "script-src 'self' https://cdn.jsdelivr.net/npm/@walletconnect/ethereum-provider@2.10.0/dist/index.umd.js",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: https:",
    "font-src 'self' data:",
    `connect-src 'self' https: wss:${test ? " http://127.0.0.1:* http://localhost:* ws://127.0.0.1:* ws://localhost:*" : ""}`,
    "frame-src https://verify.walletconnect.com https://verify.walletconnect.org",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'none'",
  ].join("; ");
  return {
    name: "csp",
    apply: "build",
    transformIndexHtml: (html) => html.replace("<head>", `<head>\n    <meta http-equiv="Content-Security-Policy" content="${policy}" />`),
  };
}

export default defineConfig(({ command, mode }) => {
  // A production build must be the mainnet page. Vite also reads .env.local (a local anvil setup,
  // say) when building, so check what it would bake in. ALLOW_TEST_BUILD=1 builds anything.
  if (command === "build" && !process.env.ALLOW_TEST_BUILD) {
    const env = loadEnv(mode, process.cwd(), "VITE_");
    const problems = [
      env.VITE_CHAIN_ID && env.VITE_CHAIN_ID !== "1" && `VITE_CHAIN_ID is ${env.VITE_CHAIN_ID}, not 1`,
      !/^0x[0-9a-fA-F]{40}$/.test(env.VITE_POOL_ADDRESS ?? "") && `VITE_POOL_ADDRESS is ${env.VITE_POOL_ADDRESS || "missing"}, not an address`,
      !(Number(env.VITE_DEPLOY_BLOCK) > 0) && `VITE_DEPLOY_BLOCK is ${env.VITE_DEPLOY_BLOCK || "missing"}, not a block number`,
      // A same-origin path only works if this site serves it (functions/rpc.ts on Cloudflare Pages).
      ...[env.VITE_RPC_URL, env.VITE_MAINNET_RPC_URL]
        .flatMap((v) => (v ?? "").split(",").map((u) => u.trim()))
        .filter((u) => u.startsWith("/") && !(u === "/rpc" && existsSync("functions/rpc.ts")))
        .map((u) => `${u} is a dev-server proxy path`),
    ].filter(Boolean);
    if (problems.length) throw new Error(`Not a mainnet build: ${problems.join("; ")}. Set them (e.g. in .env.production.local), or ALLOW_TEST_BUILD=1.`);
    // Say what goes in, so a stray value from .env.local can't ship unseen.
    console.log(`Mainnet build: pool ${env.VITE_POOL_ADDRESS}, deploy block ${env.VITE_DEPLOY_BLOCK}, RPCs ${env.VITE_RPC_URL || "the public defaults"}, WalletConnect ${env.VITE_WALLETCONNECT_PROJECT_ID ?? "the default project"}`);
  }
  return {
    // Relative asset paths, so the page also works from a subpath (an IPFS gateway's /ipfs/<cid>/).
    base: "./",
    plugins: [csp()],
    server: {
      proxy: {
        "/rpc": { target: process.env.LOCAL_RPC ?? "http://127.0.0.1:8545", changeOrigin: true, rewrite: () => "/" },
        ...(mainnetTarget
          ? {
              "/mainnet": {
                target: mainnetTarget,
                changeOrigin: true,
                rewrite: () => "/",
                headers: mainnetToken ? { Authorization: `Bearer ${mainnetToken}` } : {},
              },
            }
          : {}),
      },
    },
  };
});
