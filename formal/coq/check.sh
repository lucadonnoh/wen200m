#!/bin/sh
# Type-checks every proof, then prints the axioms the main theorems rest on.
#
#   ./check.sh                 native coqc if one is on PATH, else Docker
#   COQ_MODE=native ./check.sh  native coqc / Rocq (e.g. `brew install rocq`)
#   COQ_MODE=docker ./check.sh  official image (COQ_IMAGE, default coqorg/coq:8.20)
#
# Guards against runaway proof search:
#   - every .v file sets `Default Timeout 300` (no single command may run > 300s of wall time);
#   - each coqc process gets COQ_CPU_LIMIT CPU seconds (default 600) and is
#     killed if its memory passes COQ_MEM_MB (default 3000 MB);
#   - in Docker, the container is capped at COQ_MEM_MB of memory and 2 CPUs.
set -eu
cd "$(dirname "$0")"

MODE="${COQ_MODE:-auto}"
CPU_LIMIT="${COQ_CPU_LIMIT:-600}"
MEM_MB="${COQ_MEM_MB:-3000}"
IMAGE="${COQ_IMAGE:-coqorg/coq:8.20}"
FILES="Prelude Model Invariant Theorems Examples Assumptions"

if [ "$MODE" = auto ]; then
  if command -v coqc >/dev/null 2>&1; then MODE=native; else MODE=docker; fi
fi

run_coqc() { # $1 = file; runs coqc under the CPU and memory guards
  ( ulimit -t "$CPU_LIMIT" 2>/dev/null || true; exec coqc -Q . MomentPool "$1" ) &
  pid=$!
  while kill -0 "$pid" 2>/dev/null; do
    rss=$(ps -o rss= -p "$pid" 2>/dev/null | tr -d ' ' || true)
    if [ -n "$rss" ] && [ "$rss" -gt $((MEM_MB * 1024)) ]; then
      echo "check.sh: coqc $1 passed ${MEM_MB} MB, killing it" >&2
      kill -9 "$pid" 2>/dev/null || true
    fi
    sleep 1
  done
  wait "$pid"
}

case "$MODE" in
  native)
    coqc --version | head -1
    for f in $FILES; do
      echo "COQC $f.v"
      run_coqc "$f.v"
    done
    if grep -n "Admitted\|admit\b" Prelude.v Model.v Invariant.v Theorems.v Examples.v; then
      echo "check.sh: found Admitted/admit" >&2; exit 1
    fi
    echo "check.sh: all files checked, no Admitted"
    ;;
  docker)
    docker run --rm --platform linux/amd64 --memory "${MEM_MB}m" --cpus 2 \
      -v "$PWD":/work -w /work "$IMAGE" \
      sh -c "COQ_MODE=native COQ_CPU_LIMIT=$CPU_LIMIT COQ_MEM_MB=$MEM_MB ./check.sh"
    ;;
  *) echo "COQ_MODE must be native, docker or auto" >&2; exit 2 ;;
esac
