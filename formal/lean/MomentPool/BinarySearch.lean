/-
  BinarySearch.lean — `_laterBoughtBefore(t)` (MomentPool.sol:455-462).

      uint256 hi = laterSold;
      while (lo < hi) {
          uint256 mid = (lo + hi + 1) >> 1;
          if (_getExtraData(LATER_BASE + mid) < t) lo = mid;
          else hi = mid - 1;
      }
      return lo;

  `at i` is the purchase time of "not before" ticket `i` (`_getExtraData(LATER_BASE + i)`),
  for `i ∈ [1, n]`, `n = laterSold`. Ids are issued in purchase order, so `at` is non-decreasing.

  Theorem 3: for every non-decreasing `at` and every `n` (including `n = 0` and "all late"),
  the search returns exactly the length of the prefix of tickets bought before `t`, which is
  the number of `i ∈ [1, n]` with `at i < t`.
-/
import MomentPool.Search
import MomentPool.Count

namespace MomentPool

/-- The loop, with fuel. -/
def bsearch (at_ : Nat → Nat) (t : Nat) : Nat → Nat → Nat → Fueled Nat
  | 0, _, _ => .outOfFuel
  | fuel + 1, lo, hi =>
    if lo < hi then
      let mid := (lo + hi + 1) >>> 1
      if at_ mid < t then bsearch at_ t fuel mid hi else bsearch at_ t fuel lo (mid - 1)
    else .ok lo

/-- `_laterBoughtBefore(t)`; every iteration shrinks `hi - lo`, so fuel `n + 1` suffices. -/
def laterBoughtBefore (at_ : Nat → Nat) (n t : Nat) : Fueled Nat :=
  bsearch at_ t (n + 1) 0 n

/-- `at` is non-decreasing on the ids `1..n`. -/
def Mono (at_ : Nat → Nat) (n : Nat) : Prop :=
  ∀ i j, 1 ≤ i → i ≤ j → j ≤ n → at_ i ≤ at_ j

/-- `k` is the length of the prefix of `1..n` bought before `t`. -/
def PrefixLen (at_ : Nat → Nat) (n t k : Nat) : Prop :=
  k ≤ n ∧ ∀ i, 1 ≤ i → i ≤ n → (at_ i < t ↔ i ≤ k)

