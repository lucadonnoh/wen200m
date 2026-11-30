import { defineConfig } from "vite";

// Dev only: `VITE_RPC_URL=/rpc` sends chain requests through this server to a local node, so the
// page also works from other devices on the LAN (their "localhost" isn't this machine).
//
// `VITE_MAINNET_RPC_URL=/mainnet` does the same for mainnet reads, through a token-protected RPC
// (e.g. a homelab rpc-gateway). The token stays in this server process (MAINNET_RPC_TOKEN, never a
// VITE_ variable), so it never reaches the browser.
const mainnetTarget = process.env.MAINNET_RPC_TARGET;
const mainnetToken = process.env.MAINNET_RPC_TOKEN;

export default defineConfig({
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
});
