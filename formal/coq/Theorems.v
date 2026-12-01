(** * Theorems: safety properties of MomentPool over all traces

    Every statement is about [reachable c s]: any state produced from any
    deployment by any finite sequence of transactions, in any order, with any
    forced ETH, any time steps, and any winner set the search may return
    (within [winners_spec]). *)

From Coq Require Import Arith Lia List Bool.
Import ListNotations.
(* Any single command that runs longer than this fails instead of hanging. *)
Set Default Timeout 300.
From MomentPool Require Import Prelude Model Invariant.

Section Theorems.

Variable c : Config.
Hypothesis Hc : WF c.

Local Notation step := (step c).
Local Notation star := (star c).
Local Notation reachable := (reachable c).
Local Notation Inv := (Inv c).

Ltac dinv H :=
  destruct H as [Hnd Hids Hpaid Hbo Hvoid Hsnd Hssupp Hseed Hopen Hfinal Hclaimed Hcnd Hcwin
                 Hcamt Hrefunds Hpre Hpost Hcross].

Lemma reachable_step s a s' : reachable s -> step s a s' -> reachable s'.
Proof.
  intros [t0 [b0 H]] Hs. exists t0, b0. clear -H Hs.
  revert Hs. induction H; intros Hs.
  - eapply star_step; [exact Hs|constructor].
  - eapply star_step; [exact H|]. apply IHstar. exact Hs.
Qed.

Lemma targetOf_cases s :
  (crossingTime s = 0 /\ targetOf c s = deadline c) \/
  (crossingTime s <> 0 /\ targetOf c s = crossingTime s).
Proof. unfold targetOf. destruct (Nat.eqb_spec (crossingTime s) 0); auto. Qed.

Lemma reachable_star s s' : reachable s -> star s s' -> reachable s'.
Proof. intros R H. induction H; auto. apply IHstar. eapply reachable_step; eauto. Qed.

(** ** Derived facts *)

