(** * The inductive invariant

    [Inv] holds in the deployed state and is preserved by every step, so it
    holds in every reachable state ([inv_reachable]). The theorems in
    Theorems.v are read off it. *)

From Coq Require Import Arith Lia List Bool.
Import ListNotations.
(* Any single command that runs longer than this fails instead of hanging. *)
Set Default Timeout 300.
From MomentPool Require Import Prelude Model.

Section Invariant.

Variable c : Config.
Hypothesis Hc : WF c.

(** Σ price paid over existing tickets. *)
Definition sum_paid (s : State) : nat := sumf (g_paid s) (minted s).
(** Σ seedOf over every address (the support of [seedOf] is in [g_seeders]). *)
Definition sum_seed (s : State) : nat := sumf (seedOf s) (g_seeders s).
(** What the pool must hold before the first claim. *)
Definition pot (s : State) : nat := sum_paid s + sum_seed s + g_forcedPre s.
Definition claimIds (s : State) : list nat := map fst (claims (g_log s)).
Definition claimTotal (s : State) : nat := lsum (map snd (claims (g_log s))).
(** Winners not yet claimed. *)
Definition unpaid (s : State) : nat := length (filter (fun id => negb (claimed s id)) (winners s)).

Record Inv (s : State) : Prop := {
  (** tickets *)
  i_nodup : NoDup (minted s);
  i_ids : forall id, In id (minted s) ->
            id < LATER_BASE c \/ (LATER_BASE c < id /\ id <= LATER_BASE c + laterSold s);
  i_paid : forall id, In id (minted s) -> basePrice c <= g_paid s id;
  i_bought_open : forall id, In id (minted s) -> boughtAt s id + minHorizon c <= deadline c;
  i_voided : forall id, In id (voided s) ->
               In id (minted s) /\ crossingTime s <> 0 /\ crossingTime s <= boughtAt s id;
  (** seeds *)
  i_seeders_nodup : NoDup (g_seeders s);
  i_seeders_supp : forall a, ~ In a (g_seeders s) -> seedOf s a = 0 /\ g_seeded s a = 0;
  i_seed : forall a,
      (seedOf s a = g_seeded s a /\ refundsOf a (g_log s) = []) \/
      (seedOf s a = 0 /\ 0 < g_seeded s a /\ refundsOf a (g_log s) = [g_seeded s a]);
  (** lifecycle *)
  i_open : finalized s = false ->
           winners s = [] /\ winnerCount s = 0 /\ g_log s = [] /\ (forall id, claimed s id = false);
  i_final : finalized s = true ->
            winners_spec (minted s) (boughtAt s) (target s) (winners s) /\
            winnerCount s = length (winners s) /\ target s = targetOf c s;
  i_claimed : forall id, claimed s id = true <-> In id (claimIds s);
  i_claims_nodup : NoDup (claimIds s);
  i_claims_win : forall id, In id (claimIds s) -> In id (winners s);
  i_claims_amt : forall x, In x (claims (g_log s)) -> snd x = payout s;
  i_refunds : refundsAll (g_log s) <> [] -> winnerCount s = 0;
  (** money *)
  i_pre : claims (g_log s) = [] -> balance s = pot s /\ g_forcedPost s = 0 /\ payout s = 0;
  i_post : claims (g_log s) <> [] ->
           g_snap s = pot s /\ balance s + claimTotal s = g_snap s + g_forcedPost s /\
           winnerCount s <> 0 /\ payout s = g_snap s / winnerCount s /\ basePrice c <= payout s;
  (** proofs of the crossing *)
  i_cross : crossingTime s <> 0 ->
            startTime c <= crossingTime s /\ crossingTime s < deadline c /\
            finalizeAt s < deadline c + NO_PROOF_DELAY c + FINALIZATION_DELAY c
}.

Ltac dinv H :=
  destruct H as [Hnd Hids Hpaid Hbo Hvoid Hsnd Hssupp Hseed Hopen Hfinal Hclaimed Hcnd Hcwin
                 Hcamt Hrefunds Hpre Hpost Hcross].

(** ** Log helpers *)

