#!/usr/bin/env bash
# Runs TLC on one config. Usage: ./run.sh MC_transfers.cfg [workers]
# Needs Java 11+ and tla2tools.jar (set TLA2TOOLS, or put the jar next to this script).
# TLC runs in a temporary copy, so no states/ or trace files land in the repo.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
cfg=${1:?usage: ./run.sh <config.cfg> [workers]}
workers=${2:-auto}
jar=${TLA2TOOLS:-$here/tla2tools.jar}
[ -f "$jar" ] || { echo "tla2tools.jar not found: set TLA2TOOLS=/path/to/tla2tools.jar" >&2; exit 1; }
spec=MomentPool.tla
case "$cfg" in probe_*|*Probe*) spec=MomentPoolProbes.tla ;; esac
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cp "$here"/*.tla "$here/$cfg" "$work/"
cd "$work"
java -XX:+UseParallelGC ${JAVA_OPTS:-} -cp "$jar" tlc2.TLC -workers "$workers" -metadir "$work/states" \
     -config "$(basename "$cfg")" "$spec"