theorem PrefixLen.unique {at_ : Nat → Nat} {n t k k' : Nat}
    (h : PrefixLen at_ n t k) (h' : PrefixLen at_ n t k') : k = k' := by
  apply Nat.le_antisymm
  · apply Nat.le_of_not_lt
    intro hlt
    have := (h.2 k (by omega) h.1).mpr (Nat.le_refl _)
    have := (h'.2 k (by omega) h.1).mp this
    omega
  · apply Nat.le_of_not_lt
    intro hlt
    have := (h'.2 k' (by omega) h'.1).mpr (Nat.le_refl _)
    have := (h.2 k' (by omega) h'.1).mp this
    omega

theorem bsearch_spec {at_ : Nat → Nat} {n t : Nat} (hmono : Mono at_ n) :
    ∀ fuel lo hi, lo ≤ hi → hi ≤ n →
      (∀ i, 1 ≤ i → i ≤ lo → at_ i < t) → (∀ i, hi < i → i ≤ n → t ≤ at_ i) →
      hi - lo + 1 ≤ fuel →
      ∃ k, bsearch at_ t fuel lo hi = .ok k ∧ PrefixLen at_ n t k := by
  intro fuel
  induction fuel with
  | zero => intro lo hi _ _ _ _ hf; omega
  | succ fuel ih =>
    intro lo hi hlh hhn hlo hhi hf
    unfold bsearch
    by_cases hlt : lo < hi
    · simp only [hlt, ↓reduceIte, shr1]
      by_cases hmid : at_ ((lo + hi + 1) / 2) < t
      · simp only [hmid, ↓reduceIte]
        apply ih _ _ (by omega) hhn _ hhi (by omega)
        intro i hi1 hi2
        exact Nat.lt_of_le_of_lt (hmono i _ hi1 hi2 (by omega)) hmid
      · simp only [hmid, ↓reduceIte]
        apply ih _ _ (by omega) (by omega) hlo _ (by omega)
        intro i hi1 hi2
        exact Nat.le_trans (Nat.le_of_not_lt hmid) (hmono _ i (by omega) (by omega) hi2)
    · simp only [hlt, ↓reduceIte]
      refine ⟨lo, rfl, by omega, ?_⟩
      intro i hi1 hi2
      constructor
      · intro hat
        apply Nat.le_of_not_lt
        intro hgt
        have := hhi i (by omega) hi2
        omega
      · intro hle
        exact hlo i hi1 hle

/-- **Theorem 3.** For any non-decreasing purchase-time sequence, `_laterBoughtBefore(t)`
    terminates within its fuel and returns exactly the length of the prefix bought before `t`. -/
theorem laterBoughtBefore_spec {at_ : Nat → Nat} {n : Nat} (hmono : Mono at_ n) (t : Nat) :
    ∃ k, laterBoughtBefore at_ n t = .ok k ∧ PrefixLen at_ n t k :=
  bsearch_spec hmono _ 0 n (Nat.zero_le _) (Nat.le_refl _) (fun i h1 h2 => by omega)
    (fun i h1 h2 => by omega) (by omega)

/-- The prefix length is the number of tickets `i ∈ [1, n]` bought before `t`. -/
theorem PrefixLen.eq_count {at_ : Nat → Nat} {n t k : Nat} (h : PrefixLen at_ n t k) :
    k = countBelow (fun i => decide (at_ (i + 1) < t)) n := by
  rw [countBelow_congr (q := fun i => decide (i < k)), countBelow_lt h.1]
  intro i hi
  simp only [decide_eq_decide]
  rw [h.2 (i + 1) (by omega) (by omega)]
  omega

/-- Corollary: the result is the count of tickets bought before `t`. -/
theorem laterBoughtBefore_count {at_ : Nat → Nat} {n : Nat} (hmono : Mono at_ n) (t : Nat) :
    laterBoughtBefore at_ n t = .ok (countBelow (fun i => decide (at_ (i + 1) < t)) n) := by
  obtain ⟨k, hk, hp⟩ := laterBoughtBefore_spec hmono t
  rw [hk, ← hp.eq_count]

/-- Edge case: no tickets sold. -/
theorem laterBoughtBefore_empty (at_ : Nat → Nat) (t : Nat) : laterBoughtBefore at_ 0 t = .ok 0 := rfl

/-- Edge case: every ticket was bought at or after `t`. -/
theorem laterBoughtBefore_all_late {at_ : Nat → Nat} {n t : Nat} (hmono : Mono at_ n)
    (hlate : ∀ i, 1 ≤ i → i ≤ n → t ≤ at_ i) : laterBoughtBefore at_ n t = .ok 0 := by
  obtain ⟨k, hk, hp⟩ := laterBoughtBefore_spec hmono t
  rw [hk]
  have : k = 0 := by
    apply Nat.eq_zero_of_not_pos
    intro hpos
    have := (hp.2 1 (Nat.le_refl _) (by have := hp.1; omega)).mpr (by omega)
    have := hlate 1 (Nat.le_refl _) (by have := hp.1; omega)
    omega
  rw [this]

/-- Edge case: every ticket was bought before `t`. -/
theorem laterBoughtBefore_all_in_time {at_ : Nat → Nat} {n t : Nat} (hmono : Mono at_ n)
    (hin : ∀ i, 1 ≤ i → i ≤ n → at_ i < t) : laterBoughtBefore at_ n t = .ok n := by
  obtain ⟨k, hk, hp⟩ := laterBoughtBefore_spec hmono t
  rw [hk]
  have : k = n := by
    apply Nat.le_antisymm hp.1
    apply Nat.le_of_not_lt
    intro hlt
    have := (hp.2 n (by omega) (Nat.le_refl _)).mp (hin n (by omega) (Nat.le_refl _))
    omega
  rw [this]

/-! ### Logarithmic iteration bound

  The model gives the loop `n + 1` fuel, which is plenty. The real loop halves `hi - lo` every
  iteration, so `log2 n + 1` iterations (plus the final check) suffice. -/

theorem bsearch_log {at_ : Nat → Nat} {n t : Nat} (hmono : Mono at_ n) :
    ∀ fuel lo hi, lo ≤ hi → hi ≤ n →
      (∀ i, 1 ≤ i → i ≤ lo → at_ i < t) → (∀ i, hi < i → i ≤ n → t ≤ at_ i) →
      hi - lo < 2 ^ fuel →
      ∃ k, bsearch at_ t (fuel + 1) lo hi = .ok k ∧ PrefixLen at_ n t k := by
  intro fuel
  induction fuel with
  | zero =>
    intro lo hi hlh hhn hlo hhi hf
    exact bsearch_spec hmono 1 lo hi hlh hhn hlo hhi (by simp at hf; omega)
  | succ fuel ih =>
    intro lo hi hlh hhn hlo hhi hf
    rw [Nat.pow_succ] at hf
    unfold bsearch
    by_cases hlt : lo < hi
    · simp only [hlt, ↓reduceIte, shr1]
      by_cases hmid : at_ ((lo + hi + 1) / 2) < t
      · simp only [hmid, ↓reduceIte]
        apply ih _ _ (by omega) hhn _ hhi (by omega)
        intro i hi1 hi2
        exact Nat.lt_of_le_of_lt (hmono i _ hi1 hi2 (by omega)) hmid
      · simp only [hmid, ↓reduceIte]
        apply ih _ _ (by omega) (by omega) hlo _ (by omega)
        intro i hi1 hi2
        exact Nat.le_trans (Nat.le_of_not_lt hmid) (hmono _ i (by omega) (by omega) hi2)
    · simp only [hlt, ↓reduceIte]
      exact (bsearch_spec hmono 1 lo hi hlh hhn hlo hhi (by omega)).imp fun k ⟨hk, hp⟩ => by
        unfold bsearch at hk
        simp only [hlt, ↓reduceIte] at hk
        exact ⟨hk, hp⟩

/-- The binary search finishes within `log2 n + 1` iterations (fuel `log2 n + 2`, one more for
    the final loop-condition check), with the same answer. -/
theorem laterBoughtBefore_log_fuel {at_ : Nat → Nat} {n : Nat} (hmono : Mono at_ n) (t : Nat) :
    bsearch at_ t (n.log2 + 2) 0 n = laterBoughtBefore at_ n t := by
  obtain ⟨k, hk, hp⟩ := bsearch_log hmono (n.log2 + 1) 0 n (Nat.zero_le _) (Nat.le_refl _)
    (fun i h1 h2 => by omega) (fun i h1 h2 => by omega) (by have := @Nat.lt_log2_self n; omega)
  obtain ⟨k', hk', hp'⟩ := laterBoughtBefore_spec hmono t
  rw [hk, hk', hp.unique hp']

end MomentPool
