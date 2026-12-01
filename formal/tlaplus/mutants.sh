#!/usr/bin/env bash
# Runs each model mutant (a guard removed from the MODEL, never the contract) and reports which
# property catches it. Usage: ./mutants.sh [base.cfg] (default MC_transfers.cfg)
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
base=${1:-MC_transfers.cfg}
jar=${TLA2TOOLS:-$here/tla2tools.jar}
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
cp "$here"/*.tla "$here/$base" "$work/"; cd "$work"
run() {
  name=$1; shift
  sed -e "s/Mutant = \"none\"/Mutant = \"$name\"/" "$@" "$base" > "mut_$name.cfg"
  out=$(java -XX:+UseParallelGC ${JAVA_OPTS:-} -cp "$jar" tlc2.TLC -workers ${WORKERS:-4} \
        -metadir "st_$name" -config "mut_$name.cfg" MomentPool.tla 2>&1)
  v=$(echo "$out" | grep -E "is violated" | head -1)
  if [ -n "$v" ]; then echo "$name: CAUGHT -> $v (trace of $(echo "$out" | grep -c '^State [0-9]*:') states)"
  elif echo "$out" | grep -q "No error has been found"; then
    echo "$name: NOT CAUGHT ($(echo "$out" | grep 'distinct states found' | tail -1))"
  else echo "$name: ERROR"; echo "$out" | tail -15; fi
  rm -rf "st_$name"
}
run noProofWindow
run noLateSkip
run operatorAfterFinal
run refundWithWinners
run deadlineOnGrid -e "s/DEADLINE = 11/DEADLINE = 10/"
run shortHorizon -e "s/MINH = 4/MINH = 2/"
