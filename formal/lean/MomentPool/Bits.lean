/-
  Bits.lean — uint256 bit helpers used by MomentPool's bitmap.

  Words are modelled as natural numbers below 2^256 (the invariant `Inv` in Bitmap.lean keeps
  every stored word below 2^256). Solidity's `&`, `|`, `<<`, `>>` are Lean's `&&&`, `|||`, `<<<`,
  `>>>` on `Nat`, which agree with the EVM on values that do not overflow 256 bits; `~x` is
  `bnot x = 2^256 - 1 - x`, exact for `x < 2^256`.

  `LibBit.fls` / `LibBit.ffs` are modelled by *specified meaning* (not Solady's de Bruijn /
  lookup-table tricks):
  * `fls x` = index of the most significant set bit (`Nat.log2 x`), 256 for 0;
  * `ffs x` = index of the least significant set bit (a linear scan over 0..255), 256 for 0.
  Both return 256 on 0, as Solady does. Their specs are `fls_spec` / `ffs_spec`.
-/

namespace MomentPool

/-- `type(uint256).max`; also the `none` sentinel of `_pickWinners`. -/
def MAX : Nat := 2 ^ 256 - 1

/-- Solidity `~x` on a uint256. -/
def bnot (x : Nat) : Nat := 2 ^ 256 - 1 - x

/-- `_upTo(i)` (MomentPool.sol:502-504): bits 0..i. -/
def upTo (i : Nat) : Nat := if i = 255 then 2 ^ 256 - 1 else (1 <<< (i + 1)) - 1

/-- `_below(i)` (MomentPool.sol:507-509): bits 0..i-1. -/
def below (i : Nat) : Nat := (1 <<< i) - 1

/-- `LibBit.fls`: index of the most significant set bit, 256 if `x = 0`. -/
def fls (x : Nat) : Nat := if x = 0 then 256 else x.log2

/-- Linear scan used to define `ffs`: the first `j ∈ [i, i + n)` with bit `j` set, else `i + n`. -/
def ffsScan (x : Nat) : Nat → Nat → Nat
  | 0, i => i
  | n + 1, i => if x.testBit i then i else ffsScan x n (i + 1)

/-- `LibBit.ffs`: index of the least significant set bit, 256 if `x = 0` (for `x < 2^256`). -/
def ffs (x : Nat) : Nat := ffsScan x 256 0

/-! ### Index arithmetic: the shifts and masks in the contract are divisions and remainders -/

@[simp] theorem shr8 (x : Nat) : x >>> 8 = x / 256 := by
  simp [Nat.shiftRight_eq_div_pow]

@[simp] theorem shr16 (x : Nat) : x >>> 16 = x / 65536 := by
  simp [Nat.shiftRight_eq_div_pow]

@[simp] theorem shr1 (x : Nat) : x >>> 1 = x / 2 := by
  simp [Nat.shiftRight_eq_div_pow]

@[simp] theorem and255 (x : Nat) : x &&& 255 = x % 256 := by
  have := Nat.and_two_pow_sub_one_eq_mod x 8
  simpa using this

/-- `(w << 8) | i` is `w * 256 + i` when `i < 256` (disjoint bits). -/
theorem shl8_or {i : Nat} (h : i < 256) (w : Nat) : (w <<< 8) ||| i = w * 256 + i := by
  rw [← Nat.shiftLeft_add_eq_or_of_lt (by simpa using h)]
  simp [Nat.shiftLeft_eq]

/-! ### Bits of the masks -/

theorem lt_256_of_testBit {x j : Nat} (hx : x < 2 ^ 256) (h : x.testBit j = true) : j < 256 := by
  apply Nat.lt_of_not_le
  intro hj
  have : x < 2 ^ j := Nat.lt_of_lt_of_le hx (Nat.pow_le_pow_right (by decide) hj)
  rw [Nat.testBit_lt_two_pow this] at h
  exact Bool.false_ne_true h

theorem testBit_bnot {x : Nat} (hx : x < 2 ^ 256) (j : Nat) :
    (bnot x).testBit j = (decide (j < 256) && !x.testBit j) := by
  have : bnot x = 2 ^ 256 - (x + 1) := by unfold bnot; omega
  rw [this, Nat.testBit_two_pow_sub_succ hx]

theorem testBit_upTo {i : Nat} (hi : i < 256) (j : Nat) :
    (upTo i).testBit j = decide (j ≤ i) := by
  unfold upTo
  split
  · subst_vars
    rw [Nat.testBit_two_pow_sub_one]
    simp only [decide_eq_decide]
    omega
  · rw [Nat.one_shiftLeft, Nat.testBit_two_pow_sub_one]
    simp only [decide_eq_decide]
    omega

