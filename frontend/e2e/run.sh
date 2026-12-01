#!/usr/bin/env bash
# One command for the browser end-to-end tests:
#   1. an anvil mainnet fork on :8552 (real Seaport 1.6 and WETH), test accounts' EIP-7702 code cleared;
#   2. the pool deployed with the real deploy script (launch config);
#   3. the frontend served by Vite on 127.0.0.1:5181, pointed at that pool;
#   4. the tests in tests/, one file after another (they share the chain);
#   5. everything this script started is stopped, whatever happens.
# Nothing in the repo is written: forge's out/cache/broadcast, Vite's cache and all logs go to a temp dir
# (kept, and printed, if a step fails or E2E_KEEP_WORK=1).
#
# Usage: frontend/e2e/run.sh [test files...]   (default: tests/*.test.mjs)
# Env:   E2E_FORK_URL (default https://ethereum-rpc.publicnode.com; drpc's public endpoint answers an
#        anvil fork with HTTP 429 under load), E2E_MAINNET_RPC_URL (the page's mainnet reads: live gas
#        limit strip, ETH/USD, names; default the same), E2E_ANVIL_PORT (8552), E2E_VITE_PORT (5181), E2E_HEADED=1,
#        E2E_SERVE=1 (start everything, print the env, and wait instead of running tests),
#        E2E_FRONTEND_DIR (serve a patched copy of frontend/, see README), E2E_KEEP_WORK=1.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
# E2E_FRONTEND_DIR: serve another copy of frontend/ (e.g. one with patches/*.diff applied) with the
# same tests; it needs its own e2e/vite.config.e2e.ts and node_modules (a symlink is fine).
FRONTEND="$(cd "${E2E_FRONTEND_DIR:-$HERE/..}" && pwd)"
ANVIL_PORT="${E2E_ANVIL_PORT:-8552}"
VITE_PORT="${E2E_VITE_PORT:-5181}"
FORK_URL="${E2E_FORK_URL:-https://ethereum-rpc.publicnode.com}"
MAINNET_RPC="${E2E_MAINNET_RPC_URL:-https://ethereum-rpc.publicnode.com}"
RPC="http://127.0.0.1:$ANVIL_PORT"
DEPLOYER=0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266 # anvil account 0
WORK="$(mktemp -d "${TMPDIR:-/tmp}/wen200m-e2e.XXXXXX")"
PIDS=()
STATUS=1

if ! command -v node >/dev/null 2>&1 || ! node --version >/dev/null 2>&1; then
  # shellcheck disable=SC1091
  [ -s "$HOME/.nvm/nvm.sh" ] && . "$HOME/.nvm/nvm.sh" >/dev/null 2>&1
fi
for tool in anvil forge cast jq node curl lsof; do
  command -v "$tool" >/dev/null 2>&1 || { echo "missing tool: $tool" >&2; exit 1; }
done

cleanup() {
  for p in "${PIDS[@]:-}"; do [ -n "$p" ] && kill "$p" 2>/dev/null || true; done
  sleep 0.5
  for p in "${PIDS[@]:-}"; do [ -n "$p" ] && kill -9 "$p" 2>/dev/null || true; done
  if [ "$STATUS" -eq 0 ] && [ -z "${E2E_KEEP_WORK:-}" ]; then rm -rf "$WORK"; else echo "logs and artifacts kept in $WORK"; fi
}
trap cleanup EXIT
trap 'exit 130' INT TERM

for port in "$ANVIL_PORT" "$VITE_PORT"; do
  if lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1; then
    echo "port $port is already in use; stop that process or set E2E_ANVIL_PORT / E2E_VITE_PORT" >&2
    exit 1
  fi
done

[ -d "$HERE/node_modules/playwright-core" ] || (cd "$HERE" && PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm install --no-audit --no-fund >/dev/null)

echo "▸ anvil mainnet fork on :$ANVIL_PORT"
anvil --fork-url "$FORK_URL" --chain-id 31337 --port "$ANVIL_PORT" --host 127.0.0.1 --retries 10 --fork-retry-backoff 1500 >"$WORK/anvil.log" 2>&1 &
PIDS+=($!)
for _ in $(seq 1 90); do cast chain-id --rpc-url "$RPC" >/dev/null 2>&1 && break; sleep 1; done
cast chain-id --rpc-url "$RPC" >/dev/null

