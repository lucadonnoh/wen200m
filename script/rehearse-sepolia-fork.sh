#!/usr/bin/env bash
# Launch rehearsal on an anvil fork of Sepolia (Glamsterdam rules, ~200M gas limit, real headers).
# Rerunnable: every run starts a fresh fork and writes nothing inside the repo except build output.
#
#   script/rehearse-sepolia-fork.sh            # needs forge/anvil/cast, jq, node, and frontend/node_modules
#
# Env: PORT (default 8553), SEPOLIA_RPC_URL (default publicnode), WORK (default: a new temp dir).
# Steps: fork -> deploy with script/DeployMomentPool.s.sol -> script/VerifyDeployment.s.sol ->
# frontend/scripts/rehearse-sepolia-fork.ts (buys, crossing, both proof paths, real Glamsterdam
# headers via BLOCKHASH and EIP-2935, finalize, claim, refundSeed, monitor checkpoints) -> verify
# again (EXPECT_FRESH=false must pass, EXPECT_FRESH=true must fail). See docs/REHEARSAL.md.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PORT="${PORT:-8553}"
FORK_URL="${SEPOLIA_RPC_URL:-https://ethereum-sepolia-rpc.publicnode.com}"
WORK="${WORK:-$(mktemp -d -t wen200m-rehearsal)}"
ANVIL="http://127.0.0.1:${PORT}"
SEPOLIA_GENESIS=1655733600
mkdir -p "$WORK"
LOG="$WORK/rehearsal.log"
exec > >(tee "$LOG") 2>&1

say() { printf '\n### %s\n' "$*"; }
die() { printf 'REHEARSAL FAILED: %s\n' "$*"; exit 1; }

if lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then die "port $PORT is busy"; fi
[ -d "$ROOT/frontend/node_modules" ] || die "run npm ci in frontend/ first"

say "versions"
echo "commit $(git -C "$ROOT" rev-parse --short HEAD)$(git -C "$ROOT" diff --quiet -- src script || echo ' (src/script modified)')"
forge --version | head -1; anvil --version | head -1; echo "node $(node --version)"; echo "work dir $WORK"

say "1. fork Sepolia on port $PORT"
ANVIL_PID=""
trap '[ -n "$ANVIL_PID" ] && { kill $ANVIL_PID 2>/dev/null || true; wait $ANVIL_PID 2>/dev/null || true; }' EXIT
# Fork a few blocks behind the tip: load-balanced public RPCs can lag by a block or two.
for attempt in 1 2 3; do
  TIP=$(cast block-number --rpc-url "$FORK_URL") || { sleep 3; continue; }
  anvil --fork-url "$FORK_URL" --fork-block-number $((TIP - 4)) --port "$PORT" --silent &
  ANVIL_PID=$!
  for _ in $(seq 1 60); do
    cast block-number --rpc-url "$ANVIL" >/dev/null 2>&1 && break
    kill -0 $ANVIL_PID 2>/dev/null || break
    sleep 1
  done
  cast block-number --rpc-url "$ANVIL" >/dev/null 2>&1 && break
  echo "anvil did not start (attempt $attempt), retrying"; ANVIL_PID=""; sleep 3
done
[ -n "$ANVIL_PID" ] || die "could not start the fork"
FORK_BLOCK=$(cast block-number --rpc-url "$ANVIL")
GAS_LIMIT=$(cast block latest -f gasLimit --rpc-url "$ANVIL")
THRESHOLD=$((GAS_LIMIT * 1011 / 1000)) # just above: passes the deploy script's 99% guard
echo "fork block $FORK_BLOCK, chain $(cast chain-id --rpc-url "$ANVIL"), gas limit $GAS_LIMIT -> THRESHOLD $THRESHOLD"

say "2. deploy with the real deploy script (ALLOW_ANY_CHAIN, Sepolia genesis)"
cd "$ROOT"
# A fresh deployer key, funded on the fork. (anvil's well-known keys carry EIP-7702 sweeper
# delegations on real Sepolia, so they are avoided throughout.)
KEY0=$(cast wallet new --json | jq -r '.[0].private_key')
DEPLOYER=$(cast wallet address "$KEY0")
cast rpc anvil_setBalance "$DEPLOYER" 0x56bc75e2d63100000 --rpc-url "$ANVIL" >/dev/null # 100 ETH
echo "deployer $DEPLOYER (fresh key, code: $(cast code "$DEPLOYER" --rpc-url "$ANVIL"))"
forge build >/dev/null 2>&1 || die "forge build"
DEPLOY_OUT=$(FOUNDRY_BROADCAST="$WORK/broadcast" ALLOW_ANY_CHAIN=true GENESIS=$SEPOLIA_GENESIS THRESHOLD=$THRESHOLD \
  forge script script/DeployMomentPool.s.sol --rpc-url "$ANVIL" --broadcast --private-key "$KEY0" 2>&1) || { echo "$DEPLOY_OUT"; die "deploy"; }
echo "$DEPLOY_OUT" | grep -E "MomentPool:|Price now|Final price"
POOL=$(echo "$DEPLOY_OUT" | grep -oE "MomentPool: 0x[0-9a-fA-F]{40}" | awk '{print $2}')
RUN_JSON="$WORK/broadcast/DeployMomentPool.s.sol/11155111/run-latest.json"
DEPLOY_BLOCK=$(cast to-dec "$(jq -r '.receipts[0].blockNumber' "$RUN_JSON")")
echo "pool $POOL deployed in block $DEPLOY_BLOCK"

say "3. post-deploy verification (fresh pool, deploy block pinned)"
POOL=$POOL DEPLOY_BLOCK=$DEPLOY_BLOCK THRESHOLD=$THRESHOLD GENESIS=$SEPOLIA_GENESIS \
  forge script script/VerifyDeployment.s.sol --rpc-url "$ANVIL" 2>&1 | sed -n '/== Logs ==/,$p' || die "verification of the fresh pool"

say "4. lifecycle"
(cd frontend && ROOT="$ROOT" WORK="$WORK" ANVIL_URL="$ANVIL" POOL="$POOL" DEPLOY_BLOCK="$DEPLOY_BLOCK" FORK_BLOCK="$FORK_BLOCK" \
  SEPOLIA_RPC_URL="$FORK_URL" npx tsx scripts/rehearse-sepolia-fork.ts) || die "lifecycle"

say "5. verification after the lifecycle: code and parameters still pass (EXPECT_FRESH=false)"
POOL=$POOL DEPLOY_BLOCK=$DEPLOY_BLOCK THRESHOLD=$THRESHOLD GENESIS=$SEPOLIA_GENESIS EXPECT_FRESH=false \
  forge script script/VerifyDeployment.s.sol --rpc-url "$ANVIL" 2>&1 | grep -E "FAIL|ALL CHECKS|VERIFICATION" || die "verification (EXPECT_FRESH=false)"

say "6. ...and the fresh-state checks now fail loudly (EXPECT_FRESH=true must exit non-zero)"
if POOL=$POOL THRESHOLD=$THRESHOLD GENESIS=$SEPOLIA_GENESIS forge script script/VerifyDeployment.s.sol --rpc-url "$ANVIL" >"$WORK/verify-used.txt" 2>&1; then
  die "verification passed on a used pool"
fi
grep -E "^\s+FAIL|VERIFICATION FAILED" "$WORK/verify-used.txt" | sed 's/^/  /' | sort -u

say "REHEARSAL PASSED (log: $LOG, summary: $WORK/summary.json)"
