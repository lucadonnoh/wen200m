(** * Prelude: small generic facts about functions, lists and sums.

    Nothing here is specific to MomentPool. *)

From Coq Require Import Arith Lia List Bool.
Import ListNotations.
(* Any single command that runs longer than this fails instead of hanging. *)
Set Default Timeout 300.

(** Point update of a total map [nat -> A] (a Solidity [mapping]). *)
Definition upd {A : Type} (f : nat -> A) (k : nat) (v : A) : nat -> A :=
  fun x => if Nat.eqb x k then v else f x.
Arguments upd : simpl never.

Lemma upd_eq {A} (f : nat -> A) k v : upd f k v k = v.
Proof. unfold upd. now rewrite Nat.eqb_refl. Qed.

Lemma upd_neq {A} (f : nat -> A) k v x : x <> k -> upd f k v x = f x.
Proof. intros H. unfold upd. destruct (Nat.eqb_spec x k); congruence. Qed.

(** [sumf f l] = Σ_{x ∈ l} f x. *)
Fixpoint sumf (f : nat -> nat) (l : list nat) : nat :=
  match l with
  | [] => 0
  | x :: xs => f x + sumf f xs
  end.

Lemma sumf_app f l1 l2 : sumf f (l1 ++ l2) = sumf f l1 + sumf f l2.
Proof. induction l1; simpl; lia. Qed.

Lemma sumf_ext f g l : (forall x, In x l -> f x = g x) -> sumf f l = sumf g l.
Proof.
  induction l as [|x xs IH]; simpl; intros H; [reflexivity|].
  rewrite (H x (or_introl eq_refl)), IH; auto.
Qed.

Lemma sumf_upd_notin f k v l : ~ In k l -> sumf (upd f k v) l = sumf f l.
Proof.
  intros H. apply sumf_ext. intros x Hx. apply upd_neq.
  intro; subst; contradiction.
Qed.

Lemma sumf_upd_in f k v l :
  NoDup l -> In k l -> sumf (upd f k v) l + f k = sumf f l + v.
Proof.
  induction l as [|x xs IH]; simpl; intros Hnd Hin; [contradiction|].
  inversion Hnd as [|? ? Hx Hnd']; subst.
  destruct Hin as [-> | Hin].
  - rewrite upd_eq, sumf_upd_notin by assumption. lia.
  - rewrite upd_neq by (intro; subst; contradiction).
    specialize (IH Hnd' Hin). lia.
Qed.

Lemma sumf_lower f l b : (forall x, In x l -> b <= f x) -> length l * b <= sumf f l.
Proof.
  induction l as [|x xs IH]; simpl; intros H; [lia|].
  assert (b <= f x) by auto.
  assert (length xs * b <= sumf f xs) by (apply IH; auto).
  lia.
Qed.

(** Plain sum of a list. *)
Fixpoint lsum (l : list nat) : nat :=
  match l with
  | [] => 0
  | x :: xs => x + lsum xs
  end.

Lemma lsum_app l1 l2 : lsum (l1 ++ l2) = lsum l1 + lsum l2.
Proof. induction l1; simpl; lia. Qed.

Lemma lsum_const l c : (forall x, In x l -> x = c) -> lsum l = length l * c.
Proof.
  induction l as [|x xs IH]; simpl; intros H; [lia|].
  rewrite (H x (or_introl eq_refl)), IH by auto. lia.
Qed.

Lemma NoDup_same_length {A} (l1 l2 : list A) :
  NoDup l1 -> NoDup l2 -> (forall x, In x l1 <-> In x l2) -> length l1 = length l2.
Proof.
  intros H1 H2 H. apply Nat.le_antisymm; apply NoDup_incl_length; auto;
    intros x Hx; apply H; auto.
Qed.

Lemma existsb_eqb_In x l : existsb (Nat.eqb x) l = true <-> In x l.
Proof.
  rewrite existsb_exists. split.
  - intros [y [Hy Heq]]. apply Nat.eqb_eq in Heq. now subst.
  - intros H. exists x. now rewrite Nat.eqb_refl.
Qed.

Lemma existsb_eqb_notIn x l : existsb (Nat.eqb x) l = false <-> ~ In x l.
Proof.
  rewrite <- existsb_eqb_In. destruct (existsb (Nat.eqb x) l); intuition congruence.
Qed.

Lemma NoDup_snoc {A} (l : list A) x : NoDup l -> ~ In x l -> NoDup (l ++ [x]).
Proof.
  induction l as [|a l IH]; simpl; intros H Hx.
  - constructor; [intros []|constructor].
  - inversion H as [|? ? Ha Hl]; subst. constructor.
    + intros Hin. apply in_app_or in Hin as [Hin|[Hin|[]]]; [contradiction|].
      subst. apply Hx. now left.
    + apply IH; auto.
Qed.

Lemma map_eq_nil' {A B} (f : A -> B) l : map f l = [] -> l = [].
Proof. destruct l; simpl; congruence. Qed.

Lemma in_snoc {A} (l : list A) x y : In y (l ++ [x]) <-> In y l \/ y = x.
Proof.
  rewrite in_app_iff. simpl. split.
  - intros [H|[H|[]]]; [now left|now right].
  - intros [H|H]; [now left|right; left; now symmetry].
Qed.