# On mainnet the well-known anvil accounts carry EIP-7702 "sweeper" delegations: clear them.
for a in $(cast rpc eth_accounts --rpc-url "$RPC" | tr -d '[]" ' | tr ',' ' '); do
  [ "$(cast codesize "$a" --rpc-url "$RPC")" != "0" ] && cast rpc anvil_setCode "$a" 0x --rpc-url "$RPC" >/dev/null
done

echo "▸ deploying the pool (script/DeployMomentPool.s.sol)"
(cd "$REPO" && exec env FOUNDRY_OUT="$WORK/out" FOUNDRY_CACHE_PATH="$WORK/cache" FOUNDRY_BROADCAST="$WORK/broadcast" \
  forge script script/DeployMomentPool.s.sol --rpc-url "$RPC" --broadcast --unlocked --sender "$DEPLOYER" >"$WORK/deploy.log" 2>&1) &
FORGE=$!
PIDS+=("$FORGE")
( sleep 300; kill "$FORGE" 2>/dev/null ) & PIDS+=($!)   # a stuck deploy (e.g. a rate-limited fork) fails the run
wait "$FORGE" || { cat "$WORK/deploy.log" >&2; tail -20 "$WORK/anvil.log" >&2; exit 1; }
RUN="$WORK/broadcast/DeployMomentPool.s.sol/31337/run-latest.json"
POOL="$(jq -r '.receipts[0].contractAddress' "$RUN")"
DEPLOY_BLOCK="$(( $(jq -r '.receipts[0].blockNumber' "$RUN") ))"
echo "  pool $POOL (block $DEPLOY_BLOCK)"

echo "▸ vite on 127.0.0.1:$VITE_PORT"
(cd "$FRONTEND" && exec env E2E_WORK="$WORK" LOCAL_RPC="$RPC" VITE_POOL_ADDRESS="$POOL" VITE_DEPLOY_BLOCK="$DEPLOY_BLOCK" \
  VITE_CHAIN_ID=31337 VITE_RPC_URL=/rpc VITE_MAINNET_RPC_URL="$MAINNET_RPC" VITE_WALLETCONNECT_PROJECT_ID= \
  node node_modules/vite/bin/vite.js --config e2e/vite.config.e2e.ts --host 127.0.0.1 --port "$VITE_PORT" --strictPort \
  >"$WORK/vite.log" 2>&1) &
PIDS+=($!)
for _ in $(seq 1 60); do curl -sf -o /dev/null "http://127.0.0.1:$VITE_PORT/" && break; sleep 0.5; done
curl -sf -o /dev/null "http://127.0.0.1:$VITE_PORT/" || { cat "$WORK/vite.log" >&2; exit 1; }

export E2E_RPC="$RPC" E2E_BASE="http://127.0.0.1:$VITE_PORT/" E2E_POOL="$POOL" E2E_DEPLOY_BLOCK="$DEPLOY_BLOCK" E2E_WORK="$WORK"
if [ -n "${E2E_SERVE:-}" ]; then
  echo "E2E_RPC=$E2E_RPC E2E_BASE=$E2E_BASE E2E_POOL=$E2E_POOL E2E_DEPLOY_BLOCK=$E2E_DEPLOY_BLOCK E2E_WORK=$E2E_WORK"
  echo "serving; Ctrl-C (or kill $$) to stop"
  STATUS=0
  while true; do sleep 5 & wait $!; done
fi

cd "$HERE"
if [ "$#" -gt 0 ]; then FILES=("$@"); else FILES=(tests/*.test.mjs); fi
echo "▸ tests: ${FILES[*]}"
set +e
node --test --test-concurrency=1 --test-reporter=spec "${FILES[@]}" &
TESTS=$!
PIDS+=("$TESTS")
wait "$TESTS"
STATUS=$?
set -e
exit "$STATUS"