Lemma claims_snoc_claim l id to amt :
  claims (l ++ [PayClaim id to amt]) = claims l ++ [(id, amt)].
Proof. unfold claims. rewrite flat_map_app. simpl. rewrite ?app_nil_r. reflexivity. Qed.

Lemma claims_snoc_refund l a to amt : claims (l ++ [PayRefund a to amt]) = claims l.
Proof. unfold claims. rewrite flat_map_app. simpl. rewrite ?app_nil_r. reflexivity. Qed.

Lemma refundsOf_snoc_claim b l id to amt :
  refundsOf b (l ++ [PayClaim id to amt]) = refundsOf b l.
Proof. unfold refundsOf. rewrite flat_map_app. simpl. rewrite ?app_nil_r. reflexivity. Qed.

Lemma refundsOf_snoc_refund b l a to amt :
  refundsOf b (l ++ [PayRefund a to amt]) = refundsOf b l ++ (if Nat.eqb a b then [amt] else []).
Proof. unfold refundsOf. rewrite flat_map_app. simpl. rewrite ?app_nil_r. reflexivity. Qed.

Lemma refundsAll_snoc_claim l id to amt : refundsAll (l ++ [PayClaim id to amt]) = refundsAll l.
Proof. unfold refundsAll. rewrite flat_map_app. simpl. rewrite ?app_nil_r. reflexivity. Qed.

Lemma refundsAll_snoc_refund l a to amt : refundsAll (l ++ [PayRefund a to amt]) = refundsAll l ++ [amt].
Proof. unfold refundsAll. rewrite flat_map_app. reflexivity. Qed.

Lemma noClaimYet_iff s : noClaimYet s = true <-> claims (g_log s) = [].
Proof. unfold noClaimYet. destruct (claims (g_log s)); intuition congruence. Qed.

Lemma noClaimYet_false s : noClaimYet s = false <-> claims (g_log s) <> [].
Proof. unfold noClaimYet. destruct (claims (g_log s)); intuition congruence. Qed.

(** ** Each step preserves [Inv] *)

Lemma inv_init t0 b0 : Inv (init t0 b0).
Proof.
  constructor; unfold claimIds, pot, sum_paid, sum_seed; simpl.
  - constructor.
  - intros ? [].
  - intros ? [].
  - intros ? [].
  - intros ? [].
  - constructor.
  - auto.
  - left; auto.
  - repeat split; auto.
  - discriminate.
  - split; [discriminate|intros []].
  - constructor.
  - intros ? [].
  - intros ? [].
  - auto.
  - auto.
  - intros H; now contradiction H.
  - intros H; now contradiction H.
Qed.

Lemma inv_tick s t : Inv s -> Inv (set_now s t).
Proof. intros []; constructor; simpl; auto. Qed.

Lemma inv_transfer s f : Inv s -> Inv (set_owner s f).
Proof. intros []; constructor; simpl; auto. Qed.

Lemma inv_laterSold s n : Inv s -> laterSold s <= n -> Inv (set_laterSold s n).
Proof.
  intros HI Hn. dinv HI. constructor; simpl; auto.
  intros id Hin. specialize (Hids id Hin). lia.
Qed.

Lemma pot_mint s to id p :
  ~ In id (minted s) -> pot (mint s to id p) = pot s + p.
Proof.
  intros Hfresh. unfold pot, sum_paid, sum_seed, mint. simpl.
  rewrite sumf_app, sumf_upd_notin by assumption. simpl. rewrite upd_eq. lia.
Qed.

Lemma inv_mint s to id p :
  Inv s -> salesOpen c s -> ~ In id (minted s) -> basePrice c <= p ->
  (id < LATER_BASE c \/ (LATER_BASE c < id /\ id <= LATER_BASE c + laterSold s)) ->
  Inv (mint s to id p).