Lemma claims_nil_if_no_winner s : Inv s -> finalized s = true -> winnerCount s = 0 -> claims (g_log s) = [].
Proof.
  intros HI Hf Hw0. dinv HI.
  destruct (Hfinal Hf) as [_ [Hwl _]].
  assert (Hw : winners s = []) by (destruct (winners s); simpl in Hwl; congruence).
  apply (map_eq_nil' fst). destruct (map fst (claims (g_log s))) as [|x l] eqn:E; auto.
  exfalso. specialize (Hcwin x). unfold claimIds in Hcwin. rewrite E, Hw in Hcwin.
  apply Hcwin. now left.
Qed.

Lemma claims_imply_finalized s : Inv s -> claims (g_log s) <> [] -> finalized s = true.
Proof.
  intros HI Hne. destruct (finalized s) eqn:Hf; auto.
  destruct (i_open _ _ HI Hf) as [_ [_ [Hlog _]]]. rewrite Hlog in Hne. now contradiction Hne.
Qed.

(** Unpaid winners plus claims made = winnerCount. *)
Lemma unpaid_plus_claims s :
  Inv s -> finalized s = true -> unpaid s + length (claims (g_log s)) = winnerCount s.
Proof.
  intros HI Hf. dinv HI.
  destruct (Hfinal Hf) as [[HWnd _] [Hwc _]].
  rewrite Hwc. unfold unpaid.
  rewrite <- (filter_length (claimed s) (winners s)).
  assert (E : length (filter (claimed s) (winners s)) = length (claims (g_log s))).
  { rewrite <- (length_map fst (claims (g_log s))). apply NoDup_same_length.
    - apply NoDup_filter. exact HWnd.
    - exact Hcnd.
    - intros x. rewrite filter_In. split.
      + intros [_ Hx]. apply Hclaimed. exact Hx.
      + intros Hx. split; [apply Hcwin; exact Hx|apply Hclaimed; exact Hx]. }
  lia.
Qed.

Lemma claimTotal_eq s : Inv s -> claimTotal s = length (claims (g_log s)) * payout s.
Proof.
  intros HI. unfold claimTotal. rewrite (lsum_const _ (payout s)).
  - now rewrite length_map.
  - intros x Hx. apply in_map_iff in Hx as [p [<- Hp]]. apply (i_claims_amt _ _ HI). exact Hp.
Qed.

Lemma sumf_ge_elem f l x : In x l -> f x <= sumf f l.
Proof.
  induction l as [|y ys IH]; simpl; [intros []|].
  intros [->|H]; [lia|]. specialize (IH H). lia.
Qed.

(** ** 1. Solvency *)

(** What the pool owes in state [s]:
    - before finalization: every seed (nothing else is claimable yet);
    - finalized with no winner: every seed (refundable);
    - finalized with winners, before the first claim: [unpaid × (balance / winnerCount)];
    - after the first claim: [unpaid × payout]. *)
Definition obligations (s : State) : nat :=
  if negb (finalized s) then sum_seed s
  else if winnerCount s =? 0 then sum_seed s
  else if payout s =? 0 then unpaid s * (balance s / winnerCount s)
  else unpaid s * payout s.

Lemma obligations_after_claim s :
  finalized s = true -> winnerCount s <> 0 -> payout s <> 0 -> obligations s = unpaid s * payout s.
Proof.
  intros Hf Hw Hp. unfold obligations. rewrite Hf. simpl.
  apply Nat.eqb_neq in Hw. apply Nat.eqb_neq in Hp. rewrite Hw, Hp. reflexivity.
Qed.

Theorem solvency s : reachable s -> obligations s <= balance s.
Proof.
  intros R. pose proof (inv_reachable c Hc s R) as HI.
  unfold obligations. destruct (finalized s) eqn:Hf; simpl.
  - destruct (Nat.eqb_spec (winnerCount s) 0) as [Hw0|Hw0].
    + pose proof (claims_nil_if_no_winner s HI Hf Hw0) as Hnc.
      destruct (i_pre _ _ HI Hnc) as [Hb _]. unfold pot in Hb. lia.
    + pose proof (unpaid_plus_claims s HI Hf) as Hu.
      destruct (Nat.eqb_spec (payout s) 0) as [Hp0|Hp0].
      * assert (unpaid s <= winnerCount s) by lia.
        pose proof (Nat.mul_le_mono_r _ _ (balance s / winnerCount s) H).
        pose proof (Nat.Div0.mul_div_le (balance s) (winnerCount s)). lia.
      * assert (Hne : claims (g_log s) <> []).
        { intros E. destruct (i_pre _ _ HI E) as [_ [_ Hp]]. contradiction. }
        destruct (i_post _ _ HI Hne) as [Hs [Hb [_ [Hp _]]]].
        rewrite (claimTotal_eq s HI) in Hb.
        pose proof (Nat.Div0.mul_div_le (g_snap s) (winnerCount s)) as Hd. rewrite <- Hp in Hd.
        rewrite <- Hu, Nat.mul_add_distr_r in Hd. lia.
  - destruct (i_open _ _ HI Hf) as [_ [_ [Hlog _]]].
    assert (Hnc : claims (g_log s) = []) by (rewrite Hlog; reflexivity).
    destruct (i_pre _ _ HI Hnc) as [Hb _]. unfold pot in Hb. lia.
Qed.

(** Solvency, operationally: every claim and every refund that passes the
    contract's checks has the ETH to pay it (the transfer cannot fail for
    lack of balance). *)
Theorem claim_amount_covered s id :
  reachable s -> isWinner s id -> claimed s id = false ->
  winnerCount s <> 0 /\ basePrice c <= claimAmount s /\ claimAmount s <= balance s.
Proof.
  intros R [Hf Hw] Hncl. pose proof (inv_reachable c Hc s R) as HI.
  pose proof (pot_ge_winners c s HI Hf) as Hpw.
  pose proof (unpaid_plus_claims s HI Hf) as Hu.
  pose proof (wf_basePrice c Hc) as Hb1.
  destruct (i_final _ _ HI Hf) as [_ [Hwc _]].
  assert (Hwc0 : winnerCount s <> 0) by (rewrite Hwc; destruct (winners s); simpl; [contradiction|discriminate]).
  split; [exact Hwc0|].
  destruct (noClaimYet s) eqn:Hn.
  - apply noClaimYet_iff in Hn. destruct (i_pre _ _ HI Hn) as [Hb [_ Hp0]].
    unfold claimAmount. rewrite Hp0. simpl. split.
    + apply Nat.div_le_lower_bound; [exact Hwc0|]. lia.
    + apply Nat.div_le_upper_bound; [exact Hwc0|]. nia.
  - apply noClaimYet_false in Hn. destruct (i_post _ _ HI Hn) as [Hs [Hb [_ [Hp Hbp]]]].
    assert (Hpay : claimAmount s = payout s).
    { unfold claimAmount. destruct (Nat.eqb_spec (payout s) 0); lia. }
    rewrite Hpay. split; [exact Hbp|].
    pose proof (solvency s R) as Hsol.
    rewrite obligations_after_claim in Hsol by (auto; lia).
    assert (Hu1 : 1 <= unpaid s).
    { unfold unpaid. destruct (filter (fun id0 => negb (claimed s id0)) (winners s)) eqn:E.
      - exfalso. assert (In id (filter (fun id0 => negb (claimed s id0)) (winners s))).
        { apply filter_In. rewrite Hncl. auto. }
        rewrite E in H. exact H.
      - simpl. lia. }
    nia.
