#!/usr/bin/env bash
# Runs the Kontrol proofs in formal/kontrol against the repo's src/ in a throwaway work directory
# (Kontrol writes large build folders, so nothing is built inside the repo).
#
#   formal/kontrol/run.sh                 # build, then prove everything in PROOFS below
#   formal/kontrol/run.sh build           # build only
#   formal/kontrol/run.sh prove <name>... # prove the named tests (e.g. prove_claim_atMostOnce)
#   formal/kontrol/run.sh show <name>     # print the KCFG of one proof (after a prove)
#   formal/kontrol/run.sh list            # print the proof names in PROOFS
#
# Env: KONTROL_IMAGE (default below), KONTROL_WORK (default: $TMPDIR/wen200m-kontrol),
#      KONTROL_WORKERS (parallel proofs, default 2), KONTROL_FRONTIER (parallel branches per proof,
#      default 2), KONTROL_ARGS (extra `kontrol prove` flags),
#      KONTROL_MEMORY / KONTROL_CPUS (container caps, default 6g / 4),
#      KONTROL_TIMEOUT (seconds per container run, default 3600; the container is killed after it),
#      KONTROL_NAME (container name, default wen200m-kontrol-<pid>),
#      KONTROL_DETACH=1 (run the container in the background; its log goes to $WORK/logs/<name>.log).
#
# The Docker VM may be shared, so every container is capped (memory, swap, CPUs), has a hard time
# limit, and runs under a fixed name, so it can be stopped with `docker stop <name>` alone.
set -euo pipefail

REPO="$(cd "$(dirname "$0")/../.." && pwd)"
HERE="$REPO/formal/kontrol"
IMAGE="${KONTROL_IMAGE:-runtimeverificationinc/kontrol:ubuntu-jammy-1.0.255}"
WORK="${KONTROL_WORK:-${TMPDIR:-/tmp}/wen200m-kontrol}"
WORKERS="${KONTROL_WORKERS:-2}"
MEMORY="${KONTROL_MEMORY:-6g}"
CPUS="${KONTROL_CPUS:-4}"
TIMEOUT="${KONTROL_TIMEOUT:-3600}"
NAME="${KONTROL_NAME:-wen200m-kontrol-$$}"
CONTRACT=MomentPoolKontrol

PROOFS=(
  prove_claim_atMostOnce
  prove_claim_noReentrantDoubleClaim
  prove_claim_paysExactlyPayout
  prove_claim_revertsWithoutWinners
  prove_refund_revertsWithWinners
  prove_refund_exact
  prove_refund_zeroRecipientReverts
  prove_claim_preservesSolvency
  prove_refund_preservesSolvency
  prove_seed_preservesSolvency
  prove_buy_preservesSolvency
  prove_buyLater_preservesSolvency
  prove_closed_buy
  prove_closed_buyMany
  prove_closed_buyLater
  prove_closed_seed
  prove_closed_finalize
  prove_closed_proveCrossingNow
  prove_closed_proveCrossing
  prove_closed_voidLate
  prove_transferFrom_keepsMoneyState
  prove_erc721_refusesEther
)

sync_work() {
  mkdir -p "$WORK/test" "$WORK/.svm"
  rsync -a --delete "$REPO/src/" "$WORK/src/"
  rsync -a --delete --exclude .git "$REPO/lib/" "$WORK/lib/"
  rm -f "$WORK"/test/*.t.sol
  cp "$HERE"/*.t.sol "$WORK/test/"
  cp "$HERE/foundry.toml" "$WORK/foundry.toml"
}

# Kontrol's kprofile telemetry is switched off, and proofs run without network access. Only the
# build needs the network, the first time, to fetch solc 0.8.30 into $WORK/.svm. K_OPTS caps the
# heap of the two kompile JVMs that `kontrol build` runs in parallel (K's default is 8 GB each).
# `timeout` is PID 1 of the container: when it fires it kills the whole process group (the Python
# driver, kore-rpc-booster, z3), and the container exits.
kontrol() {
  local net=() mode=() cmd="$*"
  [ "${KONTROL_NET:-none}" = none ] && net=(--network none)
  if [ "${KONTROL_DETACH:-0}" = 1 ]; then
    mkdir -p "$WORK/logs"
    mode=(-d)
    cmd="($cmd) > /home/user/work/logs/$NAME.log 2>&1"
    echo "detached: container $NAME, log $WORK/logs/$NAME.log"
  fi
  docker run --rm "${mode[@]}" --platform linux/amd64 "${net[@]}" \
    --name "$NAME" --memory "$MEMORY" --memory-swap "$MEMORY" --cpus "$CPUS" \
    -e KPROFILE_TELEMETRY_DISABLED=true \
    -e K_OPTS="${K_OPTS:--Xms64m -Xmx2500m -Xss32m -XX:+TieredCompilation}" \
    -v "$WORK:/home/user/work" -w /home/user/work \
    -v "$WORK/.svm:/home/user/.svm" \
    "$IMAGE" timeout --kill-after=30 "$TIMEOUT" bash -lc "$cmd"
}

build() {
  sync_work
  KONTROL_NET="${KONTROL_BUILD_NET:-bridge}" kontrol "kontrol build"
}

prove() {
  local args=()
  for t in "$@"; do args+=(--match-test "$CONTRACT.$t"); done
  # --optimize-performance N: no rewrite logging, run to the next branch point per request, no
  # stack checks, smt-timeout 120 s without retries, and N frontier branches per proof in parallel.
  kontrol "kontrol prove ${args[*]} --schedule PRAGUE --workers $WORKERS \
    --optimize-performance ${KONTROL_FRONTIER:-2} --counterexample-information --no-fail-fast \
    --hide-status-bar --xml-test-report ${KONTROL_ARGS:-}"
}

case "${1:-all}" in
  build) build ;;
  prove) shift; prove "$@" ;;
  show) shift; kontrol "kontrol show $CONTRACT.$1 --to-module --failing --failure-information" ;;
  list) printf '%s\n' "${PROOFS[@]}" ;;
  all) build; prove "${PROOFS[@]}" ;;
  *) echo "usage: $0 [build|prove <name>...|show <name>|list|all]" >&2; exit 2 ;;
esac
