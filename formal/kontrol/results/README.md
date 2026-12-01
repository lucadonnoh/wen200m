Output of the Dec 1 2026 runs (Kontrol 1.0.255, Docker amd64 image under Rosetta).

- `kontrol-list.txt`: `kontrol list` over the saved proofs (status, node counts, execution time).
- `kcfg-status.txt`: per-proof frontier (pending) and failing leaves, read from the saved KCFGs.
- `bytecode-calls.txt`: every CALL/CALLCODE/DELEGATECALL/STATICCALL/CREATE*/SELFDESTRUCT in the
  runtime bytecode, and the jumps into the ETH-transfer routine.
