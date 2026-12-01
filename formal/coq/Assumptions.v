(** Prints the axioms each main theorem depends on. Expected output for every
    line: "Closed under the global context" (no axioms, no Admitted). *)
From MomentPool Require Import Model Invariant Theorems Examples.

Print Assumptions inv_reachable.
Print Assumptions buyLoop_buys.
Print Assumptions solvency.
Print Assumptions claim_amount_covered.
Print Assumptions refund_amount_covered.
Print Assumptions claims_at_most_once.
Print Assumptions claims_only_winners.
Print Assumptions claims_pay_the_payout.
Print Assumptions total_claimed_le_snapshot.
Print Assumptions snapshot_is_first_claim_balance.
Print Assumptions claims_refunds_exclusive.
Print Assumptions refund_is_own_seed_once.
Print Assumptions seeded_ghost_step.
Print Assumptions payout_ge_basePrice.
Print Assumptions payout_pos.
Print Assumptions payout_zero_iff_no_claim.
Print Assumptions balance_covers_winners_before_first_claim.
Print Assumptions snapshot_covers_winners.
Print Assumptions finalize_due_bounded.
Print Assumptions winners_exist.
Print Assumptions finalize_enabled.
Print Assumptions finalize_live.
Print Assumptions finalize_live_uniform.
Print Assumptions claim_live.
Print Assumptions refund_live.
Print Assumptions money_accounted.
Print Assumptions settled_with_winners.
Print Assumptions settled_without_winners.
Print Assumptions no_moment_for_both.
Print Assumptions no_first_proof_after_window.
Print Assumptions crossing_step.
Print Assumptions crossing_only_earlier.
Print Assumptions result_frozen.
Print Assumptions voided_never_in_time.
Print Assumptions transfer_rule.
Print Assumptions owners_frozen_between_proof_and_finalization.
Print Assumptions transfers_move_no_money.
Print Assumptions winner_trace.
Print Assumptions refund_trace.
Print Assumptions winner_trace_solvent.
