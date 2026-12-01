# 10. GPT-6.1 Sol, xhigh: contracts review, 2026-11-30

An AI review of the contracts (`src/`, the deploy script), kept as the reviewer wrote it (local paths removed). Line numbers point at the code as it was at the time of the review, not the current code.

- **Result:** none
- **What changed:** –

---

No actionable critical, high, medium, low, or informational findings in the current working tree.

Checked and found correct:

- **Bitmap void marker:** every slot mint sets its bit; only `voidLate` clears it. No burn or remint path exists. Summary bits stay synchronized when words become empty. Earlier replacement proofs keep previously voided tickets late. Skipping later-ticket ids and duplicate voids does not affect settlement.
- **Winner selection:** late slots can only lie above the target. The upward search skips them without missing an eligible slot. The later-ticket binary search correctly excludes purchases at the crossing timestamp. Additional fuzzing covered partial clears, word/group boundaries, duplicate voids, and replacement proofs.
- **Seed refunds and payouts:** refunds debit only `seedOf[msg.sender]`, clear it before calling `to`, and cannot repeat or reenter. Refunds require zero winners; claims require a winner, so the paths cannot overlap. The payout snapshot remains fixed despite later forced ETH. Its zero sentinel is safe because every winning ticket contributed at least one wei.
- **Timing and transfers:** the exact first-proof cutoff and no-proof finalization boundary are mutually exclusive. Replacement proofs preserve `finalizeAt`. All ERC721 transfer paths enforce the freeze and owner-only rule; payable paths reject ETH.
- **Remaining scope:** header decoding, canonical-hash verification, buying, pricing, constructor bounds, deployment guards, and metadata matched the documented behavior. Live history tests accepted offsets 256, 257, and 8191, and rejected 8192, current, and future blocks.

Validation completed:

- **80 offline tests passed; all 8 mainnet fork tests passed.**
- Additional refund-callback, forced-ETH, bitmap fuzz, history-window, and gas stress tests passed.
- A 6,000-late-slot pile exceeded a 16.78M finalization allowance. Failed finalization rolled back cleanly; 500-slot cleanup batches restored settlement.
- State-diff checks confirmed cleanup creates **no new storage slots**, including one-ticket-per-word cases. The maximum 512-group search used approximately **1.3M local gas**.
- Deployment simulations confirmed mainnet ignores `THRESHOLD`, rejects 198M gas, and permits the explicit non-mainnet rehearsal configuration.
- Slither produced only expected equality, timestamp, and batch-loop warnings.

Glamsterdam pricing was assessed from storage transitions, not executed in a Glamsterdam VM. Cleanup avoids the new-slot surcharge entirely; finalization creates at most five storage slots, leaving substantial headroom under the stated pricing model.

Repository source files were unchanged. Throwaway tests remain in [the review copy](/tmp/wen200m-review-weelboyk/test/Review.t.sol), with [gas fixtures](/tmp/wen200m-review-weelboyk/test/ReviewGasCold.t.sol) and [history boundary tests](/tmp/wen200m-review-weelboyk/test/ReviewHistory.t.sol).