Qed.

Theorem refund_amount_covered s a :
  reachable s -> finalized s = true -> winnerCount s = 0 -> seedOf s a <= balance s.
Proof.
  intros R Hf Hw0. pose proof (inv_reachable c Hc s R) as HI.
  pose proof (claims_nil_if_no_winner s HI Hf Hw0) as Hnc.
  destruct (i_pre _ _ HI Hnc) as [Hb _].
  destruct (in_dec Nat.eq_dec a (g_seeders s)) as [Ha|Ha].
  - pose proof (sumf_ge_elem (seedOf s) _ _ Ha). unfold pot, sum_seed in Hb. lia.
  - destruct (i_seeders_supp _ _ HI a Ha) as [H0 _]. lia.
Qed.

(** ** 2. Each winning ticket is paid at most once *)

Theorem claims_at_most_once s : reachable s -> NoDup (claimIds s).
Proof. intros R. exact (i_claims_nodup _ _ (inv_reachable c Hc s R)). Qed.

Theorem claims_only_winners s id : reachable s -> In id (claimIds s) -> isWinner s id.
Proof.
  intros R Hin. pose proof (inv_reachable c Hc s R) as HI. split.
  - apply claims_imply_finalized; auto. intros E. unfold claimIds in Hin. rewrite E in Hin. exact Hin.
  - exact (i_claims_win _ _ HI id Hin).
Qed.

Theorem claims_pay_the_payout s x : reachable s -> In x (claims (g_log s)) -> snd x = payout s.
Proof. intros R. exact (i_claims_amt _ _ (inv_reachable c Hc s R) x). Qed.

(** [g_snap] is the balance the first claim read; all claims together never
    pay more than it. *)
Theorem total_claimed_le_snapshot s : reachable s -> claimTotal s <= g_snap s.
Proof.
  intros R. pose proof (inv_reachable c Hc s R) as HI.
  destruct (noClaimYet s) eqn:Hn.
  - apply noClaimYet_iff in Hn. unfold claimTotal. rewrite Hn. simpl. lia.
  - apply noClaimYet_false in Hn.
    pose proof (claims_imply_finalized s HI Hn) as Hf.
    pose proof (unpaid_plus_claims s HI Hf) as Hu.
    destruct (i_post _ _ HI Hn) as [_ [_ [Hw0 [Hp _]]]].
    rewrite (claimTotal_eq s HI).
    pose proof (Nat.Div0.mul_div_le (g_snap s) (winnerCount s)) as Hd. rewrite <- Hp in Hd.
    assert (length (claims (g_log s)) <= winnerCount s) by lia.
    pose proof (Nat.mul_le_mono_r _ _ (payout s) H). lia.
Qed.

Lemma buys_log s s' : buys c s s' -> g_log s' = g_log s.
Proof. intros B. induction B; auto. inversion H; subst. exact IHB. Qed.

(** How one step changes the payment log. *)
Lemma log_step s a s' : step s a s' ->
  match a with
  | AClaim caller id =>
      g_log s' = g_log s ++ [PayClaim id caller (claimAmount s)] /\
      g_snap s' = (if noClaimYet s then balance s else g_snap s)
  | ARefundSeed caller to => g_log s' = g_log s ++ [PayRefund caller to (seedOf s caller)]
  | _ => g_log s' = g_log s
  end.
Proof.
  intros H. inversion H; subst; try reflexivity.
  - apply buys_log. eapply buyMany_buys; eauto.
  - unfold force_post. destruct (noClaimYet s); reflexivity.
  - unfold recordCrossing. destruct (crossingTime s =? 0); reflexivity.
  - unfold recordCrossing. destruct (crossingTime s =? 0); reflexivity.
  - split; reflexivity.
Qed.

(** Only a claim can be the first claim, and it records the balance it read. *)
Theorem snapshot_is_first_claim_balance s a s' :
  step s a s' -> claims (g_log s) = [] -> claims (g_log s') <> [] ->
  (exists caller id, a = AClaim caller id) /\ g_snap s' = balance s.
