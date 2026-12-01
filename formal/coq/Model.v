(** * Model: MomentPool (src/MomentPool.sol @ 1082611) as a labelled transition system.

    One [step] is one successful top-level transaction (or one forced-ETH
    credit, or the passage of time). A reverted transaction changes nothing,
    so it is simply not a step. Line numbers refer to src/MomentPool.sol.

    Amounts and times are unbounded naturals. Solidity's checked arithmetic
    can only revert on values far beyond any real balance or timestamp. *)

From Coq Require Import Arith Lia List Bool.
Import ListNotations.
(* Any single command that runs longer than this fails instead of hanging. *)
Set Default Timeout 300.
From MomentPool Require Import Prelude.

Definition addr := nat.   (** address 0 is [address(0)] *)

(** ** Deploy-time configuration (immutables, lines 59-81) *)
Record Config := {
  startTime : nat;
  deadline : nat;
  minHorizon : nat;
  genesisTime : nat;
  slotSeconds : nat;
  basePrice : nat;
  (** [price()] (lines 199-203) as a function of [block.timestamp]. *)
  price : nat -> nat;
  (** [LATER_BASE = 1 << 64] (line 68). Kept abstract: what matters is
      that a slot id is a [uint64], so it is below [LATER_BASE]. *)
  LATER_BASE : nat;
  (** [FINALIZATION_DELAY = 24 hours], [NO_PROOF_DELAY = 30 hours]
      (lines 59, 64). No theorem depends on their values. *)
  FINALIZATION_DELAY : nat;
  NO_PROOF_DELAY : nat
}.

