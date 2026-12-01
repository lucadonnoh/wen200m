#!/usr/bin/env bash
# Differential test of MomentPool against the README model (see README.md).
#   ./run.sh                                   # 300 games from seed 1, one anvil on :8551
#   ./run.sh --games 2000 --seed 1000          # more games
#   WORKERS=4 ./run.sh --games 2000 --seed 1   # 4 anvils on :8551, :8571..:8573, seeds split between them
#   ./run.sh --replay results/v1/game-17.json  # replay a recorded game step by step
#   ./run.sh --replay repro/01-later-ids.json  # run a hand-written minimal sequence
# Results: results/<tag>/summary-<seed>.json (+ game-<seed>.json for every game with a discrepancy).
set -euo pipefail
cd "$(dirname "$0")"
ROOT="$(cd ../.. && pwd)"
PORT="${PORT:-8551}"
WORKERS="${WORKERS:-1}"
EXTRA_PORT_BASE="${EXTRA_PORT_BASE:-8570}" # workers 1.. use 8571, 8572, ... (8552/8553 are often taken by forks)
[ -e node_modules ] || ln -s ../../frontend/node_modules node_modules
mkdir -p .build
if [ ! -f .build/out/MomentPool.sol/MomentPool.json ] || [ "$ROOT/src/MomentPool.sol" -nt .build/out/MomentPool.sol/MomentPool.json ] || [ "$ROOT/src/lib/HeaderLib.sol" -nt .build/out/MomentPool.sol/MomentPool.json ]; then
  (cd "$ROOT" && forge build --out formal/model/.build/out --cache-path formal/model/.build/cache src/MomentPool.sol test/utils/HeaderUtils.sol >/dev/null)
fi
PIDS=()
cleanup() { for p in "${PIDS[@]:-}"; do kill "$p" 2>/dev/null || true; done; }
trap cleanup EXIT
start_anvil() { # port
  if lsof -i ":$1" -sTCP:LISTEN >/dev/null 2>&1; then echo "port $1 busy" >&2; exit 1; fi
  anvil --port "$1" --silent --block-base-fee-per-gas 0 --gas-price 0 >/dev/null 2>".build/anvil-$1.err" &
  PIDS+=($!)
  for _ in $(seq 100); do lsof -i ":$1" -sTCP:LISTEN >/dev/null 2>&1 && return; sleep 0.1; done
  echo "anvil on $1 did not start" >&2; exit 1
}
ARGS=("$@")
[ ${#ARGS[@]} -eq 0 ] && ARGS=(--games 300 --seed 1)
if [ "$WORKERS" -le 1 ]; then
  start_anvil "$PORT"
  node_modules/.bin/tsx src/driver.ts --rpc "http://127.0.0.1:$PORT" "${ARGS[@]}"
  exit
fi
# parallel: split --games across workers, each with its own anvil and seed range
GAMES=300; SEED=1; REST=()
while [ $# -gt 0 ]; do
  case "$1" in --games) GAMES="$2"; shift 2;; --seed) SEED="$2"; shift 2;; *) REST+=("$1"); shift;; esac
done
PER=$(( (GAMES + WORKERS - 1) / WORKERS ))
DRIVERS=()
for i in $(seq 0 $((WORKERS - 1))); do
  if [ "$i" -eq 0 ]; then P=$PORT; else P=$((EXTRA_PORT_BASE + i)); fi
  start_anvil "$P"
  node_modules/.bin/tsx src/driver.ts --rpc "http://127.0.0.1:$P" --games "$PER" --seed $((SEED + i * PER)) --quiet "${REST[@]:-}" > ".build/worker-$P.log" 2>&1 &
  DRIVERS+=($!)
done
FAIL=0
for d in "${DRIVERS[@]}"; do wait "$d" || FAIL=1; done
node_modules/.bin/tsx src/summarize.ts "${REST[@]:-}"
exit $FAIL
