/-
  Count.lean — finite counting: `countBelow p n` is the number of `x < n` with `p x`,
  i.e. `List.countP p (List.range n)`.
-/

namespace MomentPool

/-- The number of `x < n` satisfying `p`. -/
def countBelow (p : Nat → Bool) (n : Nat) : Nat := (List.range n).countP p

theorem countBelow_zero (p : Nat → Bool) : countBelow p 0 = 0 := rfl

theorem countBelow_succ (p : Nat → Bool) (n : Nat) :
    countBelow p (n + 1) = countBelow p n + if p n then 1 else 0 := by
  unfold countBelow
  rw [List.range_succ, List.countP_append]
  cases h : p n <;> simp [h]

theorem countBelow_congr {p q : Nat → Bool} {n : Nat} (h : ∀ x, x < n → p x = q x) :
    countBelow p n = countBelow q n := by
  induction n with
  | zero => rfl
  | succ n ih =>
    rw [countBelow_succ, countBelow_succ, ih (fun x hx => h x (by omega)), h n (by omega)]

theorem countBelow_false (n : Nat) : countBelow (fun _ => false) n = 0 := by
  induction n with
  | zero => rfl
  | succ n ih => rw [countBelow_succ, ih]; rfl

/-- `x < k` holds for exactly `min k n` of the `x < n`. -/
theorem countBelow_lt_min (k n : Nat) : countBelow (fun x => decide (x < k)) n = min k n := by
  induction n with
  | zero => simp [countBelow_zero]
  | succ n ih =>
    rw [countBelow_succ, ih]
    by_cases h : n < k
    · simp only [h, decide_true, ↓reduceIte]; omega
    · simp only [h, decide_false, Bool.false_eq_true, ↓reduceIte]; omega

/-- `x < k` holds for exactly `k` of the `x < n`, when `k ≤ n`. -/
theorem countBelow_lt {k n : Nat} (hk : k ≤ n) : countBelow (fun x => decide (x < k)) n = k := by
  rw [countBelow_lt_min]; omega

/-- At most two marked positions `a` (if `A`) and `b` (if `B`), distinct when both count. -/
theorem countBelow_two {A B : Bool} {a b n : Nat} (ha : A = true → a < n) (hb : B = true → b < n)
    (hab : A = true → B = true → a ≠ b) :
    countBelow (fun x => (A && decide (x = a)) || (B && decide (x = b))) n =
      (if A then 1 else 0) + (if B then 1 else 0) := by
  -- the general statement for all `m`, counting only positions below `m`
  have key : ∀ m, countBelow (fun x => (A && decide (x = a)) || (B && decide (x = b))) m =
      (if A && decide (a < m) then 1 else 0) + (if B && decide (b < m) then 1 else 0) := by
    intro m
    induction m with
    | zero => simp [countBelow_zero]
    | succ m ih =>
      rw [countBelow_succ, ih]
      cases A <;> cases B <;> simp only [Bool.false_and, Bool.true_and, Bool.false_or,
        Bool.or_false, Bool.false_eq_true, ↓reduceIte, decide_eq_true_eq, Bool.or_eq_true] <;>
        (try split) <;> (try split) <;> (try split) <;> (try split) <;> (try split) <;>
        (try split) <;> simp_all <;> omega
  rw [key]
  cases A <;> cases B <;> simp_all

/-- `C ∧ x < k` (with `k ≤ n`) holds for `k` of the `x < n` if `C`, else for none. -/
theorem countBelow_prefix {C : Bool} {k n : Nat} (hk : k ≤ n) :
    countBelow (fun x => C && decide (x < k)) n = if C then k else 0 := by
  cases C
  · simp only [Bool.false_and]; exact countBelow_false n
  · simp only [Bool.true_and, ↓reduceIte]; exact countBelow_lt hk

end MomentPool