theorem upTo_lt {i : Nat} (hi : i < 256) : upTo i < 2 ^ 256 := by
  apply Nat.lt_pow_two_of_testBit
  intro j hj
  rw [testBit_upTo hi]
  simp only [decide_eq_false_iff_not]
  omega

theorem testBit_below (i j : Nat) : (below i).testBit j = decide (j < i) := by
  unfold below
  rw [Nat.one_shiftLeft, Nat.testBit_two_pow_sub_one]

theorem below_lt {i : Nat} (hi : i ≤ 256) : below i < 2 ^ 256 := by
  apply Nat.lt_pow_two_of_testBit
  intro j hj
  rw [testBit_below]
  simp only [decide_eq_false_iff_not]
  omega

theorem testBit_one_shl (i j : Nat) : (1 <<< i).testBit j = decide (i = j) := by
  rw [Nat.one_shiftLeft, Nat.testBit_two_pow]

theorem one_shl_lt {i : Nat} (hi : i < 256) : 1 <<< i < 2 ^ 256 := by
  rw [Nat.one_shiftLeft]
  exact Nat.pow_lt_pow_right (by decide) hi

/-! ### Zero / non-zero words -/

theorem ne_zero_iff_testBit {x : Nat} : x ≠ 0 ↔ ∃ j, x.testBit j = true := by
  constructor
  · exact Nat.exists_testBit_of_ne_zero
  · rintro ⟨j, hj⟩ rfl
    rw [Nat.zero_testBit] at hj
    exact Bool.false_ne_true hj

theorem eq_zero_iff_testBit {x : Nat} : x = 0 ↔ ∀ j, x.testBit j = false := by
  constructor
  · rintro rfl j; exact Nat.zero_testBit j
  · intro h
    apply Nat.eq_of_testBit_eq
    intro j
    rw [h j, Nat.zero_testBit]

/-! ### `fls` and `ffs` meet their specification -/

/-- `fls x` is a set bit of `x`, and every set bit is at or below it. -/
theorem fls_spec {x : Nat} (hx : x ≠ 0) :
    x.testBit (fls x) = true ∧ ∀ j, x.testBit j = true → j ≤ fls x := by
  unfold fls
  simp only [hx, ↓reduceIte]
  refine ⟨Nat.testBit_of_two_pow_le_and_two_pow_add_one_gt (Nat.log2_self_le hx) Nat.lt_log2_self, ?_⟩
  intro j hj
  apply Nat.le_of_not_lt
  intro hlt
  have : x < 2 ^ j :=
    Nat.lt_of_lt_of_le Nat.lt_log2_self (Nat.pow_le_pow_right (by decide) hlt)
  rw [Nat.testBit_lt_two_pow this] at hj
  exact Bool.false_ne_true hj

theorem ffsScan_spec (x : Nat) :
    ∀ n i, (∀ j, j < i → x.testBit j = false) →
      (∃ j, i ≤ j ∧ j < i + n ∧ x.testBit j = true) →
      x.testBit (ffsScan x n i) = true ∧ ∀ j, x.testBit j = true → ffsScan x n i ≤ j := by
  intro n
  induction n with
  | zero =>
    intro i _ ⟨j, h1, h2, _⟩
    omega
  | succ n ih =>
    intro i hbelow ⟨j, h1, h2, h3⟩
    unfold ffsScan
    split
    · rename_i hi
      refine ⟨hi, ?_⟩
      intro k hk
      apply Nat.le_of_not_lt
      intro hlt
      rw [hbelow k hlt] at hk
      exact Bool.false_ne_true hk
    · rename_i hi
      apply ih
      · intro k hk
        by_cases hki : k = i
        · subst hki; simpa using hi
        · exact hbelow k (by omega)
      · refine ⟨j, ?_, by omega, h3⟩
        apply Nat.lt_of_le_of_ne h1
        intro hij
        subst hij
        exact hi h3

/-- `ffs x` is a set bit of `x`, and every set bit is at or above it (for `0 < x < 2^256`). -/
theorem ffs_spec {x : Nat} (hx : x ≠ 0) (hlt : x < 2 ^ 256) :
    x.testBit (ffs x) = true ∧ ∀ j, x.testBit j = true → ffs x ≤ j := by
  obtain ⟨j, hj⟩ := ne_zero_iff_testBit.mp hx
  have := lt_256_of_testBit hlt hj
  exact ffsScan_spec x 256 0 (by intro k hk; omega) ⟨j, by omega, by omega, hj⟩

theorem fls_lt {x : Nat} (hx : x ≠ 0) (hlt : x < 2 ^ 256) : fls x < 256 :=
  lt_256_of_testBit hlt (fls_spec hx).1

theorem ffs_lt {x : Nat} (hx : x ≠ 0) (hlt : x < 2 ^ 256) : ffs x < 256 :=
  lt_256_of_testBit hlt (ffs_spec hx hlt).1

end MomentPool