Proof.
  intros H Hn Hn'. pose proof (log_step s a s' H) as L.
  destruct a; simpl in L; try (rewrite L in Hn'; contradiction).
  - destruct L as [_ Hs]. split; [eauto|]. rewrite Hs.
    assert (noClaimYet s = true) as -> by (apply noClaimYet_iff; exact Hn). reflexivity.
  - rewrite L, claims_snoc_refund in Hn'. contradiction.
Qed.

(** ** 3. Refunds and claims are mutually exclusive; a refund is the caller's own total seed, once *)

Theorem claims_refunds_exclusive s : reachable s -> claims (g_log s) = [] \/ refundsAll (g_log s) = [].
Proof.
  intros R. pose proof (inv_reachable c Hc s R) as HI.
  destruct (refundsAll (g_log s)) eqn:E; [now right|left].
  assert (Hw0 : winnerCount s = 0) by (apply (i_refunds _ _ HI); rewrite E; discriminate).
  assert (Hf : finalized s = true).
  { destruct (finalized s) eqn:Hf; auto.
    destruct (i_open _ _ HI Hf) as [_ [_ [Hlog _]]]. rewrite Hlog in E. discriminate. }
  apply claims_nil_if_no_winner; auto.
Qed.

(** [g_seeded s a] is the total [a] ever sent with [seed()] ([seeded_ghost_step]). *)
Theorem refund_is_own_seed_once s a :
  reachable s ->
  refundsOf a (g_log s) = [] \/ (refundsOf a (g_log s) = [g_seeded s a] /\ 0 < g_seeded s a).
Proof.
  intros R. destruct (i_seed _ _ (inv_reachable c Hc s R) a) as [[_ H]|[_ [H1 H2]]].
  - left. exact H.
  - right. split; assumption.
Qed.

Lemma buys_frame s s' : buys c s s' ->
  g_seeded s' = g_seeded s /\ g_log s' = g_log s /\ crossingTime s' = crossingTime s /\
  finalizeAt s' = finalizeAt s /\ finalized s' = finalized s /\ now s' = now s /\
  seedOf s' = seedOf s /\ claimed s' = claimed s /\ payout s' = payout s /\
  winners s' = winners s /\ winnerCount s' = winnerCount s /\ target s' = target s.
Proof.
  intros B. induction B; [repeat split; reflexivity|].
  inversion H; subst. simpl. exact IHB.
Qed.

(** The ghost [g_seeded] only moves on [seed()], by exactly [msg.value]. *)
Theorem seeded_ghost_step s a s' :
  step s a s' ->
  g_seeded s' = match a with ASeed who v => upd (g_seeded s) who (g_seeded s who + v) | _ => g_seeded s end.
Proof.
  intros H. inversion H; subst; try reflexivity.
  - destruct (buys_frame _ _ (buyMany_buys c _ _ _ _ _ H)) as [Hg _]. exact Hg.
  - unfold force_post. destruct (noClaimYet s); reflexivity.
  - unfold recordCrossing. destruct (crossingTime s =? 0); reflexivity.
  - unfold recordCrossing. destruct (crossingTime s =? 0); reflexivity.
Qed.

(** ** 4. The payout snapshot is nonzero when there are winners *)

Theorem payout_ge_basePrice s : reachable s -> claims (g_log s) <> [] -> basePrice c <= payout s.
Proof.
  intros R Hn. destruct (i_post _ _ (inv_reachable c Hc s R) Hn) as [_ [_ [_ [_ H]]]]. exact H.
Qed.

Corollary payout_pos s : reachable s -> claims (g_log s) <> [] -> 1 <= payout s.
Proof. intros R Hn. pose proof (payout_ge_basePrice s R Hn). pose proof (wf_basePrice c Hc). lia. Qed.

(** So [payout == 0] means exactly "no claim yet" whenever there are winners. *)
Theorem payout_zero_iff_no_claim s :
  reachable s -> finalized s = true -> winnerCount s <> 0 -> (payout s = 0 <-> claims (g_log s) = []).
Proof.
  intros R Hf Hw. split.
  - intros Hp. destruct (claims (g_log s)) eqn:E; auto.
    assert (Hne : claims (g_log s) <> []) by (rewrite E; discriminate).
    pose proof (payout_pos s R Hne). exfalso. lia.
  - intros Hn. destruct (i_pre _ _ (inv_reachable c Hc s R) Hn) as [_ [_ H]]. exact H.
Qed.

(** The balance read by the first claim covers [winnerCount × basePrice]. *)
Theorem balance_covers_winners_before_first_claim s :
  reachable s -> finalized s = true -> claims (g_log s) = [] -> winnerCount s * basePrice c <= balance s.
Proof.
  intros R Hf Hn. pose proof (inv_reachable c Hc s R) as HI.
  destruct (i_pre _ _ HI Hn) as [Hb _]. rewrite Hb. apply pot_ge_winners; auto.
Qed.

Theorem snapshot_covers_winners s :
  reachable s -> claims (g_log s) <> [] -> winnerCount s * basePrice c <= g_snap s.
Proof.
  intros R Hn. pose proof (inv_reachable c Hc s R) as HI.
  destruct (i_post _ _ HI Hn) as [Hs _]. rewrite Hs. apply pot_ge_winners; auto.
  apply claims_imply_finalized; auto.
Qed.

(** ** 5. Liveness, as safety properties *)

(** When [finalize()] becomes callable. *)
Definition finalize_due (s : State) : nat :=
  if crossingTime s =? 0 then deadline c + NO_PROOF_DELAY c else finalizeAt s.

(** An adversary cannot push it past deadline + 30h + 24h. *)
Theorem finalize_due_bounded s :
  reachable s -> finalize_due s <= deadline c + NO_PROOF_DELAY c + FINALIZATION_DELAY c.
Proof.
  intros R. pose proof (inv_reachable c Hc s R) as HI. unfold finalize_due.
  destruct (Nat.eqb_spec (crossingTime s) 0) as [H0|H0]; [lia|].
  destruct (i_cross _ _ HI H0) as [_ [_ H]]. lia.
Qed.

(** Some winner set always satisfies the oracle's contract (so assuming one
    is not vacuous): e.g. every in-time ticket. *)
Lemma winners_exist (ml : list nat) (b : nat -> nat) (t : nat) : exists W, winners_spec ml b t W.
Proof.
  exists (nodup Nat.eq_dec (filter (fun id => b id <? t) ml)). split; [|split].
  - apply NoDup_nodup.
  - intros id Hin. apply nodup_In, filter_In in Hin as [Hin Hlt]. apply Nat.ltb_lt in Hlt.
    split; assumption.
  - intros [id [Hin Hlt]] E.
    assert (In id (nodup Nat.eq_dec (filter (fun id => b id <? t) ml))).
    { apply nodup_In, filter_In. split; auto. apply Nat.ltb_lt. exact Hlt. }
    rewrite E in H. exact H.
Qed.

Theorem finalize_enabled s :
  reachable s -> finalized s = false -> finalize_due s <= now s ->
  exists W s', step s (AFinalize W) s' /\ finalized s' = true.
Proof.
  intros R Hnf Hdue. destruct (winners_exist (minted s) (boughtAt s) (targetOf c s)) as [W HW].
  exists W, (finalize_post c s W). split; [|reflexivity].
  unfold finalize_due in Hdue. apply StFinalize; auto.
  - intros H0. apply Nat.eqb_neq in H0. rewrite H0 in Hdue. exact Hdue.
  - intros H0. rewrite H0 in Hdue. exact Hdue.
Qed.

(** From any non-finalized state, after time [finalize_due s] (at the latest
    deadline + 54h), [finalize()] succeeds, whatever happened before. *)
Theorem finalize_live s T :
  reachable s -> finalized s = false -> now s <= T -> finalize_due s <= T ->
  exists W s1 s2, step s (ATick T) s1 /\ step s1 (AFinalize W) s2 /\ finalized s2 = true.
Proof.
  intros R Hnf HT Hdue.
  assert (Hs1 : step s (ATick T) (set_now s T)) by (constructor; exact HT).
  destruct (finalize_enabled (set_now s T)) as [W [s2 [H2 Hf2]]].
  - eapply reachable_step; eauto.
  - exact Hnf.
  - exact Hdue.
  - exists W, (set_now s T), s2. auto.
Qed.

Corollary finalize_live_uniform s T :
  reachable s -> finalized s = false -> now s <= T ->
  deadline c + NO_PROOF_DELAY c + FINALIZATION_DELAY c <= T ->
  exists W s1 s2, step s (ATick T) s1 /\ step s1 (AFinalize W) s2 /\ finalized s2 = true.
Proof.
  intros R Hnf HT HD. apply finalize_live; auto.
  pose proof (finalize_due_bounded s R). lia.
Qed.

(** Each unclaimed winner can always be claimed by its current owner, and is
    paid at least [basePrice]. *)
Theorem claim_live s id :
  reachable s -> isWinner s id -> claimed s id = false ->
  exists s', step s (AClaim (owner s id) id) s' /\
             balance s' + claimAmount s = balance s /\ basePrice c <= claimAmount s.
Proof.
  intros R Hw Hncl. destruct (claim_amount_covered s id R Hw Hncl) as [Hw0 [Hge Hle]].
  destruct Hw as [Hf Hin].
  exists (claim_post s (owner s id) id). split; [|split].
  - constructor; auto.
  - change (balance (claim_post s (owner s id) id)) with (balance s - claimAmount s). lia.
  - exact Hge.
Qed.

(** Each seeder can always take its seed back when nobody can win. *)
Theorem refund_live s a to :
  reachable s -> finalized s = true -> winnerCount s = 0 -> 0 < seedOf s a -> to <> 0 ->
  exists s', step s (ARefundSeed a to) s' /\ balance s' + seedOf s a = balance s.
Proof.
  intros R Hf Hw0 Hpos Hto. pose proof (refund_amount_covered s a R Hf Hw0) as Hle.
  exists (refund_post s a to). split.
  - constructor; auto.
  - change (balance (refund_post s a to)) with (balance s - seedOf s a). lia.
Qed.

(** Where the money is, once finalized:
    - nobody wins: the seeds (refundable), the money of tickets that are all
      late (or none was sold), and forced ETH;
    - winners, before the first claim: [winnerCount] equal shares of the
      balance plus rounding dust below [winnerCount];
    - after the first claim: the unpaid shares, the snapshot's rounding dust,
      and ETH forced in after the first claim. *)
Theorem money_accounted s :
  reachable s -> finalized s = true ->
  (winnerCount s = 0 ->
     balance s = sum_seed s + sum_paid s + g_forcedPre s /\
     (forall id, In id (minted s) -> isLate s id) /\
     (crossingTime s = 0 -> minted s = [])) /\
  (winnerCount s <> 0 -> claims (g_log s) = [] ->
     balance s = winnerCount s * claimAmount s + balance s mod winnerCount s /\
     balance s mod winnerCount s < winnerCount s) /\
  (claims (g_log s) <> [] ->
     balance s = unpaid s * payout s + g_snap s mod winnerCount s + g_forcedPost s /\
     g_snap s mod winnerCount s < winnerCount s).
Proof.
  intros R Hf. pose proof (inv_reachable c Hc s R) as HI.
  pose proof (wf_minHorizon c Hc) as Hmh.
  split; [|split].
  - intros Hw0. pose proof (claims_nil_if_no_winner s HI Hf Hw0) as Hnc.
    destruct (i_pre _ _ HI Hnc) as [Hb _].
    destruct (i_final _ _ HI Hf) as [[_ [_ Hne]] [Hwl Ht]].
    assert (Hw : winners s = []) by (destruct (winners s); simpl in Hwl; congruence).
    assert (Hlate : forall id, In id (minted s) -> target s <= boughtAt s id).
    { intros id Hin. destruct (Nat.le_gt_cases (target s) (boughtAt s id)) as [H|H]; auto.
      exfalso. apply Hne; [exists id; split; assumption|exact Hw]. }
    split; [unfold pot in Hb; lia|split].
    + intros id Hin. specialize (Hlate id Hin).
      destruct (targetOf_cases s) as [[H0 Ht0]|[H0 Ht0]]; rewrite Ht0 in Ht.
      * exfalso. pose proof (i_bought_open _ _ HI id Hin). lia.
      * split; [exact H0|split; [exact Hin|lia]].
    + intros H0. destruct (minted s) as [|id l] eqn:E; auto. exfalso.
      assert (Hin : In id (minted s)) by (rewrite E; now left).
      specialize (Hlate id (or_introl eq_refl)).
      destruct (targetOf_cases s) as [[_ Ht0]|[H1 _]]; [|contradiction]. rewrite Ht0 in Ht.
      pose proof (i_bought_open _ _ HI id Hin). lia.
  - intros Hw0 Hn. destruct (i_pre _ _ HI Hn) as [_ [_ Hp0]].
    unfold claimAmount. rewrite Hp0. simpl. split.
    + apply Nat.div_mod_eq.
    + apply Nat.mod_upper_bound. exact Hw0.
  - intros Hn. destruct (i_post _ _ HI Hn) as [Hs [Hb [Hw0 [Hp _]]]].
    pose proof (unpaid_plus_claims s HI Hf) as Hu.
    rewrite (claimTotal_eq s HI) in Hb.
    pose proof (Nat.div_mod_eq (g_snap s) (winnerCount s)) as Hdm. rewrite <- Hp in Hdm.
    split; [|apply Nat.mod_upper_bound; exact Hw0].
    assert (Hsplit : winnerCount s * payout s = unpaid s * payout s + length (claims (g_log s)) * payout s)
      by (rewrite <- Hu; apply Nat.mul_add_distr_r).
    lia.
Qed.

(** Once every winner has claimed, only rounding dust and ETH forced in after
    the first claim remain. *)
Corollary settled_with_winners s :
  reachable s -> finalized s = true -> winnerCount s <> 0 -> unpaid s = 0 ->
  balance s = g_snap s mod winnerCount s + g_forcedPost s /\ g_snap s mod winnerCount s < winnerCount s.
Proof.
  intros R Hf Hw0 Hu0. pose proof (inv_reachable c Hc s R) as HI.
  pose proof (unpaid_plus_claims s HI Hf) as Hu.
  assert (Hn : claims (g_log s) <> []) by (intro E; rewrite E in Hu; simpl in Hu; lia).
  destruct (money_accounted s R Hf) as [_ [_ H]]. destruct (H Hn) as [Hb Hlt].
  rewrite Hu0 in Hb. simpl in Hb. split; [lia|exact Hlt].
Qed.

(** Once every seed is refunded in a pool nobody won, what remains is the
    money of late tickets (all of them are late) and forced ETH. *)
Corollary settled_without_winners s :
  reachable s -> finalized s = true -> winnerCount s = 0 -> sum_seed s = 0 ->
  balance s = sum_paid s + g_forcedPre s /\ (forall id, In id (minted s) -> isLate s id).
Proof.
  intros R Hf Hw0 Hs0. destruct (money_accounted s R Hf) as [H _].
  destruct (H Hw0) as [Hb [Hl _]]. split; [lia|exact Hl].
Qed.

(** ** 6. Timing *)

Definition first_proof_ok (s : State) (ts : nat) : Prop :=
  finalized s = false /\ crossingTime s = 0 /\ recordCrossing_ok c s ts.
Definition finalize_without_proof_ok (s : State) : Prop :=
  finalized s = false /\ crossingTime s = 0 /\ deadline c + NO_PROOF_DELAY c <= now s.

(** No moment admits both a first proof and a no-proof finalization. *)
Theorem no_moment_for_both s ts : ~ (first_proof_ok s ts /\ finalize_without_proof_ok s).
Proof.
  intros [[_ [H0 [_ [_ [Hw _]]]]] [_ [_ Hn]]]. specialize (Hw H0). lia.
Qed.

Lemma step_now_mono s a s' : step s a s' -> now s <= now s'.
Proof.
  intros H. inversion H; subst; simpl; try lia.
  - destruct (buys_frame _ _ (buyMany_buys c _ _ _ _ _ H)) as [_ [_ [_ [_ [_ [Hn _]]]]]]. lia.
  - unfold force_post. destruct (noClaimYet s); simpl; lia.
  - unfold recordCrossing. destruct (crossingTime s =? 0); simpl; lia.
  - unfold recordCrossing. destruct (crossingTime s =? 0); simpl; lia.
Qed.

(** One step and the crossing: a first proof happens before deadline + 30h
    and sets [finalizeAt = now + 24h]; after that the crossing only moves
    earlier and [finalizeAt] never changes. *)
Theorem crossing_step s a s' :
  step s a s' ->
  (crossingTime s = 0 -> crossingTime s' <> 0 ->
     now s < deadline c + NO_PROOF_DELAY c /\ finalizeAt s' = now s + FINALIZATION_DELAY c) /\
  (crossingTime s <> 0 ->
     crossingTime s' <> 0 /\ crossingTime s' <= crossingTime s /\ finalizeAt s' = finalizeAt s).
Proof.
  pose proof (wf_startTime c Hc) as Hs1.
  intros H. inversion H; subst; simpl;
    try (split; intros; [contradiction|repeat split; auto]).
  - destruct (buys_frame _ _ (buyMany_buys c _ _ _ _ _ H)) as [_ [_ [Hct [Hfa _]]]].
    rewrite Hct, Hfa. split; intros; [contradiction|repeat split; auto].
  - unfold force_post. destruct (noClaimYet s); simpl;
      (split; intros; [contradiction|repeat split; auto]).
  - match goal with Hok : recordCrossing_ok _ _ _ |- _ => destruct Hok as [Hst [Hdl [Hfirst Hearlier]]] end.
    try unfold recordCrossing.
    destruct (Nat.eqb_spec (crossingTime s) 0) as [Ec|Ec]; simpl.
    + split; intros; [split; auto|contradiction].
    + split; intros; [contradiction|]. specialize (Hearlier Ec). repeat split; lia.
  - match goal with Hok : recordCrossing_ok _ _ _ |- _ => destruct Hok as [Hst [Hdl [Hfirst Hearlier]]] end.
    try unfold recordCrossing.
    destruct (Nat.eqb_spec (crossingTime s) 0) as [Ec|Ec]; simpl.
    + split; intros; [split; auto|contradiction].
    + split; intros; [contradiction|]. specialize (Hearlier Ec). repeat split; lia.
Qed.

(** Once deadline + 30h has passed with no proof, no proof ever arrives. *)
Theorem no_first_proof_after_window s s' :
  crossingTime s = 0 -> deadline c + NO_PROOF_DELAY c <= now s -> star s s' -> crossingTime s' = 0.
Proof.
  intros Hc0 Hn H. revert Hc0 Hn. induction H as [s|s a s1 s2 Hst Hstar IH]; intros Hc0 Hn; auto.
  apply IH.
  - destruct (Nat.eq_dec (crossingTime s1) 0) as [E|E]; auto.
    destruct (crossing_step s a s1 Hst) as [Hfirst _]. destruct (Hfirst Hc0 E). lia.
  - pose proof (step_now_mono s a s1 Hst). lia.
Qed.

Theorem crossing_only_earlier s s' :
  star s s' -> crossingTime s <> 0 ->
  crossingTime s' <> 0 /\ crossingTime s' <= crossingTime s /\ finalizeAt s' = finalizeAt s.
Proof.
  intros H. induction H as [s|s a s1 s2 Hst Hstar IH]; intros Hne; [repeat split; auto|].
  destruct (crossing_step s a s1 Hst) as [_ Hlater]. destruct (Hlater Hne) as [Hne1 [Hle1 Hfa1]].
  destruct (IH Hne1) as [Hne2 [Hle2 Hfa2]]. repeat split; auto; lia.
Qed.

(** After finalization the result never changes, and [finalize()] cannot run again. *)
Theorem result_frozen s a s' :
  step s a s' -> finalized s = true ->
  finalized s' = true /\ target s' = target s /\ winners s' = winners s /\
  winnerCount s' = winnerCount s /\ crossingTime s' = crossingTime s /\ minted s' = minted s /\
  (forall W, a <> AFinalize W).
Proof.
  intros H Hf. inversion H; subst; simpl;
    try (match goal with
         | Hs : salesOpen _ _ |- _ => destruct Hs as [_ [Hnf _]]; congruence
         | Hnf : finalized _ = false |- _ => congruence
         end);
    try (repeat split; auto; intros W' HW'; discriminate).
  - unfold force_post. destruct (noClaimYet s); simpl; repeat split; auto; intros W' HW'; discriminate.
Qed.

(** [voidLate] never takes an in-time ticket out of the winner search. *)
Theorem voided_never_in_time s id :
  reachable s -> finalized s = true -> In id (voided s) -> target s <= boughtAt s id.
Proof.
  intros R Hf Hin. pose proof (inv_reachable c Hc s R) as HI.
  destruct (i_voided _ _ HI id Hin) as [_ [Hne Hle]].
  destruct (i_final _ _ HI Hf) as [_ [_ Ht]].
  destruct (targetOf_cases s) as [[H0 _]|[_ Ht0]]; [contradiction|]. rewrite Ht0 in Ht. lia.
Qed.

(** ** Transfers *)

(** The transfer rule: before finalization only while no proof exists and
    before the deadline; after it, only an unclaimed winner, by its owner. *)
Theorem transfer_rule s caller from to id approved s' :
  step s (ATransfer caller from to id approved) s' ->
  (finalized s = false -> crossingTime s = 0 /\ now s < deadline c) /\
  (finalized s = true -> caller = owner s id /\ isWinner s id /\ claimed s id = false).
Proof.
  intros H. inversion H; subst.
  match goal with Ht : transferable _ _ _ |- _ => unfold transferable in Ht; rename Ht into Htr end.
  split; intros Hf; rewrite Hf in Htr.
  - destruct Htr as [_ [Hc0 Hd]]. auto.
  - destruct Htr as [Hw Hcl]. repeat split; auto.
Qed.

(** From the first proof until finalization, no ticket changes hands. *)
Theorem owners_frozen_between_proof_and_finalization s a s' :
  step s a s' -> finalized s = false -> crossingTime s <> 0 -> owner s' = owner s.
Proof.
  intros H Hnf Hct. inversion H; subst; simpl; auto;
    try (match goal with Hs : salesOpen _ _ |- _ => destruct Hs as [Hc0 _]; contradiction end).
  - unfold force_post. destruct (noClaimYet s); reflexivity.
  - unfold recordCrossing. destruct (crossingTime s =? 0); reflexivity.
  - unfold recordCrossing. destruct (crossingTime s =? 0); reflexivity.
  - match goal with Ht : transferable _ _ _ |- _ => unfold transferable in Ht; rename Ht into Htr end.
    rewrite Hnf in Htr. destruct Htr as [_ [Hc0 _]]. contradiction.
Qed.

(** Transfers never move money or change who is owed what by id. *)
Theorem transfers_move_no_money s caller from to id approved s' :
  step s (ATransfer caller from to id approved) s' ->
  balance s' = balance s /\ g_log s' = g_log s /\ seedOf s' = seedOf s /\
  claimed s' = claimed s /\ payout s' = payout s /\ winners s' = winners s.
Proof. intros H. inversion H; subst. repeat split; reflexivity. Qed.

End Theorems.