Proof.
  intros HI Hopen0 Hfresh Hp Hid.
  pose proof (pot_mint s to id p Hfresh) as Hpot.
  destruct Hopen0 as [Hct [Hnf [Hst Hdl]]].
  dinv HI.
  set (s' := mint s to id p) in *.
  assert (Emin : minted s' = minted s ++ [id]) by reflexivity.
  assert (Epaid : g_paid s' = upd (g_paid s) id p) by reflexivity.
  assert (Ebought : boughtAt s' = upd (boughtAt s) id (now s)) by reflexivity.
  assert (Ebal : balance s' = balance s + p) by reflexivity.
  assert (Elog : g_log s' = g_log s) by reflexivity.
  destruct (Hopen Hnf) as [_ [_ [Hlog _]]].
  constructor.
  - rewrite Emin. apply NoDup_snoc; auto.
  - rewrite Emin. intros x Hx. apply in_snoc in Hx as [Hx| ->]; auto.
  - rewrite Emin, Epaid. intros x Hx. apply in_snoc in Hx as [Hx| ->].
    + rewrite upd_neq by (intro; subst; contradiction). auto.
    + now rewrite upd_eq.
  - rewrite Emin, Ebought. intros x Hx. apply in_snoc in Hx as [Hx| ->].
    + rewrite upd_neq by (intro; subst; contradiction). auto.
    + rewrite upd_eq. lia.
  - intros x Hx. destruct (Hvoid x Hx) as [_ [Hne _]]. contradiction.
  - exact Hsnd.
  - exact Hssupp.
  - exact Hseed.
  - exact Hopen.
  - intros Hf. change (finalized s = true) in Hf. congruence.
  - exact Hclaimed.
  - exact Hcnd.
  - exact Hcwin.
  - exact Hcamt.
  - exact Hrefunds.
  - intros Hcl. rewrite Elog in Hcl. destruct (Hpre Hcl) as [Hb [Hf Hpay]].
    rewrite Hpot, Ebal. split; [lia|split; assumption].
  - rewrite Elog, Hlog. intros H; now contradiction H.
  - intros H. change (crossingTime s <> 0) in H. contradiction.
Qed.

Lemma salesOpen_mint s to id p : salesOpen c s -> salesOpen c (mint s to id p).
Proof. unfold salesOpen, mint. simpl. auto. Qed.

(** [buyMany] is a sequence of [buy]s at the same price and time. *)
Inductive buys : State -> State -> Prop :=
| buys_refl s : buys s s
| buys_step s s1 s2 caller value slot :
    step c s (ABuy caller value slot) s1 -> buys s1 s2 -> buys s s2.

Lemma buyLoop_buys slots : forall s to s' n,
  salesOpen c s -> Forall (fun x => x < LATER_BASE c) slots ->
  buyLoop c s to (price c (now s)) slots = Some (s', n) ->
  buys s s'.
Proof.
  induction slots as [|x xs IH]; simpl; intros s to s' n Hopen Hall Hloop.
  - inversion Hloop; subst. constructor.
  - inversion Hall as [|? ? Hx Hxs]; subst.
    destruct (existsb (Nat.eqb x) (minted s)) eqn:Hex.
    + eapply IH; eauto.
    + destruct (slotOkb c s x) eqn:Hok; [|discriminate].
      destruct (buyLoop c (mint s to x (price c (now s))) to (price c (now s)) xs) as [[s1 n1]|] eqn:Hrest;
        [|discriminate].
      inversion Hloop; subst.
      unfold slotOkb in Hok. apply andb_true_iff in Hok as [Hok Hdl].
      apply andb_true_iff in Hok as [Hlb Hsoon].
      apply Nat.ltb_lt in Hlb. apply Nat.leb_le in Hsoon. apply Nat.ltb_lt in Hdl.
      eapply buys_step.
      * apply (StBuy c s to (price c (now s)) x); auto.
        apply existsb_eqb_notIn. exact Hex.
      * apply IH with (to := to) (n := n1);
          [apply salesOpen_mint; exact Hopen | exact Hxs | exact Hrest].
Qed.

Lemma buyMany_buys s caller value slots s' :
  step c s (ABuyMany caller value slots) s' -> buys s s'.
Proof.
  intros H. inversion H; subst. eapply buyLoop_buys; eauto.
Qed.

Lemma inv_buy s caller value slot s' :
  Inv s -> step c s (ABuy caller value slot) s' -> Inv s'.
Proof.
  intros HI H. inversion H; subst.
  apply inv_mint; auto. apply (wf_price c Hc).
Qed.

Lemma inv_buys s s' : Inv s -> buys s s' -> Inv s'.
Proof. intros HI H. induction H; auto. apply IHbuys. eapply inv_buy; eauto. Qed.

Lemma inv_buyLater s caller :
  Inv s -> salesOpen c s ->
  Inv (mint (set_laterSold s (S (laterSold s))) caller (LATER_BASE c + S (laterSold s)) (price c (now s))).
Proof.
  intros HI Ho. pose proof (i_ids _ HI) as Hids.
  apply inv_mint.
  - apply inv_laterSold; auto.
  - exact Ho.
  - simpl. intros Hin. specialize (Hids _ Hin). lia.
  - apply (wf_price c Hc).
  - simpl. right. lia.
Qed.

Lemma inv_seed s a v : Inv s -> finalized s = false -> Inv (seed_post s a v).
Proof.
  intros HI Hnf. dinv HI.
  destruct (Hopen Hnf) as [Hw [Hwc [Hlog Hcl]]].
  assert (Hsum : sumf (upd (seedOf s) a (seedOf s a + v))
                   (if existsb (Nat.eqb a) (g_seeders s) then g_seeders s else g_seeders s ++ [a])
                 = sum_seed s + v).
  { unfold sum_seed.
    destruct (existsb (Nat.eqb a) (g_seeders s)) eqn:Hex.
    - apply existsb_eqb_In in Hex.
      pose proof (sumf_upd_in (seedOf s) a (seedOf s a + v) _ Hsnd Hex). lia.
    - apply existsb_eqb_notIn in Hex.
      rewrite sumf_app, sumf_upd_notin by assumption. simpl. rewrite upd_eq.
      destruct (Hssupp a Hex) as [H0 _]. lia. }
  assert (Hpot : pot (seed_post s a v) = pot s + v).
  { unfold pot.
    change (sum_paid (seed_post s a v)) with (sum_paid s).
    change (g_forcedPre (seed_post s a v)) with (g_forcedPre s).
    change (sum_seed (seed_post s a v)) with
      (sumf (upd (seedOf s) a (seedOf s a + v))
         (if existsb (Nat.eqb a) (g_seeders s) then g_seeders s else g_seeders s ++ [a])).
    rewrite Hsum. lia. }
  constructor.
  - exact Hnd.
  - exact Hids.
  - exact Hpaid.
  - exact Hbo.
  - exact Hvoid.
  - unfold seed_post; simpl.
    destruct (existsb (Nat.eqb a) (g_seeders s)) eqn:Hex; auto.
    apply NoDup_snoc; auto. apply existsb_eqb_notIn; auto.
  - unfold seed_post; simpl.
    intros x Hx. destruct (existsb (Nat.eqb a) (g_seeders s)) eqn:Hex.
    + assert (x <> a) by (intro; subst; apply Hx; apply existsb_eqb_In; auto).
      rewrite !upd_neq by auto. auto.
    + assert (x <> a) by (intro; subst; apply Hx; apply in_snoc; auto).
      rewrite !upd_neq by auto. apply Hssupp. intro; apply Hx; apply in_snoc; auto.
  - unfold seed_post; simpl.
    intros x. destruct (Nat.eq_dec x a) as [->|Hne].
    + rewrite !upd_eq. left. rewrite Hlog. split; [|reflexivity].
      destruct (Hseed a) as [[H1 _]|[H1 [H2 H3]]]; [lia|].
      rewrite Hlog in H3. discriminate.
    + rewrite !upd_neq by auto. auto.
  - exact Hopen.
  - exact Hfinal.
  - exact Hclaimed.
  - exact Hcnd.
  - exact Hcwin.
  - exact Hcamt.
  - exact Hrefunds.
  - intros Hc0. destruct (Hpre Hc0) as [Hb [Hf Hp]].
    rewrite Hpot. change (balance (seed_post s a v)) with (balance s + v).
    repeat split; [lia|exact Hf|exact Hp].
  - change (g_log (seed_post s a v)) with (g_log s). rewrite Hlog. intros H; now contradiction H.
  - exact Hcross.
Qed.

Lemma inv_force s v : Inv s -> Inv (force_post s v).
Proof.
  intros HI. dinv HI. unfold force_post.
  destruct (noClaimYet s) eqn:Hn.
  - apply noClaimYet_iff in Hn.
    constructor.
    + exact Hnd.
    + exact Hids.
    + exact Hpaid.
    + exact Hbo.
    + exact Hvoid.
    + exact Hsnd.
    + exact Hssupp.
    + exact Hseed.
    + exact Hopen.
    + exact Hfinal.
    + exact Hclaimed.
    + exact Hcnd.
    + exact Hcwin.
    + exact Hcamt.
    + exact Hrefunds.
    + intros _. destruct (Hpre Hn) as [Hb [Hf Hp]].
      unfold pot, sum_paid, sum_seed in *; simpl. lia.
    + simpl. intros H; contradiction.
    + exact Hcross.
  - apply noClaimYet_false in Hn.
    constructor.
    + exact Hnd.
    + exact Hids.
    + exact Hpaid.
    + exact Hbo.
    + exact Hvoid.
    + exact Hsnd.
    + exact Hssupp.
    + exact Hseed.
    + exact Hopen.
    + exact Hfinal.
    + exact Hclaimed.
    + exact Hcnd.
    + exact Hcwin.
    + exact Hcamt.
    + exact Hrefunds.
    + simpl. intros H; contradiction.
    + intros _. destruct (Hpost Hn) as [Hs [Hb [Hw [Hp Hbp]]]].
      unfold pot, sum_paid, sum_seed, claimTotal in *; simpl. lia.
    + exact Hcross.
Qed.

Lemma inv_record s ts :
  Inv s -> finalized s = false -> recordCrossing_ok c s ts -> Inv (recordCrossing c s ts).
Proof.
  intros HI Hnf [Hst [Hdl [Hfirst Hearlier]]].
  pose proof (wf_startTime c Hc) as Hs1.
  dinv HI. unfold recordCrossing.
  destruct (Nat.eqb_spec (crossingTime s) 0) as [H0|H0]; constructor.
  - exact Hnd.
  - exact Hids.
  - exact Hpaid.
  - exact Hbo.
  - simpl. intros x Hx. destruct (Hvoid x Hx) as [_ [Hne _]]. contradiction.
  - exact Hsnd.
  - exact Hssupp.
  - exact Hseed.
  - exact Hopen.
  - simpl. rewrite Hnf; discriminate.
  - exact Hclaimed.
  - exact Hcnd.
  - exact Hcwin.
  - exact Hcamt.
  - exact Hrefunds.
  - exact Hpre.
  - exact Hpost.
  - simpl. intros _. specialize (Hfirst H0). lia.
  - exact Hnd.
  - exact Hids.
  - exact Hpaid.
  - exact Hbo.
  - simpl. intros x Hx. destruct (Hvoid x Hx) as [Hm [Hne Hle]].
    specialize (Hearlier H0). repeat split; auto; lia.
  - exact Hsnd.
  - exact Hssupp.
  - exact Hseed.
  - exact Hopen.
  - simpl. rewrite Hnf; discriminate.
  - exact Hclaimed.
  - exact Hcnd.
  - exact Hcwin.
  - exact Hcamt.
  - exact Hrefunds.
  - exact Hpre.
  - exact Hpost.
  - simpl. intros _. destruct (Hcross H0) as [_ [_ Hfa]]. specialize (Hearlier H0). lia.
Qed.

Lemma inv_void s ids :
  Inv s -> crossingTime s <> 0 ->
  (forall id, In id ids -> id < LATER_BASE c -> In id (minted s) /\ crossingTime s <= boughtAt s id) ->
  Inv (set_voided s (voided s ++ filter (fun id => id <? LATER_BASE c) ids)).
Proof.
  intros HI Hct Hids0. dinv HI. constructor.
  - exact Hnd.
  - exact Hids.
  - exact Hpaid.
  - exact Hbo.
  - simpl. intros x Hx. apply in_app_or in Hx as [Hx|Hx]; auto.
    apply filter_In in Hx as [Hx Hlt]. apply Nat.ltb_lt in Hlt.
    destruct (Hids0 x Hx Hlt). auto.
  - exact Hsnd.
  - exact Hssupp.
  - exact Hseed.
  - exact Hopen.
  - exact Hfinal.
  - exact Hclaimed.
  - exact Hcnd.
  - exact Hcwin.
  - exact Hcamt.
  - exact Hrefunds.
  - exact Hpre.
  - exact Hpost.
  - exact Hcross.
Qed.

Lemma inv_finalize s W :
  Inv s -> finalized s = false ->
  winners_spec (minted s) (boughtAt s) (targetOf c s) W ->
  Inv (finalize_post c s W).
Proof.
  intros HI Hnf Hspec. dinv HI.
  destruct (Hopen Hnf) as [Hw [Hwc [Hlog Hcl]]].
  constructor.
  - exact Hnd.
  - exact Hids.
  - exact Hpaid.
  - exact Hbo.
  - exact Hvoid.
  - exact Hsnd.
  - exact Hssupp.
  - exact Hseed.
  - simpl. discriminate.
  - intros _. split; [exact Hspec|split; reflexivity].
  - unfold claimIds; simpl. rewrite Hlog. simpl. intros id. rewrite Hcl. split; [discriminate|intros []].
  - unfold claimIds; simpl. rewrite Hlog. constructor.
  - unfold claimIds; simpl. rewrite Hlog. intros x [].
  - simpl. rewrite Hlog. intros x [].
  - simpl. rewrite Hlog. intros H; now contradiction H.
  - exact Hpre.
  - simpl. rewrite Hlog. intros H; now contradiction H.
  - exact Hcross.
Qed.

(** The snapshot is at least [winnerCount * basePrice]: every winner is a
    distinct existing ticket that paid at least [basePrice], and nothing has
    left the pool before the first claim. *)
Lemma pot_ge_winners s :
  Inv s -> finalized s = true -> winnerCount s * basePrice c <= pot s.
Proof.
  intros HI Hf. dinv HI.
  destruct (Hfinal Hf) as [[HWnd [HWin _]] [Hwc _]].
  assert (Hlen : length (winners s) <= length (minted s)).
  { apply NoDup_incl_length; auto. intros x Hx. apply HWin; auto. }
  pose proof (sumf_lower (g_paid s) (minted s) (basePrice c) Hpaid).
  unfold pot, sum_paid. rewrite Hwc.
  pose proof (Nat.mul_le_mono_r _ _ (basePrice c) Hlen). lia.
Qed.

Lemma inv_claim s caller id :
  Inv s -> finalized s = true -> In id (winners s) -> claimed s id = false ->
  claimAmount s <= balance s -> Inv (claim_post s caller id).
Proof.
  intros HI Hf Hw Hncl Hamt.
  pose proof (pot_ge_winners s HI Hf) as Hpotw.
  pose proof (wf_basePrice c Hc) as Hb1.
  dinv HI.
  destruct (Hfinal Hf) as [Hspec [Hwc Htgt]].
  set (amt := claimAmount s) in *.
  set (s' := claim_post s caller id).
  assert (Elog : g_log s' = g_log s ++ [PayClaim id caller amt]) by reflexivity.
  assert (Ecl : claimed s' = upd (claimed s) id true) by reflexivity.
  assert (Epay : payout s' = amt) by reflexivity.
  assert (Ebal : balance s' = balance s - amt) by reflexivity.
  assert (Esnap : g_snap s' = if noClaimYet s then balance s else g_snap s) by reflexivity.
  assert (Epot : pot s' = pot s) by reflexivity.
  assert (Ecls : claims (g_log s') = claims (g_log s) ++ [(id, amt)])
    by (rewrite Elog; apply claims_snoc_claim).
  assert (Eids : claimIds s' = claimIds s ++ [id])
    by (unfold claimIds; rewrite Ecls, map_app; reflexivity).
  assert (Etot : claimTotal s' = claimTotal s + amt)
    by (unfold claimTotal; rewrite Ecls, map_app, lsum_app; simpl; lia).
  assert (Hwc0 : winnerCount s <> 0).
  { rewrite Hwc. destruct (winners s); simpl; [contradiction|discriminate]. }
  assert (Hnotin : ~ In id (claimIds s)).
  { intros Hin. apply Hclaimed in Hin. congruence. }
  (* once a claim was made, the amount paid is the stored payout *)
  assert (Hamt_eq : claims (g_log s) <> [] -> amt = payout s).
  { intros Hne. destruct (Hpost Hne) as [_ [_ [_ [_ Hp]]]].
    unfold amt, claimAmount. destruct (Nat.eqb_spec (payout s) 0); lia. }
  constructor.
  - exact Hnd.
  - exact Hids.
  - exact Hpaid.
  - exact Hbo.
  - exact Hvoid.
  - exact Hsnd.
  - exact Hssupp.
  - intros a. rewrite Elog, refundsOf_snoc_claim. apply Hseed.
  - simpl. rewrite Hf. discriminate.
  - intros _. exact (conj Hspec (conj Hwc Htgt)).
  - intros x. rewrite Ecl, Eids, in_snoc. destruct (Nat.eq_dec x id) as [->|Hne].
    + rewrite upd_eq. split; [intros _; now right|reflexivity].
    + rewrite upd_neq by auto. rewrite Hclaimed.
      split; [intros H; now left|intros [H|H]; [exact H|contradiction]].
  - rewrite Eids. apply NoDup_snoc; auto.
  - intros x. rewrite Eids, in_snoc. intros [Hx| ->]; auto.
  - intros x. rewrite Ecls, in_snoc, Epay. intros [Hx| ->]; [|reflexivity].
    rewrite (Hcamt x Hx). symmetry. apply Hamt_eq.
    intro E; rewrite E in Hx; contradiction.
  - rewrite Elog, refundsAll_snoc_claim. exact Hrefunds.
  - rewrite Ecls. intros H. destruct (claims (g_log s)); discriminate.
  - intros _. rewrite Esnap, Epot, Ebal, Etot, Epay.
    change (g_forcedPost s') with (g_forcedPost s).
    change (winnerCount s') with (winnerCount s).
    destruct (noClaimYet s) eqn:Hn.
    + apply noClaimYet_iff in Hn. destruct (Hpre Hn) as [Hbal [Hfp Hp0]].
      assert (Hamt' : amt = balance s / winnerCount s)
        by (unfold amt, claimAmount; rewrite Hp0; reflexivity).
      assert (Ht0 : claimTotal s = 0) by (unfold claimTotal; rewrite Hn; reflexivity).
      refine (conj _ (conj _ (conj _ (conj _ _)))).
      * exact Hbal.
      * rewrite Ht0, Hfp. clear -Hamt. lia.
      * exact Hwc0.
      * exact Hamt'.
      * rewrite Hamt'. apply Nat.div_le_lower_bound; [exact Hwc0|].
        rewrite Hbal. exact Hpotw.
    + apply noClaimYet_false in Hn. destruct (Hpost Hn) as [Hs [Hbal [_ [Hp Hbp]]]].
      specialize (Hamt_eq Hn).
      refine (conj _ (conj _ (conj _ (conj _ _)))).
      * exact Hs.
      * clear -Hamt Hbal. lia.
      * exact Hwc0.
      * rewrite Hamt_eq. exact Hp.
      * rewrite Hamt_eq. exact Hbp.
  - exact Hcross.
Qed.

Lemma inv_refund s a to :
  Inv s -> finalized s = true -> winnerCount s = 0 -> 0 < seedOf s a -> seedOf s a <= balance s ->
  Inv (refund_post s a to).
Proof.
  intros HI Hf Hwc Hpos Hle. dinv HI.
  destruct (Hfinal Hf) as [_ [Hwl _]].
  assert (Hw : winners s = []) by (destruct (winners s); simpl in *; congruence).
  assert (Hnc : claims (g_log s) = []).
  { apply (map_eq_nil' fst). destruct (map fst (claims (g_log s))) as [|x l] eqn:E; auto.
    exfalso. specialize (Hcwin x). unfold claimIds in Hcwin. rewrite E, Hw in Hcwin.
    apply Hcwin. now left. }
  assert (Ha : In a (g_seeders s)).
  { destruct (in_dec Nat.eq_dec a (g_seeders s)) as [|Hn]; auto.
    destruct (Hssupp a Hn). lia. }
  set (amt := seedOf s a) in *.
  set (s' := refund_post s a to).
  assert (Elog : g_log s' = g_log s ++ [PayRefund a to amt]) by reflexivity.
  assert (Eseed : seedOf s' = upd (seedOf s) a 0) by reflexivity.
  assert (Ebal : balance s' = balance s - amt) by reflexivity.
  assert (Ecls : claims (g_log s') = claims (g_log s))
    by (rewrite Elog; apply claims_snoc_refund).
  assert (Eids : claimIds s' = claimIds s) by (unfold claimIds; rewrite Ecls; reflexivity).
  assert (Epot : pot s' + amt = pot s).
  { unfold pot, sum_paid, sum_seed. rewrite Eseed.
    change (g_seeders s') with (g_seeders s). change (minted s') with (minted s).
    change (g_paid s') with (g_paid s). change (g_forcedPre s') with (g_forcedPre s).
    pose proof (sumf_upd_in (seedOf s) a 0 _ Hsnd Ha). unfold amt. lia. }
  constructor.
  - exact Hnd.
  - exact Hids.
  - exact Hpaid.
  - exact Hbo.
  - exact Hvoid.
  - exact Hsnd.
  - intros x Hx. rewrite Eseed. destruct (Nat.eq_dec x a) as [->|Hne]; [contradiction|].
    rewrite upd_neq by auto. apply Hssupp. exact Hx.
  - intros x. rewrite Elog, refundsOf_snoc_refund, Eseed. destruct (Nat.eq_dec x a) as [->|Hne].
    + rewrite upd_eq, Nat.eqb_refl. right.
      destruct (Hseed a) as [[H1 H2]|[H1 _]]; [|unfold amt in *; lia].
      rewrite H2. unfold amt in *. split; [reflexivity|].
      change (g_seeded s' a) with (g_seeded s a). split; [lia|].
      rewrite <- H1. reflexivity.
    + rewrite upd_neq by auto. assert (Nat.eqb a x = false) as -> by (apply Nat.eqb_neq; auto).
      rewrite app_nil_r. apply Hseed.
  - simpl. rewrite Hf. discriminate.
  - exact Hfinal.
  - rewrite Eids. exact Hclaimed.
  - rewrite Eids. exact Hcnd.
  - rewrite Eids. exact Hcwin.
  - rewrite Ecls. exact Hcamt.
  - intros _. exact Hwc.
  - rewrite Ecls. intros _. destruct (Hpre Hnc) as [Hb [Hfp Hp]].
    rewrite Ebal. repeat split; auto. lia.
  - rewrite Ecls. intros H; contradiction.
  - exact Hcross.
Qed.

Theorem inv_step s a s' : Inv s -> step c s a s' -> Inv s'.
Proof.
  intros HI H. destruct H.
  - apply inv_tick; auto.
  - apply inv_mint; auto. apply (wf_price c Hc).
  - eapply inv_buys; eauto. eapply buyLoop_buys; eauto.
  - apply inv_buyLater; auto.
  - apply inv_seed; auto.
  - apply inv_force; auto.
  - apply inv_record; auto.
  - apply inv_record; auto.
  - apply inv_void; auto.
  - apply inv_finalize; auto.
  - apply inv_claim; auto.
  - apply inv_refund; auto.
  - apply inv_transfer; auto.
Qed.

Theorem inv_star s s' : Inv s -> star c s s' -> Inv s'.
Proof. intros HI H. induction H; auto. apply IHstar. eapply inv_step; eauto. Qed.

Theorem inv_reachable s : reachable c s -> Inv s.
Proof. intros [t0 [b0 H]]. eapply inv_star; eauto. apply inv_init. Qed.

End Invariant.
