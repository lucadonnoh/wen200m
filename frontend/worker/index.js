// gaslimit.fun on Cloudflare: the static site, plus /rpc, which forwards the page's read-only
// JSON-RPC calls to the homelab node (rpc.slopo.net, gateway token "wen200m-site", role wen200m:
// reads only, 3000 calls/min). The token is the Worker secret RPC_TOKEN, so browsers never see it.
// The page falls back to public RPCs when this one fails or is rate limited.
const UPSTREAM = "https://rpc.slopo.net/";
const MAX_BODY = 64 * 1024;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== "/rpc") return env.ASSETS.fetch(request);
    if (request.method !== "POST") return new Response("POST JSON-RPC to /rpc\n", { status: 405, headers: { allow: "POST" } });
    // For this page only: browsers send its Origin with every POST, other sites' pages can't use it.
    if (request.headers.get("Origin") !== url.origin) return new Response("forbidden\n", { status: 403 });
    const body = await request.text();
    if (body.length > MAX_BODY) return new Response("too large\n", { status: 413 });
    const res = await fetch(UPSTREAM, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${env.RPC_TOKEN}` },
      body,
    });
    return new Response(res.body, { status: res.status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
  },
};
