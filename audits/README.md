# Internal reviews

wen 200M? has **not been audited externally**. Before launch, the code was reviewed by AI models,
each time with a fresh reviewer and the full source, until reviews stopped finding anything of
medium severity or above in the contracts. These are the reports, as the reviewers wrote them.
Every finding that changed the code got a regression test.

Besides reviews, the contracts were checked with unit, fuzz and invariant tests (Foundry, Echidna,
Medusa), mutation testing, differential tests against real headers, and models in Lean, Coq, TLA+
and Kontrol (see [`../formal/`](../formal/) and [`../docs/DESIGN.md`](../docs/DESIGN.md)).

| # | Date | Reviewer | Scope | Findings | What changed |
|---|---|---|---|---|---|
| [01](2026-11-29-01-fable-contracts.md) | 2026-11-29 | Claude Fable 5.2, xhigh | contracts | 2 medium | Winners are now found on chain at finalization (no submission window) |
| [02](2026-11-30-02-fable-contracts.md) | 2026-11-30 | Claude Fable 5.2, xhigh | contracts | 1 medium | Late tickets (`voidLate`, later skipped by `finalize` itself); transfers frozen from proof to finalization; stricter constructor |
| [03](2026-11-30-03-fable-contracts.md) | 2026-11-30 | Claude Fable 5.2, xhigh | contracts | lows | Seeds refundable when no ticket can win; exact 512-group bound |
| [04](2026-11-30-04-fable-contracts.md) | 2026-11-30 | Claude Fable 5.2, xhigh | contracts | 1 medium, lows | Only owner-initiated moves after finalization (stale listings can't fill); `proveCrossingNow()` |
| [05](2026-11-30-05-fable-contracts.md) | 2026-11-30 | Claude Fable 5.2, xhigh | contracts | lows | `NO_PROOF_DELAY`, gas notes, stricter deploy guard |
| [06](2026-11-30-06-fable-contracts.md) | 2026-11-30 | Claude Fable 5.2, xhigh | contracts | lows | No first proof after deadline + `NO_PROOF_DELAY` |
| [07](2026-11-30-07-fable-contracts.md) | 2026-11-30 | Claude Fable 5.2, xhigh | contracts | lows | Voids create no storage; Sepolia rehearsal |
| [08](2026-11-30-08-gpt-contracts.md) | 2026-11-30 | GPT-6.1 Sol, xhigh | contracts | 1 low | `refundSeed(to)` pays a recipient the seeder names |
| [09](2026-11-30-09-fable-contracts.md) | 2026-11-30 | Claude Fable 5.2, xhigh | contracts | lows | No refund to the zero address; `finalize` stops early past a late pile |
| [10](2026-11-30-10-gpt-contracts.md) | 2026-11-30 | GPT-6.1 Sol, xhigh | contracts | none | – |
| [11](2026-11-30-11-fable-contracts.md) | 2026-11-30 | Claude Fable 5.2, xhigh | contracts | lows, info | Boundary tests for the early stop, cold-storage gas tests, Sepolia genesis in the deploy script |
| [12](2026-11-30-12-gpt-contracts.md) | 2026-11-30 | GPT-6.1 Sol, xhigh | contracts | none | – |
| [13](2026-11-30-13-opus-frontend.md) | 2026-11-30 | Claude Opus 5.5 | frontend | 5 bugs | All fixed, each with a browser test (`frontend/e2e/`) |
| [14](2026-12-01-14-gemini-neon-contracts.md) | 2026-12-01 | Gemini 4 Neon, xhigh | contracts | 1 low, 3 info | None needed: unreachable with the launch config |
| [15](2026-12-01-15-gemini-carbon-contracts.md) | 2026-12-01 | Gemini 4 Carbon, high | contracts | 2 low, 3 info | None needed (deliberate choices or unreachable) |
| [16](2026-12-01-16-fable-frontend.md) | 2026-12-01 | Claude Fable 5.2, xhigh | frontend | 1 high, 4 medium, 6 low | Fixed before launch |
| [17](2026-12-01-17-gemini-neon-frontend.md) | 2026-12-01 | Gemini 4 Neon, xhigh | frontend | rated 1 critical, 3 high, 7 medium | Fixed before launch (overlaps 16) |
| [18](2026-12-01-18-gemini-carbon-frontend.md) | 2026-12-01 | Gemini 4 Carbon, high | frontend | rated 4 high, 5 medium | Fixed before launch (overlaps 16) |
| [19](2026-12-01-19-fable-frontend-fixes.md) | 2026-12-01 | Claude Fable 5.2, xhigh | frontend | 4 medium, 3 low | Fixed before launch |

The deployed contract (`v1.0.0`) is the code after review 12; reviews 14 and 15 looked at that same code.
