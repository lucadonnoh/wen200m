(** * Examples: the model is not vacuous

    Two concrete traces through [step], for a small concrete configuration:
    one where a ticket wins and is claimed, one where nobody can win and a
    seed is refunded. They show the step relation admits the full lifecycle,
    so the theorems over [reachable] states are not true merely because no
    such state exists. *)

From Coq Require Import Arith Lia List Bool.
Import ListNotations.
Set Default Timeout 300.
From MomentPool Require Import Prelude Model Invariant Theorems.

(** start 1, deadline 100, guesses at least 10s ahead, one slot per second,
    every ticket costs 1 wei, 24h -> 5s and 30h -> 7s. *)
Definition cfg : Config := {|
  startTime := 1; deadline := 100; minHorizon := 10; genesisTime := 0; slotSeconds := 1;
  basePrice := 1; price := fun _ => 1; LATER_BASE := 1000;
  FINALIZATION_DELAY := 5; NO_PROOF_DELAY := 7 |}.

Lemma cfg_wf : WF cfg.
Proof. constructor; simpl; intros; lia. Qed.

Lemma winners_spec_single ml b t x : In x ml -> b x < t -> winners_spec ml b t [x].
Proof.
  intros Hin Hlt. split; [|split].
  - constructor; [intros []|constructor].
  - intros id [<-|[]]. auto.
  - intros _. discriminate.
Qed.

Ltac prem := unfold salesOpen, recordCrossing_ok, winners_spec, slotTime, claimAmount; simpl;
  repeat split; intros; simpl in *; try lia; try congruence; try tauto.

(** Deploy at t=1; address 7 buys slot 50 at t=1; at t=30 someone proves the
    crossing in a qualifying block; at t=35 (= 30 + 5) the pool finalizes with
    slot 50 as the winner; its owner claims the whole pot (1 wei). *)
Example winner_trace :
  exists s, reachable cfg s /\ finalized s = true /\ winners s = [50] /\
            claims (g_log s) = [(50, 1)] /\ balance s = 0.
Proof.
  eexists. split; [|split; [|split; [|split]]].
  - exists 1, 0.
    eapply star_step. { apply (StBuy cfg (init 1 0) 7 1 50); prem. }
    eapply star_step. { apply (StTick cfg _ 30). simpl. lia. }
    eapply star_step. { apply StProveNow; prem. }
    eapply star_step. { apply (StTick cfg _ 35). simpl. lia. }
    eapply star_step. { apply (StFinalize cfg _ [50]).
                        - reflexivity.
                        - simpl. lia.
                        - simpl. discriminate.
                        - apply winners_spec_single; [simpl; now left|cbv; lia]. }
    eapply star_step. { apply (StClaim cfg _ 7 50); prem. }
    apply star_refl.
  - reflexivity.
  - reflexivity.
  - reflexivity.
  - reflexivity.
Qed.

(** Deploy at t=1 with 5 wei already at the address; address 9 seeds 3 wei;
    no ticket is sold; at t=107 (= deadline + 7) the pool finalizes with no
    winner; address 9 takes its 3 wei back. The 5 wei stay (forced ETH). *)
Example refund_trace :
  exists s, reachable cfg s /\ finalized s = true /\ winnerCount s = 0 /\
            refundsAll (g_log s) = [3] /\ balance s = 5.
Proof.
  eexists. split; [|split; [|split; [|split]]].
  - exists 1, 5.
    eapply star_step. { apply (StSeed cfg (init 1 5) 9 3). reflexivity. }
    eapply star_step. { apply (StTick cfg _ 107). simpl. lia. }
    eapply star_step. { apply (StFinalize cfg _ []).
                        - reflexivity.
                        - simpl. intros H; now contradiction H.
                        - simpl. lia.
                        - split; [constructor|split; [intros ? []|intros [id [[] _]]]]. }
    eapply star_step. { apply (StRefund cfg _ 9 9); cbv; first [lia | reflexivity]. }
    apply star_refl.
  - reflexivity.
  - reflexivity.
  - reflexivity.
  - reflexivity.
Qed.

(** The theorems apply to these traces, e.g. solvency after the claim. *)
Example winner_trace_solvent :
  exists s, reachable cfg s /\ claims (g_log s) = [(50, 1)] /\ obligations s <= balance s.
Proof.
  destruct winner_trace as [s [R [_ [_ [Hc _]]]]].
  exists s. split; [exact R|split; [exact Hc|]]. exact (solvency cfg cfg_wf s R).
Qed.
