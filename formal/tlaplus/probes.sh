#!/usr/bin/env bash
# Runs every reachability probe in MomentPoolProbes.tla, each on its own, and reports whether TLC
# found it (REACHABLE = a witness trace exists, which is what we want).
# Usage: ./probes.sh [base.cfg] (default MC_transfers.cfg; Probe_LaterShare needs MC_winners.cfg)
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
base=${1:-MC_transfers.cfg}
jar=${TLA2TOOLS:-$here/tla2tools.jar}
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
cp "$here"/*.tla "$here/$base" "$work/"; cd "$work"
for p in $(grep -o '^Probe_[A-Za-z]*' MomentPoolProbes.tla); do
  if grep -q "^$p == \[\]" MomentPoolProbes.tla; then kind=PROPERTIES; else kind=INVARIANTS; fi
  sed -e '/^INVARIANTS/,$d' "$base" > "$p.cfg"
  printf "%s\n    %s\n" "$kind" "$p" >> "$p.cfg"
  out=$(java -XX:+UseParallelGC ${JAVA_OPTS:-} -cp "$jar" tlc2.TLC -workers ${WORKERS:-4} \
        -metadir "st_$p" -config "$p.cfg" MomentPoolProbes.tla 2>&1)
  if echo "$out" | grep -q "is violated"; then
    echo "$p: REACHABLE (witness of $(echo "$out" | grep -c '^State [0-9]*:') states)"
  elif echo "$out" | grep -q "No error has been found"; then
    echo "$p: NOT REACHED"
  else
    echo "$p: ERROR"; echo "$out" | tail -15
  fi
  rm -rf "st_$p"
done
