#!/usr/bin/env bash
# Harness sensitivity check: builds mutated COPIES of the contract into .build/mutants/<name>/
# (src/ is never touched) and runs random games against each. A good harness flags every mutant.
#   ./mutants.sh [games-per-mutant]
set -euo pipefail
cd "$(dirname "$0")"
ROOT="$(cd ../.. && pwd)"
GAMES="${1:-40}"
declare -A MUT=(
  [late-strict]='s/_getExtraData(tokenId) >= crossingTime/_getExtraData(tokenId) > crossingTime/'
  [sales-strict]='s/block.timestamp + minHorizon <= deadline/block.timestamp + minHorizon < deadline/'
  [void-any]='s/if (_getExtraData(id) < crossingTime) revert NotLate();//'
  [payout-live]='s/if (amount == 0) amount = payout = address(this).balance \/ winnerCount;/amount = payout = address(this).balance \/ winnerCount;/'
  [operator-after-final]='s/if (finalized \&\& msg.sender != from) revert NotTransferable();//'
  [later-count-incl]='s/if (_getExtraData(LATER_BASE + mid) < t) lo = mid;/if (_getExtraData(LATER_BASE + mid) <= t) lo = mid;/'
)
for name in "${!MUT[@]}"; do
  D=".build/mutants/$name"
  mkdir -p "$D/src/lib"
  cp "$ROOT/src/MomentPool.sol" "$D/src/"; cp "$ROOT/src/lib/HeaderLib.sol" "$D/src/lib/"
  sed -i '' "${MUT[$name]}" "$D/src/MomentPool.sol"
  if cmp -s "$ROOT/src/MomentPool.sol" "$D/src/MomentPool.sol"; then echo "$name: sed did not apply" >&2; exit 1; fi
  (cd "$ROOT" && forge build --out "formal/model/$D/out" --cache-path "formal/model/$D/cache" "formal/model/$D/src/MomentPool.sol" test/utils/HeaderUtils.sol >/dev/null)
  DIFF_BUILD="$PWD/$D/out" PORT="${PORT:-8581}" ./run.sh --games "$GAMES" --seed 30000 --dense --quiet --out "results/mutants/$name" >/dev/null 2>&1 || true
  REP=$(DIFF_BUILD="$PWD/$D/out" PORT="${PORT:-8581}" ./run.sh --repro all 2>/dev/null | grep -E "^(R|S)[0-9]+-" | grep -v "v1: agrees" | awk '{print $1}' | tr '\n' ' ' || true)
  echo "$name: repros/scenarios disagreeing with v1: ${REP:-none}"
  echo "$name: $(node -e "const s=require('./results/mutants/$name/summary-30000.json'); console.log(s.games+' games, '+(s.games-s.clean)+' with discrepancies: '+s.discrepancies.slice(0,3).map(d=>d.count+'x '+d.kind).join(', '))")"
done