(** What the proofs assume about the configuration. *)
Record WF (c : Config) : Prop := {
  (** constructor, line 168: [basePrice != 0] *)
  wf_basePrice : 1 <= basePrice c;
  (** every ticket costs at least [basePrice]: [price()] is [basePrice],
      [maxPrice], or [mulWad(basePrice, expWad(x))] with [x >= 0]. This is the
      one arithmetic fact about Solady's [expWad] the proofs take on trust. *)
  wf_price : forall t, basePrice c <= price c t;
  (** [startTime > 0]: the deploy script uses [block.timestamp]. Needed because
      [crossingTime == 0] means "no proof yet" (line 92) and a proof's
      timestamp is at least [startTime] (line 334). *)
  wf_startTime : 1 <= startTime c;
  (** constructor, line 172: [minHorizon >= FINALIZATION_DELAY = 24h] *)
  wf_minHorizon : 1 <= minHorizon c
}.

(** ** Ghost: every ETH payment the pool makes (besides same-call excess refunds) *)
Inductive payment :=
| PayClaim (id : nat) (to : addr) (amount : nat)          (** [claim], line 545 *)
| PayRefund (seeder : addr) (to : addr) (amount : nat).   (** [refundSeed], line 559 *)

(** ** State

    Contract storage that matters for money, lifecycle and ownership, plus
    ghost fields (prefixed [g_]) that only record history for the theorems.
    The two-level bitmap, [bestDistance], [winningSlotBelow/Above],
    [belowWins/aboveWins/laterWins/laterCounted] (lines 98-112) are abstracted
    by [winners]: [isWinner(id)] (lines 528-532) is [In id winners] once
    finalized. *)
Record State := {
  now : nat;                    (** [block.timestamp] of the current block *)
  balance : nat;                (** [address(this).balance] *)
  minted : list nat;            (** ids of existing tokens ([_exists]), in mint order *)
  owner : nat -> addr;          (** [ownerOf] *)
  boughtAt : nat -> nat;        (** Solady extra data = purchase time (lines 265, 288) *)
  laterSold : nat;              (** line 89 *)
  seedOf : addr -> nat;         (** line 90 *)
  crossingTime : nat;           (** line 92, 0 = no proof yet *)
  finalizeAt : nat;             (** line 94 *)
  finalized : bool;             (** line 95 *)
  target : nat;                 (** line 96 *)
  winners : list nat;           (** the winner set found by [_pickWinners] *)
  winnerCount : nat;            (** line 113 *)
  payout : nat;                 (** line 114, 0 = not set yet *)
  claimed : nat -> bool;        (** line 115 *)
  voided : list nat;            (** slots [voidLate] took out of the bitmap (line 373) *)
  (* ghost *)
  g_paid : nat -> nat;          (** price paid for each ticket *)
  g_seeders : list addr;        (** every address that ever called [seed()] *)
  g_seeded : addr -> nat;       (** total each address ever sent to [seed()] *)
  g_forcedPre : nat;            (** ETH forced in before the first claim (incl. pre-deploy) *)
  g_forcedPost : nat;           (** ETH forced in after the first claim *)
  g_snap : nat;                 (** balance read by the first claim (line 544) *)
  g_log : list payment          (** every claim / seed-refund payment, in order *)
}.

(** Field setters (generated; each copies every other field). *)
Definition set_now (s : State) (v : nat) : State :=
  {| now := v; balance := balance s; minted := minted s; owner := owner s; boughtAt := boughtAt s; laterSold := laterSold s; seedOf := seedOf s; crossingTime := crossingTime s; finalizeAt := finalizeAt s; finalized := finalized s; target := target s; winners := winners s; winnerCount := winnerCount s; payout := payout s; claimed := claimed s; voided := voided s; g_paid := g_paid s; g_seeders := g_seeders s; g_seeded := g_seeded s; g_forcedPre := g_forcedPre s; g_forcedPost := g_forcedPost s; g_snap := g_snap s; g_log := g_log s |}.
Definition set_balance (s : State) (v : nat) : State :=
  {| now := now s; balance := v; minted := minted s; owner := owner s; boughtAt := boughtAt s; laterSold := laterSold s; seedOf := seedOf s; crossingTime := crossingTime s; finalizeAt := finalizeAt s; finalized := finalized s; target := target s; winners := winners s; winnerCount := winnerCount s; payout := payout s; claimed := claimed s; voided := voided s; g_paid := g_paid s; g_seeders := g_seeders s; g_seeded := g_seeded s; g_forcedPre := g_forcedPre s; g_forcedPost := g_forcedPost s; g_snap := g_snap s; g_log := g_log s |}.
Definition set_minted (s : State) (v : list nat) : State :=
  {| now := now s; balance := balance s; minted := v; owner := owner s; boughtAt := boughtAt s; laterSold := laterSold s; seedOf := seedOf s; crossingTime := crossingTime s; finalizeAt := finalizeAt s; finalized := finalized s; target := target s; winners := winners s; winnerCount := winnerCount s; payout := payout s; claimed := claimed s; voided := voided s; g_paid := g_paid s; g_seeders := g_seeders s; g_seeded := g_seeded s; g_forcedPre := g_forcedPre s; g_forcedPost := g_forcedPost s; g_snap := g_snap s; g_log := g_log s |}.
Definition set_owner (s : State) (v : nat -> addr) : State :=
  {| now := now s; balance := balance s; minted := minted s; owner := v; boughtAt := boughtAt s; laterSold := laterSold s; seedOf := seedOf s; crossingTime := crossingTime s; finalizeAt := finalizeAt s; finalized := finalized s; target := target s; winners := winners s; winnerCount := winnerCount s; payout := payout s; claimed := claimed s; voided := voided s; g_paid := g_paid s; g_seeders := g_seeders s; g_seeded := g_seeded s; g_forcedPre := g_forcedPre s; g_forcedPost := g_forcedPost s; g_snap := g_snap s; g_log := g_log s |}.
Definition set_boughtAt (s : State) (v : nat -> nat) : State :=
  {| now := now s; balance := balance s; minted := minted s; owner := owner s; boughtAt := v; laterSold := laterSold s; seedOf := seedOf s; crossingTime := crossingTime s; finalizeAt := finalizeAt s; finalized := finalized s; target := target s; winners := winners s; winnerCount := winnerCount s; payout := payout s; claimed := claimed s; voided := voided s; g_paid := g_paid s; g_seeders := g_seeders s; g_seeded := g_seeded s; g_forcedPre := g_forcedPre s; g_forcedPost := g_forcedPost s; g_snap := g_snap s; g_log := g_log s |}.
Definition set_laterSold (s : State) (v : nat) : State :=
  {| now := now s; balance := balance s; minted := minted s; owner := owner s; boughtAt := boughtAt s; laterSold := v; seedOf := seedOf s; crossingTime := crossingTime s; finalizeAt := finalizeAt s; finalized := finalized s; target := target s; winners := winners s; winnerCount := winnerCount s; payout := payout s; claimed := claimed s; voided := voided s; g_paid := g_paid s; g_seeders := g_seeders s; g_seeded := g_seeded s; g_forcedPre := g_forcedPre s; g_forcedPost := g_forcedPost s; g_snap := g_snap s; g_log := g_log s |}.
Definition set_seedOf (s : State) (v : addr -> nat) : State :=
  {| now := now s; balance := balance s; minted := minted s; owner := owner s; boughtAt := boughtAt s; laterSold := laterSold s; seedOf := v; crossingTime := crossingTime s; finalizeAt := finalizeAt s; finalized := finalized s; target := target s; winners := winners s; winnerCount := winnerCount s; payout := payout s; claimed := claimed s; voided := voided s; g_paid := g_paid s; g_seeders := g_seeders s; g_seeded := g_seeded s; g_forcedPre := g_forcedPre s; g_forcedPost := g_forcedPost s; g_snap := g_snap s; g_log := g_log s |}.
Definition set_crossingTime (s : State) (v : nat) : State :=
  {| now := now s; balance := balance s; minted := minted s; owner := owner s; boughtAt := boughtAt s; laterSold := laterSold s; seedOf := seedOf s; crossingTime := v; finalizeAt := finalizeAt s; finalized := finalized s; target := target s; winners := winners s; winnerCount := winnerCount s; payout := payout s; claimed := claimed s; voided := voided s; g_paid := g_paid s; g_seeders := g_seeders s; g_seeded := g_seeded s; g_forcedPre := g_forcedPre s; g_forcedPost := g_forcedPost s; g_snap := g_snap s; g_log := g_log s |}.
Definition set_finalizeAt (s : State) (v : nat) : State :=
  {| now := now s; balance := balance s; minted := minted s; owner := owner s; boughtAt := boughtAt s; laterSold := laterSold s; seedOf := seedOf s; crossingTime := crossingTime s; finalizeAt := v; finalized := finalized s; target := target s; winners := winners s; winnerCount := winnerCount s; payout := payout s; claimed := claimed s; voided := voided s; g_paid := g_paid s; g_seeders := g_seeders s; g_seeded := g_seeded s; g_forcedPre := g_forcedPre s; g_forcedPost := g_forcedPost s; g_snap := g_snap s; g_log := g_log s |}.
Definition set_finalized (s : State) (v : bool) : State :=
  {| now := now s; balance := balance s; minted := minted s; owner := owner s; boughtAt := boughtAt s; laterSold := laterSold s; seedOf := seedOf s; crossingTime := crossingTime s; finalizeAt := finalizeAt s; finalized := v; target := target s; winners := winners s; winnerCount := winnerCount s; payout := payout s; claimed := claimed s; voided := voided s; g_paid := g_paid s; g_seeders := g_seeders s; g_seeded := g_seeded s; g_forcedPre := g_forcedPre s; g_forcedPost := g_forcedPost s; g_snap := g_snap s; g_log := g_log s |}.
Definition set_target (s : State) (v : nat) : State :=
  {| now := now s; balance := balance s; minted := minted s; owner := owner s; boughtAt := boughtAt s; laterSold := laterSold s; seedOf := seedOf s; crossingTime := crossingTime s; finalizeAt := finalizeAt s; finalized := finalized s; target := v; winners := winners s; winnerCount := winnerCount s; payout := payout s; claimed := claimed s; voided := voided s; g_paid := g_paid s; g_seeders := g_seeders s; g_seeded := g_seeded s; g_forcedPre := g_forcedPre s; g_forcedPost := g_forcedPost s; g_snap := g_snap s; g_log := g_log s |}.
Definition set_winners (s : State) (v : list nat) : State :=
  {| now := now s; balance := balance s; minted := minted s; owner := owner s; boughtAt := boughtAt s; laterSold := laterSold s; seedOf := seedOf s; crossingTime := crossingTime s; finalizeAt := finalizeAt s; finalized := finalized s; target := target s; winners := v; winnerCount := winnerCount s; payout := payout s; claimed := claimed s; voided := voided s; g_paid := g_paid s; g_seeders := g_seeders s; g_seeded := g_seeded s; g_forcedPre := g_forcedPre s; g_forcedPost := g_forcedPost s; g_snap := g_snap s; g_log := g_log s |}.
Definition set_winnerCount (s : State) (v : nat) : State :=
  {| now := now s; balance := balance s; minted := minted s; owner := owner s; boughtAt := boughtAt s; laterSold := laterSold s; seedOf := seedOf s; crossingTime := crossingTime s; finalizeAt := finalizeAt s; finalized := finalized s; target := target s; winners := winners s; winnerCount := v; payout := payout s; claimed := claimed s; voided := voided s; g_paid := g_paid s; g_seeders := g_seeders s; g_seeded := g_seeded s; g_forcedPre := g_forcedPre s; g_forcedPost := g_forcedPost s; g_snap := g_snap s; g_log := g_log s |}.
Definition set_payout (s : State) (v : nat) : State :=
  {| now := now s; balance := balance s; minted := minted s; owner := owner s; boughtAt := boughtAt s; laterSold := laterSold s; seedOf := seedOf s; crossingTime := crossingTime s; finalizeAt := finalizeAt s; finalized := finalized s; target := target s; winners := winners s; winnerCount := winnerCount s; payout := v; claimed := claimed s; voided := voided s; g_paid := g_paid s; g_seeders := g_seeders s; g_seeded := g_seeded s; g_forcedPre := g_forcedPre s; g_forcedPost := g_forcedPost s; g_snap := g_snap s; g_log := g_log s |}.
Definition set_claimed (s : State) (v : nat -> bool) : State :=
  {| now := now s; balance := balance s; minted := minted s; owner := owner s; boughtAt := boughtAt s; laterSold := laterSold s; seedOf := seedOf s; crossingTime := crossingTime s; finalizeAt := finalizeAt s; finalized := finalized s; target := target s; winners := winners s; winnerCount := winnerCount s; payout := payout s; claimed := v; voided := voided s; g_paid := g_paid s; g_seeders := g_seeders s; g_seeded := g_seeded s; g_forcedPre := g_forcedPre s; g_forcedPost := g_forcedPost s; g_snap := g_snap s; g_log := g_log s |}.
Definition set_voided (s : State) (v : list nat) : State :=
  {| now := now s; balance := balance s; minted := minted s; owner := owner s; boughtAt := boughtAt s; laterSold := laterSold s; seedOf := seedOf s; crossingTime := crossingTime s; finalizeAt := finalizeAt s; finalized := finalized s; target := target s; winners := winners s; winnerCount := winnerCount s; payout := payout s; claimed := claimed s; voided := v; g_paid := g_paid s; g_seeders := g_seeders s; g_seeded := g_seeded s; g_forcedPre := g_forcedPre s; g_forcedPost := g_forcedPost s; g_snap := g_snap s; g_log := g_log s |}.
Definition set_g_paid (s : State) (v : nat -> nat) : State :=
  {| now := now s; balance := balance s; minted := minted s; owner := owner s; boughtAt := boughtAt s; laterSold := laterSold s; seedOf := seedOf s; crossingTime := crossingTime s; finalizeAt := finalizeAt s; finalized := finalized s; target := target s; winners := winners s; winnerCount := winnerCount s; payout := payout s; claimed := claimed s; voided := voided s; g_paid := v; g_seeders := g_seeders s; g_seeded := g_seeded s; g_forcedPre := g_forcedPre s; g_forcedPost := g_forcedPost s; g_snap := g_snap s; g_log := g_log s |}.
Definition set_g_seeders (s : State) (v : list addr) : State :=
  {| now := now s; balance := balance s; minted := minted s; owner := owner s; boughtAt := boughtAt s; laterSold := laterSold s; seedOf := seedOf s; crossingTime := crossingTime s; finalizeAt := finalizeAt s; finalized := finalized s; target := target s; winners := winners s; winnerCount := winnerCount s; payout := payout s; claimed := claimed s; voided := voided s; g_paid := g_paid s; g_seeders := v; g_seeded := g_seeded s; g_forcedPre := g_forcedPre s; g_forcedPost := g_forcedPost s; g_snap := g_snap s; g_log := g_log s |}.
Definition set_g_seeded (s : State) (v : addr -> nat) : State :=
  {| now := now s; balance := balance s; minted := minted s; owner := owner s; boughtAt := boughtAt s; laterSold := laterSold s; seedOf := seedOf s; crossingTime := crossingTime s; finalizeAt := finalizeAt s; finalized := finalized s; target := target s; winners := winners s; winnerCount := winnerCount s; payout := payout s; claimed := claimed s; voided := voided s; g_paid := g_paid s; g_seeders := g_seeders s; g_seeded := v; g_forcedPre := g_forcedPre s; g_forcedPost := g_forcedPost s; g_snap := g_snap s; g_log := g_log s |}.
Definition set_g_forcedPre (s : State) (v : nat) : State :=
  {| now := now s; balance := balance s; minted := minted s; owner := owner s; boughtAt := boughtAt s; laterSold := laterSold s; seedOf := seedOf s; crossingTime := crossingTime s; finalizeAt := finalizeAt s; finalized := finalized s; target := target s; winners := winners s; winnerCount := winnerCount s; payout := payout s; claimed := claimed s; voided := voided s; g_paid := g_paid s; g_seeders := g_seeders s; g_seeded := g_seeded s; g_forcedPre := v; g_forcedPost := g_forcedPost s; g_snap := g_snap s; g_log := g_log s |}.
Definition set_g_forcedPost (s : State) (v : nat) : State :=
  {| now := now s; balance := balance s; minted := minted s; owner := owner s; boughtAt := boughtAt s; laterSold := laterSold s; seedOf := seedOf s; crossingTime := crossingTime s; finalizeAt := finalizeAt s; finalized := finalized s; target := target s; winners := winners s; winnerCount := winnerCount s; payout := payout s; claimed := claimed s; voided := voided s; g_paid := g_paid s; g_seeders := g_seeders s; g_seeded := g_seeded s; g_forcedPre := g_forcedPre s; g_forcedPost := v; g_snap := g_snap s; g_log := g_log s |}.
Definition set_g_snap (s : State) (v : nat) : State :=
  {| now := now s; balance := balance s; minted := minted s; owner := owner s; boughtAt := boughtAt s; laterSold := laterSold s; seedOf := seedOf s; crossingTime := crossingTime s; finalizeAt := finalizeAt s; finalized := finalized s; target := target s; winners := winners s; winnerCount := winnerCount s; payout := payout s; claimed := claimed s; voided := voided s; g_paid := g_paid s; g_seeders := g_seeders s; g_seeded := g_seeded s; g_forcedPre := g_forcedPre s; g_forcedPost := g_forcedPost s; g_snap := v; g_log := g_log s |}.
Definition set_g_log (s : State) (v : list payment) : State :=
  {| now := now s; balance := balance s; minted := minted s; owner := owner s; boughtAt := boughtAt s; laterSold := laterSold s; seedOf := seedOf s; crossingTime := crossingTime s; finalizeAt := finalizeAt s; finalized := finalized s; target := target s; winners := winners s; winnerCount := winnerCount s; payout := payout s; claimed := claimed s; voided := voided s; g_paid := g_paid s; g_seeders := g_seeders s; g_seeded := g_seeded s; g_forcedPre := g_forcedPre s; g_forcedPost := g_forcedPost s; g_snap := g_snap s; g_log := v |}.

(** ** Views over the ghost log *)

Definition claimsOfP (p : payment) : list (nat * nat) :=
  match p with PayClaim id _ amt => [(id, amt)] | PayRefund _ _ _ => [] end.
(** Every claim made so far, as (token id, amount). *)
Definition claims (l : list payment) : list (nat * nat) := flat_map claimsOfP l.

Definition refundsOfP (a : addr) (p : payment) : list nat :=
  match p with PayRefund s _ amt => if Nat.eqb s a then [amt] else [] | PayClaim _ _ _ => [] end.
(** Every seed refund paid out for seeder [a]. *)
Definition refundsOf (a : addr) (l : list payment) : list nat := flat_map (refundsOfP a) l.

Definition refundsAllP (p : payment) : list nat :=
  match p with PayRefund _ _ amt => [amt] | PayClaim _ _ _ => [] end.
(** Every seed refund paid out. *)
Definition refundsAll (l : list payment) : list nat := flat_map refundsAllP l.

Definition noClaimYet (s : State) : bool :=
  match claims (g_log s) with [] => true | _ => false end.

(** The winner-search oracle's contract (task statement): the set is made of
    distinct existing tickets bought before [t] ("in time"), and it is
    nonempty if any in-time ticket exists. [winnerCount] is its size. *)
Definition winners_spec (mintedL : list nat) (bought : nat -> nat) (t : nat) (W : list nat) : Prop :=
  NoDup W /\
  (forall id, In id W -> In id mintedL /\ bought id < t) /\
  ((exists id, In id mintedL /\ bought id < t) -> W <> []).

Section Pool.

Variable c : Config.

(** [slotTime] (lines 220-222) *)
Definition slotTime (slot : nat) : nat := genesisTime c + slot * slotSeconds c.

(** [salesOpen] (lines 214-217) *)
Definition salesOpen (s : State) : Prop :=
  crossingTime s = 0 /\ finalized s = false /\
  startTime c <= now s /\ now s + minHorizon c <= deadline c.

(** The guess checks of [_buySlot] (lines 280-281), for a [uint64] slot. *)
Definition slotOkb (s : State) (slot : nat) : bool :=
  (slot <? LATER_BASE c) && (now s + minHorizon c <=? slotTime slot) && (slotTime slot <? deadline c).

(** Minting a ticket for [p] wei: [_buySlot] (lines 278-290) or [buyLater]
    (lines 263-265). The buyer sent [msg.value >= p] and the excess was
    refunded in the same call ([_refund], line 293), so the pool keeps [p]. *)
Definition mint (s : State) (to : addr) (id : nat) (p : nat) : State :=
  let s := set_balance s (balance s + p) in
  let s := set_minted s (minted s ++ [id]) in
  let s := set_owner s (upd (owner s) id to) in
  let s := set_boughtAt s (upd (boughtAt s) id (now s)) in
  set_g_paid s (upd (g_paid s) id p).

(** The loop of [buyMany] (lines 248-252): a slot that already exists is
    skipped ([continue], line 249, which also covers repeats in the list);
    any other bad slot reverts the whole call. Returns the state and [bought]. *)
Fixpoint buyLoop (s : State) (to : addr) (p : nat) (slots : list nat) : option (State * nat) :=
  match slots with
  | [] => Some (s, 0)
  | x :: xs =>
      if existsb (Nat.eqb x) (minted s) then buyLoop s to p xs
      else if slotOkb s x then
        match buyLoop (mint s to x p) to p xs with
        | Some (s', n) => Some (s', S n)
        | None => None
        end
      else None
  end.

(** [seed()] (lines 272-276) *)
Definition seed_post (s : State) (a : addr) (v : nat) : State :=
  let s' := set_balance s (balance s + v) in
  let s' := set_seedOf s' (upd (seedOf s) a (seedOf s a + v)) in
  let s' := set_g_seeded s' (upd (g_seeded s) a (g_seeded s a + v)) in
  set_g_seeders s' (if existsb (Nat.eqb a) (g_seeders s) then g_seeders s else g_seeders s ++ [a]).

(** Forced ETH (SELFDESTRUCT, coinbase, withdrawals): only the balance moves.
    The ghost split records whether it came before or after the first claim. *)
Definition force_post (s : State) (v : nat) : State :=
  let s' := set_balance s (balance s + v) in
  if noClaimYet s then set_g_forcedPre s' (g_forcedPre s + v)
  else set_g_forcedPost s' (g_forcedPost s + v).

(** The checks of [_recordCrossing] (lines 332-345), given a qualifying block
    with timestamp [ts]. The gas-limit check (line 333) and the header
    verification (HeaderLib) are abstracted: any qualifying block is allowed. *)
Definition recordCrossing_ok (s : State) (ts : nat) : Prop :=
  startTime c <= ts /\                                              (* BeforeStart, 334 *)
  ts < deadline c /\                                                (* AfterDeadline, 336 *)
  (crossingTime s = 0 -> now s < deadline c + NO_PROOF_DELAY c) /\  (* ProofWindowClosed, 341 *)
  (crossingTime s <> 0 -> ts < crossingTime s).                     (* NotEarlier, 343-344 *)

(** The effects of [_recordCrossing] (lines 342, 346). *)
Definition recordCrossing (s : State) (ts : nat) : State :=
  let s' := set_crossingTime s ts in
  if crossingTime s =? 0 then set_finalizeAt s' (now s + FINALIZATION_DELAY c) else s'.

(** [target] chosen by [finalize()] (lines 394-400). *)
Definition targetOf (s : State) : nat :=
  if crossingTime s =? 0 then deadline c else crossingTime s.

(** [finalize()] effects (lines 396-402), with the winner set [W]. *)
Definition finalize_post (s : State) (W : list nat) : State :=
  let s' := set_finalized s true in
  let s' := set_target s' (targetOf s) in
  let s' := set_winners s' W in
  set_winnerCount s' (length W).

(** [claim] amount (lines 543-544). *)
Definition claimAmount (s : State) : nat :=
  if payout s =? 0 then balance s / winnerCount s else payout s.

(** [claim] effects (lines 542-545). [g_snap] records the balance the first
    claim reads. *)
Definition claim_post (s : State) (caller : addr) (id : nat) : State :=
  let amt := claimAmount s in
  let s' := set_claimed s (upd (claimed s) id true) in
  let s' := set_payout s' amt in
  let s' := set_balance s' (balance s - amt) in
  let s' := set_g_snap s' (if noClaimYet s then balance s else g_snap s) in
  set_g_log s' (g_log s ++ [PayClaim id caller amt]).

(** [refundSeed] effects (lines 558-559). *)
Definition refund_post (s : State) (caller to : addr) : State :=
  let amt := seedOf s caller in
  let s' := set_seedOf s (upd (seedOf s) caller 0) in
  let s' := set_balance s' (balance s - amt) in
  set_g_log s' (g_log s ++ [PayRefund caller to amt]).

(** [isWinner] (lines 528-532). [_exists] is implied by [In id winners]
    (proved in Invariant.v). *)
Definition isWinner (s : State) (id : nat) : Prop :=
  finalized s = true /\ In id (winners s).

(** [isLate] (lines 353-355). *)
Definition isLate (s : State) (id : nat) : Prop :=
  crossingTime s <> 0 /\ In id (minted s) /\ crossingTime s <= boughtAt s id.

(** [transferable] (lines 579-582). *)
Definition transferable (s : State) (id : nat) : Prop :=
  if finalized s then In id (winners s) /\ claimed s id = false
  else In id (minted s) /\ crossingTime s = 0 /\ now s < deadline c.

(** ** Transactions *)
Inductive action :=
| ATick (t : nat)                                (** a new block at time [t] *)
| ABuy (caller : addr) (value : nat) (slot : nat)
| ABuyMany (caller : addr) (value : nat) (slots : list nat)
| ABuyLater (caller : addr) (value : nat)
| ASeed (caller : addr) (value : nat)
| AForce (value : nat)
| AProveCrossing (ts : nat)                      (** a verified header with this timestamp *)
| AProveCrossingNow
| AVoidLate (ids : list nat)
| AFinalize (W : list nat)                       (** the winner search's answer *)
| AClaim (caller : addr) (id : nat)
| ARefundSeed (caller : addr) (to : addr)
| ATransfer (caller : addr) (from to : addr) (id : nat) (approved : bool).

(** [step s a s']: transaction [a] succeeds in state [s] and leaves [s'].
    The premises are the [require]/[revert] checks of the Solidity function. *)
Inductive step : State -> action -> State -> Prop :=
(** Time passes (block timestamps never decrease). *)
| StTick s t :
    now s <= t ->
    step s (ATick t) (set_now s t)
(** [buy(slot)] (lines 231-237) *)
| StBuy s caller value slot :
    salesOpen s ->                                  (* SalesClosed, 232 *)
    price c (now s) <= value ->                     (* Underpaid, 234 *)
    slot < LATER_BASE c ->                          (* slot is a uint64 *)
    now s + minHorizon c <= slotTime slot ->        (* GuessTooSoon, 280 *)
    slotTime slot < deadline c ->                   (* GuessAfterDeadline, 281 *)
    ~ In slot (minted s) ->                         (* SlotTaken, 283 *)
    step s (ABuy caller value slot) (mint s caller slot (price c (now s)))
(** [buyMany(slots)] (lines 243-255) *)
| StBuyMany s caller value slots s' n :
    salesOpen s ->                                  (* 244 *)
    slots <> [] ->                                  (* EmptyBatch, 245 *)
    Forall (fun x => x < LATER_BASE c) slots ->     (* uint64[] *)
    price c (now s) * length slots <= value ->      (* Underpaid, 247 *)
    buyLoop s caller (price c (now s)) slots = Some (s', n) ->
    0 < n ->                                        (* SlotTaken, 253 *)
    step s (ABuyMany caller value slots) s'
(** [buyLater()] (lines 259-268) *)
| StBuyLater s caller value :
    salesOpen s ->
    price c (now s) <= value ->
    step s (ABuyLater caller value)
      (mint (set_laterSold s (S (laterSold s))) caller (LATER_BASE c + S (laterSold s)) (price c (now s)))
(** [seed()] (lines 272-276) *)
| StSeed s caller value :
    finalized s = false ->                          (* AlreadyFinalized, 273 *)
    step s (ASeed caller value) (seed_post s caller value)
(** ETH forced in, at any time *)
| StForce s value :
    step s (AForce value) (force_post s value)
(** [proveCrossing(header)] (lines 319-323) *)
| StProve s ts :
    finalized s = false ->                          (* 320 *)
    recordCrossing_ok s ts ->
    step s (AProveCrossing ts) (recordCrossing s ts)
(** [proveCrossingNow()] (lines 327-330): the current block's timestamp *)
| StProveNow s :
    finalized s = false ->                          (* 328 *)
    recordCrossing_ok s (now s) ->
    step s AProveCrossingNow (recordCrossing s (now s))
(** [voidLate(ids)] (lines 364-376). Only the bitmap changes; ids at or above
    [LATER_BASE] are skipped. Re-voiding is a no-op (line 372). *)
| StVoid s ids :
    crossingTime s <> 0 ->                          (* NoCrossing, 365 *)
    finalized s = false ->                          (* AlreadyFinalized, 366 *)
    (forall id, In id ids -> id < LATER_BASE c ->
       In id (minted s) /\ crossingTime s <= boughtAt s id) ->   (* NoSuchTicket / NotLate, 370-371 *)
    step s (AVoidLate ids) (set_voided s (voided s ++ filter (fun id => id <? LATER_BASE c) ids))
(** [finalize()] (lines 392-404) with the oracle's winner set [W] *)
| StFinalize s W :
    finalized s = false ->                                              (* 393 *)
    (crossingTime s <> 0 -> finalizeAt s <= now s) ->                   (* 395 *)
    (crossingTime s = 0 -> deadline c + NO_PROOF_DELAY c <= now s) ->   (* 398 *)
    winners_spec (minted s) (boughtAt s) (targetOf s) W ->
    step s (AFinalize W) (finalize_post s W)
(** [claim(id)] (lines 537-547) *)
| StClaim s caller id :
    finalized s = true ->                           (* NotFinalized, 538 *)
    In id (winners s) ->                            (* NotWinner, 539 *)
    owner s id = caller ->                          (* NotOwner, 540 *)
    claimed s id = false ->                         (* AlreadyClaimed, 541 *)
    (payout s = 0 -> winnerCount s <> 0) ->         (* division by zero panics, 544 *)
    claimAmount s <= balance s ->                   (* safeTransferETH reverts otherwise, 545 *)
    step s (AClaim caller id) (claim_post s caller id)
(** [refundSeed(to)] (lines 553-561) *)
| StRefund s caller to :
    to <> 0 ->                                      (* NoRecipient, 554 *)
    finalized s = true ->                           (* NotFinalized, 555 *)
    winnerCount s = 0 ->                            (* NothingToRefund, 557 *)
    0 < seedOf s caller ->                          (* NothingToRefund, 557 *)
    seedOf s caller <= balance s ->                 (* safeTransferETH reverts otherwise, 559 *)
    step s (ARefundSeed caller to) (refund_post s caller to)
(** [transferFrom] / [safeTransferFrom] (lines 573-604, Solady [_transfer]).
    [approved] abstracts ERC-721 approvals: any operator may be approved. *)
| StTransfer s caller from to id approved :
    In id (minted s) ->                             (* TokenDoesNotExist *)
    owner s id = from ->                            (* TransferFromIncorrectOwner *)
    to <> 0 ->                                      (* TransferToZeroAddress *)
    (caller = from \/ approved = true) ->           (* NotOwnerNorApproved *)
    transferable s id ->                            (* NotTransferable, 592 *)
    (finalized s = true -> caller = from) ->        (* NotTransferable, 593 *)
    step s (ATransfer caller from to id approved) (set_owner s (upd (owner s) id to)).

(** Reflexive-transitive closure: any finite sequence of steps. *)
Inductive star : State -> State -> Prop :=
| star_refl s : star s s
| star_step s a s1 s2 : step s a s1 -> star s1 s2 -> star s s2.

(** Deployment at time [t0]. [b0] is ETH already sitting at the address
    (sent there before deployment), which behaves like forced ETH. *)
Definition init (t0 b0 : nat) : State := {|
  now := t0; balance := b0; minted := []; owner := fun _ => 0; boughtAt := fun _ => 0;
  laterSold := 0; seedOf := fun _ => 0; crossingTime := 0; finalizeAt := 0;
  finalized := false; target := 0; winners := []; winnerCount := 0; payout := 0;
  claimed := fun _ => false; voided := [];
  g_paid := fun _ => 0; g_seeders := []; g_seeded := fun _ => 0;
  g_forcedPre := b0; g_forcedPost := 0; g_snap := 0; g_log := [] |}.

Definition reachable (s : State) : Prop := exists t0 b0, star (init t0 b0) s.

End Pool.
