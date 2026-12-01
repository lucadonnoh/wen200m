--------------------------- MODULE MomentPoolProbes ---------------------------
(***************************************************************************)
(* Reachability probes. Each Probe_X is the NEGATION of an interesting      *)
(* situation, checked as an invariant: TLC must report it VIOLATED, and the *)
(* trace it prints is a witness that the situation is reachable. They show  *)
(* the properties in MomentPool.tla do not pass vacuously.                  *)
(***************************************************************************)
EXTENDS MomentPool

FirstProofTime == finalizeAt - FIN

\* Two slots tie, one on each side of the moment, and share the pot.
Probe_TwoSlotTie == ~(finalized /\ res.belowWins /\ res.aboveWins)
\* Several "not before" tickets share the pot.
Probe_LaterShare == ~(finalized /\ res.laterWins /\ res.laterCounted >= 2)
\* A late slot is closer to the moment than the winner, and is skipped.
Probe_LateCloserSkipped ==
    ~(finalized /\ \E t \in minted : IsLate(t) /\ res.winnerCount > 0 /\ Dist(t) < res.best)
\* (action probe) An earlier header replaces an existing proof.
Probe_Replaced == [][crossing # NONE => crossing' = crossing]_vars
\* (action probe) An earlier header replaces an existing proof after finalizeAt, in the race with finalize().
Probe_ReplacedAfterFinalizeAt == [][(crossing # NONE /\ now >= finalizeAt) => crossing' = crossing]_vars
\* A late slot was voided.
Probe_Voided == ~(\E s \in minted \cap AllSlots : s \notin marked)
\* Tickets were sold but all are late: nobody wins.
Probe_AllLate == ~(finalized /\ ticketsSold > 0 /\ res.winnerCount = 0)
\* A seeder got a refund.
Probe_Refund == ~(refundsPaid > 0)
\* Rounding dust is left after the first claim.
Probe_Dust == ~(finalized /\ claimed # {} /\ potAtFirstClaim - payout * res.winnerCount > 0)
\* All winners claimed and ETH forced in afterwards is stuck.
Probe_ForcedAfterClaimStuck == ~(Settled /\ forcedAfterClaim > 0)
\* A first proof lands after the deadline (of a block before it).
Probe_FirstProofAfterDeadline == ~(crossing # NONE /\ FirstProofTime > DEADLINE)
\* A first proof lands in the last block before deadline + NO_PROOF_DELAY.
Probe_FirstProofAtCutoff == ~(crossing # NONE /\ FirstProofTime = LastFirstProof)
\* Finalized without a proof although a qualifying block before the deadline existed.
Probe_UnprovenCrossing ==
    ~(~finalized /\ crossing = NONE /\ ENABLED Finalize /\ \E q \in qual : START <= q /\ q < DEADLINE)
\* A qualifying pre-deadline block is still in the window when first proofs close
\* (the window stretched by empty slots), and the pool finalizes without a proof.
Probe_InWindowAtCutoff ==
    ~(~finalized /\ crossing = NONE /\ now >= DEADLINE + NOPROOF
      /\ \E q \in qual : START <= q /\ q < DEADLINE /\ q >= histFloor)
\* Proof by proveCrossingNow in the block where a late ticket was bought (bought at the crossing time).
Probe_LateSameBlock == ~(\E t \in minted : crossing # NONE /\ boughtAt[t] = crossing)
\* Finalize and an earlier replacement proof are both possible at the same moment.
Probe_ReplaceRacesFinalize ==
    ~(crossing # NONE /\ ENABLED Finalize /\ \E b \in QualTimes : ENABLED ProveCrossing(b))
=============================================================================
