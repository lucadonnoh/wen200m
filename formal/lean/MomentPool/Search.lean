/-
  Search.lean — `_takenAtOrBefore` / `_takenAtOrAfter` (MomentPool.sol:464-499).

  The `while (words == 0)` loops are modelled as recursive functions with explicit fuel; running
  out of fuel is a distinct outcome (`Fueled.outOfFuel`), so "the fuel suffices" is a theorem
  (the searches never return `outOfFuel`), not an assumption.

  Theorem 2: given the summary invariant and that every marked slot lies in
  [firstSlot, lastSlot], `takenAtOrBefore s` returns exactly the greatest marked slot `≤ s`
  (or none), and `takenAtOrAfter s` exactly the least marked slot `≥ s` (or none).
-/
import MomentPool.Bitmap

namespace MomentPool

-- `omega` needs a deeper recursion limit to distribute `(g ± 1) * 256`.
set_option maxRecDepth 20000

/-- Result of a loop run with fuel: either it finished, or the fuel ran out. -/
inductive Fueled (α : Type) where
  | ok (a : α)
  | outOfFuel

/-- The loop of `_takenAtOrBefore` (lines 473-476):
    `while (words == 0) { if (g <= lowest) return (false, 0); words = _wordBits[--g]; }`.
    `none` is the early `return (false, 0)`; `some (g, words)` is the loop exit with `words ≠ 0`. -/
def downLoop (bm : Bitmap) (lowest : Nat) : Nat → Nat → Nat → Fueled (Option (Nat × Nat))
  | 0, _, _ => .outOfFuel
  | fuel + 1, g, words =>
    if words = 0 then
      if g ≤ lowest then .ok none
      else downLoop bm lowest fuel (g - 1) (bm.wordBits (g - 1))
    else .ok (some (g, words))

/-- `_takenAtOrBefore(s)` (lines 466-481). `none` is `(false, 0)`, `some x` is `(true, x)`.
    The loop gets fuel `g - lowest + 1`: one check per group from `g` down to `lowest`. -/
def takenAtOrBefore (bm : Bitmap) (firstSlot s : Nat) : Fueled (Option Nat) :=
  let w := s >>> 8
  let bits := bm.slotBits w &&& upTo (s &&& 255)
  if bits = 0 then
    let g := w >>> 8
    let words := bm.wordBits g &&& below (w &&& 255)
    let lowest := firstSlot >>> 16
    match downLoop bm lowest (g - lowest + 1) g words with
    | .outOfFuel => .outOfFuel
    | .ok none => .ok none
    | .ok (some (g, words)) =>
      let w := (g <<< 8) ||| fls words
      let bits := bm.slotBits w
      .ok (some ((w <<< 8) ||| fls bits))
  else .ok (some ((w <<< 8) ||| fls bits))

/-- The loop of `_takenAtOrAfter` (lines 491-494):
    `while (words == 0) { if (g >= highest) return (false, 0); words = _wordBits[++g]; }`. -/
def upLoop (bm : Bitmap) (highest : Nat) : Nat → Nat → Nat → Fueled (Option (Nat × Nat))
  | 0, _, _ => .outOfFuel
  | fuel + 1, g, words =>
    if words = 0 then
      if g ≥ highest then .ok none
      else upLoop bm highest fuel (g + 1) (bm.wordBits (g + 1))
    else .ok (some (g, words))

/-- `_takenAtOrAfter(s)` (lines 484-499). Fuel `highest - g + 1`. -/
def takenAtOrAfter (bm : Bitmap) (lastSlot s : Nat) : Fueled (Option Nat) :=
  let w := s >>> 8
  let bits := bm.slotBits w &&& bnot (below (s &&& 255))
  if bits = 0 then
    let g := w >>> 8
    let words := bm.wordBits g &&& bnot (upTo (w &&& 255))
    let highest := lastSlot >>> 16
    match upLoop bm highest (highest - g + 1) g words with
    | .outOfFuel => .outOfFuel
    | .ok none => .ok none
    | .ok (some (g, words)) =>
      let w := (g <<< 8) ||| ffs words
      let bits := bm.slotBits w
      .ok (some ((w <<< 8) ||| ffs bits))
  else .ok (some ((w <<< 8) ||| ffs bits))

/-! ### Specifications -/

/-- `r` is the greatest slot `≤ s` satisfying `m` (`some`), or there is none (`none`). -/
def SpecBefore (m : Nat → Bool) (s : Nat) : Option Nat → Prop
  | none => ∀ x, m x = true → s < x
  | some r => m r = true ∧ r ≤ s ∧ ∀ x, m x = true → x ≤ s → x ≤ r

/-- `r` is the least slot `≥ s` satisfying `m` (`some`), or there is none (`none`). -/
def SpecAfter (m : Nat → Bool) (s : Nat) : Option Nat → Prop
  | none => ∀ x, m x = true → x < s
  | some r => m r = true ∧ s ≤ r ∧ ∀ x, m x = true → s ≤ x → r ≤ x

/-- The specs pin the answer down uniquely. -/
theorem SpecBefore.unique {m : Nat → Bool} {s : Nat} {r r' : Option Nat}
    (h : SpecBefore m s r) (h' : SpecBefore m s r') : r = r' := by
  cases r <;> cases r' <;> simp only [SpecBefore] at h h'
  · rfl
  · rename_i a; have := h a h'.1; omega
  · rename_i a; have := h' a h.1; omega
  · rename_i a b
    have := h.2.2 b h'.1 h'.2.1
    have := h'.2.2 a h.1 h.2.1
    congr; omega

theorem SpecAfter.unique {m : Nat → Bool} {s : Nat} {r r' : Option Nat}
    (h : SpecAfter m s r) (h' : SpecAfter m s r') : r = r' := by
  cases r <;> cases r' <;> simp only [SpecAfter] at h h'
  · rfl
  · rename_i a; have := h a h'.1; omega
  · rename_i a; have := h' a h.1; omega
  · rename_i a b
    have := h.2.2 b h'.1 h'.2.1
    have := h'.2.2 a h.1 h.2.1
    congr; omega

/-! ### Bit-level facts under the invariant -/

theorem Inv.wordBit {bm : Bitmap} (h : Inv bm) (g k : Nat) :
    (bm.wordBits g).testBit k = true ↔ (k < 256 ∧ bm.slotBits (g * 256 + k) ≠ 0) := by
  constructor
  · intro hb
    have hk := lt_256_of_testBit (h.word_lt g) hb
    have := h.summary (g * 256 + k)
    rw [show (g * 256 + k) / 256 = g by omega, show (g * 256 + k) % 256 = k by omega] at this
    exact ⟨hk, this.mp hb⟩
  · rintro ⟨hk, hb⟩
    have := h.summary (g * 256 + k)
    rw [show (g * 256 + k) / 256 = g by omega, show (g * 256 + k) % 256 = k by omega] at this
    exact this.mpr hb

theorem marked_mk {bm : Bitmap} {w j : Nat} (hj : j < 256) :
    marked bm (w * 256 + j) = (bm.slotBits w).testBit j := by
  rw [marked_iff, show (w * 256 + j) / 256 = w by omega, show (w * 256 + j) % 256 = j by omega]

/-- A non-zero word contains a marked slot. -/
theorem exists_marked_of_ne_zero {bm : Bitmap} (h : Inv bm) {w : Nat} (hw : bm.slotBits w ≠ 0) :
    ∃ j, j < 256 ∧ marked bm (w * 256 + j) = true := by
  obtain ⟨j, hj⟩ := ne_zero_iff_testBit.mp hw
  have := lt_256_of_testBit (h.slot_lt w) hj
  exact ⟨j, this, by rw [marked_mk this]; exact hj⟩

/-! ### The downward loop -/

/-- Loop invariant of `downLoop`, searching for the greatest non-zero word below `w0`. -/
structure DownInv (bm : Bitmap) (w0 g words : Nat) : Prop where
  bits : ∀ k, words.testBit k = true ↔ (k < 256 ∧ g * 256 + k < w0 ∧ bm.slotBits (g * 256 + k) ≠ 0)
  above : ∀ w, g * 256 + 256 ≤ w → w < w0 → bm.slotBits w = 0
  le : g * 256 ≤ w0
  lt : words < 2 ^ 256

/-- `w` is the greatest non-zero word below `w0`. -/
def GreatestNZBelow (bm : Bitmap) (w0 w : Nat) : Prop :=
  w < w0 ∧ bm.slotBits w ≠ 0 ∧ ∀ w', w' < w0 → bm.slotBits w' ≠ 0 → w' ≤ w

def DownSpec (bm : Bitmap) (w0 : Nat) : Option (Nat × Nat) → Prop
  | none => ∀ w, w < w0 → bm.slotBits w = 0
  | some (g, words) => words ≠ 0 ∧ words < 2 ^ 256 ∧ GreatestNZBelow bm w0 (g * 256 + fls words)

/-- The downward loop is correct, and fuel `g - lowest + 1` suffices. -/
theorem downLoop_spec {bm : Bitmap} (hinv : Inv bm) {w0 lowest : Nat}
    (hlow : ∀ w, bm.slotBits w ≠ 0 → lowest ≤ w / 256) :
    ∀ fuel g words, DownInv bm w0 g words → g - lowest + 1 ≤ fuel →
      ∃ r, downLoop bm lowest fuel g words = .ok r ∧ DownSpec bm w0 r := by
  intro fuel
  induction fuel with
  | zero => intro g words _ hf; omega
  | succ fuel ih =>
    intro g words hI hf
    unfold downLoop
    by_cases hw : words = 0
    · simp only [hw, ↓reduceIte]
      by_cases hg : g ≤ lowest
      · simp only [hg, ↓reduceIte]
        refine ⟨none, rfl, ?_⟩
        intro w hw0
        apply Classical.byContradiction
        intro hnz
        have := hlow w hnz
        by_cases h1 : g * 256 + 256 ≤ w
        · exact hnz (hI.above w h1 hw0)
        · by_cases h2 : g * 256 ≤ w
          · have hb := (hI.bits (w - g * 256)).mpr
              ⟨by omega, by omega, by rw [show g * 256 + (w - g * 256) = w by omega]; exact hnz⟩
            rw [hw, Nat.zero_testBit] at hb
            exact Bool.false_ne_true hb
          · omega
      · simp only [hg, ↓reduceIte]
        apply ih
        · refine ⟨?_, ?_, ?_, hinv.word_lt _⟩
          · intro k
            rw [hinv.wordBit]
            constructor
            · rintro ⟨hk, hnz⟩
              exact ⟨hk, by have := hI.le; omega, hnz⟩
            · rintro ⟨hk, _, hnz⟩
              exact ⟨hk, hnz⟩
          · intro w h1 h2
            by_cases h3 : g * 256 + 256 ≤ w
            · exact hI.above w h3 h2
            · apply Classical.byContradiction
              intro hnz
              have hb := (hI.bits (w - g * 256)).mpr
                ⟨by omega, by omega, by rw [show g * 256 + (w - g * 256) = w by omega]; exact hnz⟩
              rw [hw, Nat.zero_testBit] at hb
              exact Bool.false_ne_true hb
          · have := hI.le
            omega
        · omega
    · simp only [hw, ↓reduceIte]
      refine ⟨some (g, words), rfl, hw, hI.lt, ?_⟩
      obtain ⟨hk, hlt, hnz⟩ := (hI.bits (fls words)).mp (fls_spec hw).1
      refine ⟨hlt, hnz, ?_⟩
      intro w' hw' hnz'
      by_cases h1 : g * 256 + 256 ≤ w'
      · exact absurd (hI.above w' h1 hw') hnz'
      · by_cases h2 : g * 256 ≤ w'
        · have hb := (hI.bits (w' - g * 256)).mpr
            ⟨by omega, by omega, by rw [show g * 256 + (w' - g * 256) = w' by omega]; exact hnz'⟩
          have := (fls_spec hw).2 _ hb
          omega
        · omega

/-! ### The upward loop -/

structure UpInv (bm : Bitmap) (w0 g words : Nat) : Prop where
  bits : ∀ k, words.testBit k = true ↔ (k < 256 ∧ w0 < g * 256 + k ∧ bm.slotBits (g * 256 + k) ≠ 0)
  below : ∀ w, w0 < w → w < g * 256 → bm.slotBits w = 0
  gt : w0 < g * 256 + 256
  lt : words < 2 ^ 256

/-- `w` is the least non-zero word above `w0`. -/
def LeastNZAbove (bm : Bitmap) (w0 w : Nat) : Prop :=
  w0 < w ∧ bm.slotBits w ≠ 0 ∧ ∀ w', w0 < w' → bm.slotBits w' ≠ 0 → w ≤ w'

def UpSpec (bm : Bitmap) (w0 : Nat) : Option (Nat × Nat) → Prop
  | none => ∀ w, w0 < w → bm.slotBits w = 0
  | some (g, words) => words ≠ 0 ∧ words < 2 ^ 256 ∧ LeastNZAbove bm w0 (g * 256 + ffs words)

/-- The upward loop is correct, and fuel `highest - g + 1` suffices. -/
theorem upLoop_spec {bm : Bitmap} (hinv : Inv bm) {w0 highest : Nat}
    (hhigh : ∀ w, bm.slotBits w ≠ 0 → w / 256 ≤ highest) :
    ∀ fuel g words, UpInv bm w0 g words → highest - g + 1 ≤ fuel →
      ∃ r, upLoop bm highest fuel g words = .ok r ∧ UpSpec bm w0 r := by
  intro fuel
  induction fuel with
  | zero => intro g words _ hf; omega
  | succ fuel ih =>
    intro g words hI hf
    unfold upLoop
    by_cases hw : words = 0
    · simp only [hw, ↓reduceIte]
      by_cases hg : g ≥ highest
      · simp only [hg, ↓reduceIte]
        refine ⟨none, rfl, ?_⟩
        intro w hw0
        apply Classical.byContradiction
        intro hnz
        have := hhigh w hnz
        by_cases h1 : w < g * 256
        · exact hnz (hI.below w hw0 h1)
        · by_cases h2 : w < g * 256 + 256
          · have hb := (hI.bits (w - g * 256)).mpr
              ⟨by omega, by omega, by rw [show g * 256 + (w - g * 256) = w by omega]; exact hnz⟩
            rw [hw, Nat.zero_testBit] at hb
            exact Bool.false_ne_true hb
          · omega
      · simp only [hg, ↓reduceIte]
        apply ih
        · refine ⟨?_, ?_, ?_, hinv.word_lt _⟩
          · intro k
            rw [hinv.wordBit]
            constructor
            · rintro ⟨hk, hnz⟩
              exact ⟨hk, by have := hI.gt; omega, hnz⟩
            · rintro ⟨hk, _, hnz⟩
              exact ⟨hk, hnz⟩
          · intro w h1 h2
            by_cases h3 : w < g * 256
            · exact hI.below w h1 h3
            · apply Classical.byContradiction
              intro hnz
              have hb := (hI.bits (w - g * 256)).mpr
                ⟨by omega, by omega, by rw [show g * 256 + (w - g * 256) = w by omega]; exact hnz⟩
              rw [hw, Nat.zero_testBit] at hb
              exact Bool.false_ne_true hb
          · have := hI.gt; omega
        · omega
    · simp only [hw, ↓reduceIte]
      refine ⟨some (g, words), rfl, hw, hI.lt, ?_⟩
      obtain ⟨hk, hlt, hnz⟩ := (hI.bits (ffs words)).mp (ffs_spec hw hI.lt).1
      refine ⟨hlt, hnz, ?_⟩
      intro w' hw' hnz'
      by_cases h1 : w' < g * 256
      · exact absurd (hI.below w' hw' h1) hnz'
      · by_cases h2 : w' < g * 256 + 256
        · have hb := (hI.bits (w' - g * 256)).mpr
            ⟨by omega, by omega, by rw [show g * 256 + (w' - g * 256) = w' by omega]; exact hnz'⟩
          have := (ffs_spec hw hI.lt).2 _ hb
          omega
        · omega

/-! ### Theorem 2: search correctness -/

/-- **Theorem 2a.** With the summary invariant, and every marked slot at or above `firstSlot`,
    `takenAtOrBefore s` terminates within its fuel and returns exactly the greatest marked slot
    `≤ s`, or none if there is none. -/
theorem takenAtOrBefore_spec {bm : Bitmap} (hinv : Inv bm) {firstSlot : Nat}
    (hfirst : ∀ x, marked bm x = true → firstSlot ≤ x) (s : Nat) :
    ∃ r, takenAtOrBefore bm firstSlot s = .ok r ∧ SpecBefore (marked bm) s r := by
  have hlow : ∀ w, bm.slotBits w ≠ 0 → firstSlot / 65536 ≤ w / 256 := by
    intro w hw
    obtain ⟨j, hj, hm⟩ := exists_marked_of_ne_zero hinv hw
    have := hfirst _ hm
    omega
  unfold takenAtOrBefore
  simp only [shr8, shr16, and255]
  have hi0 : s % 256 < 256 := Nat.mod_lt _ (by decide)
  -- bits of the first (masked) word: marked slots in [w0 * 256, s]
  have hbits : ∀ j, (bm.slotBits (s / 256) &&& upTo (s % 256)).testBit j = true ↔
      (j ≤ s % 256 ∧ marked bm (s / 256 * 256 + j) = true) := by
    intro j
    rw [Nat.testBit_and, testBit_upTo hi0]
    by_cases hj : j ≤ s % 256
    · rw [marked_mk (by omega)]; simp [hj]
    · simp [hj]
  have hlt0 : (bm.slotBits (s / 256) &&& upTo (s % 256)) < 2 ^ 256 :=
    Nat.and_lt_two_pow _ (upTo_lt hi0)
  by_cases hb : (bm.slotBits (s / 256) &&& upTo (s % 256)) = 0
  · simp only [hb, ↓reduceIte]
    -- no marked slot in [w0 * 256, s]
    have hnone : ∀ j, j ≤ s % 256 → marked bm (s / 256 * 256 + j) = false := by
      intro j hj
      cases hm : marked bm (s / 256 * 256 + j)
      · rfl
      · have := (hbits j).mpr ⟨hj, hm⟩
        rw [hb, Nat.zero_testBit] at this
        exact absurd this Bool.false_ne_true
    have hI : DownInv bm (s / 256) (s / 256 / 256) (bm.wordBits (s / 256 / 256) &&& below (s / 256 % 256)) := by
      refine ⟨?_, ?_, by omega, Nat.and_lt_two_pow _ (below_lt (by omega))⟩
      · intro k
        rw [Nat.testBit_and, testBit_below, Bool.and_eq_true, hinv.wordBit, decide_eq_true_iff]
        constructor
        · rintro ⟨⟨hk, hnz⟩, hk'⟩; exact ⟨hk, by omega, hnz⟩
        · rintro ⟨hk, hk', hnz⟩; exact ⟨⟨hk, hnz⟩, by omega⟩
      · intro w h1 h2; omega
    obtain ⟨r, hr, hspec⟩ := downLoop_spec hinv hlow _ _ _ hI (Nat.le_refl _)
    rw [hr]
    match r, hspec with
    | none, hspec =>
      refine ⟨none, rfl, ?_⟩
      intro x hx
      apply Nat.lt_of_not_le
      intro hxs
      by_cases hxw : x / 256 = s / 256
      · have := hnone (x % 256) (by omega)
        rw [show s / 256 * 256 + x % 256 = x by omega, hx] at this
        exact Bool.noConfusion this
      · have h0 := hspec (x / 256) (by omega)
        rw [marked_iff, h0, Nat.zero_testBit] at hx
        exact Bool.noConfusion hx
    | some (g, words), ⟨hw0, hwlt, hlt, hnz, hgreat⟩ =>
      have hf := fls_lt hw0 hwlt
      dsimp only
      rw [shl8_or hf]
      have hf2 := fls_lt hnz (hinv.slot_lt _)
      rw [shl8_or hf2]
      refine ⟨_, rfl, ?_, by omega, ?_⟩
      · rw [marked_mk hf2]; exact (fls_spec hnz).1
      · intro x hx hxs
        by_cases hxw : x / 256 = s / 256
        · have := hnone (x % 256) (by omega)
          rw [show s / 256 * 256 + x % 256 = x by omega, hx] at this
          exact Bool.noConfusion this
        · have hxnz : bm.slotBits (x / 256) ≠ 0 := by
            intro h0; rw [marked_iff, h0, Nat.zero_testBit] at hx; exact Bool.noConfusion hx
          have := hgreat (x / 256) (by omega) hxnz
          by_cases hxe : x / 256 = g * 256 + fls words
          · rw [marked_iff, hxe] at hx
            have := (fls_spec hnz).2 _ hx
            omega
          · omega
  · simp only [hb, ↓reduceIte]
    have hf := fls_lt hb hlt0
    rw [shl8_or hf]
    obtain ⟨hle, hm⟩ := (hbits (fls _)).mp (fls_spec hb).1
    refine ⟨_, rfl, hm, by omega, ?_⟩
    intro x hx hxs
    by_cases hxw : x / 256 = s / 256
    · have := (fls_spec hb).2 (x % 256) ((hbits (x % 256)).mpr
        ⟨by omega, by rw [show s / 256 * 256 + x % 256 = x by omega]; exact hx⟩)
      omega
    · omega

/-- **Theorem 2b.** With the summary invariant, and every marked slot at or below `lastSlot`,
    `takenAtOrAfter s` terminates within its fuel and returns exactly the least marked slot
    `≥ s`, or none if there is none. -/
theorem takenAtOrAfter_spec {bm : Bitmap} (hinv : Inv bm) {lastSlot : Nat}
    (hlast : ∀ x, marked bm x = true → x ≤ lastSlot) (s : Nat) :
    ∃ r, takenAtOrAfter bm lastSlot s = .ok r ∧ SpecAfter (marked bm) s r := by
  have hhigh : ∀ w, bm.slotBits w ≠ 0 → w / 256 ≤ lastSlot / 65536 := by
    intro w hw
    obtain ⟨j, hj, hm⟩ := exists_marked_of_ne_zero hinv hw
    have := hlast _ hm
    omega
  unfold takenAtOrAfter
  simp only [shr8, shr16, and255]
  have hi0 : s % 256 < 256 := Nat.mod_lt _ (by decide)
  have hbits : ∀ j, (bm.slotBits (s / 256) &&& bnot (below (s % 256))).testBit j = true ↔
      (s % 256 ≤ j ∧ j < 256 ∧ marked bm (s / 256 * 256 + j) = true) := by
    intro j
    rw [Nat.testBit_and, testBit_bnot (below_lt (by omega)), testBit_below]
    by_cases hj : j < 256
    · rw [marked_mk hj]
      by_cases hj' : s % 256 ≤ j
      · simp [hj, hj', Nat.not_lt.mpr hj']
      · simp [hj', Nat.lt_of_not_le hj']
    · simp [hj]
  have hlt0 : (bm.slotBits (s / 256) &&& bnot (below (s % 256))) < 2 ^ 256 :=
    Nat.and_lt_two_pow _ (Nat.lt_of_le_of_lt (Nat.sub_le _ _) (by decide))
  by_cases hb : (bm.slotBits (s / 256) &&& bnot (below (s % 256))) = 0
  · simp only [hb, ↓reduceIte]
    have hnone : ∀ j, s % 256 ≤ j → j < 256 → marked bm (s / 256 * 256 + j) = false := by
      intro j hj hj'
      cases hm : marked bm (s / 256 * 256 + j)
      · rfl
      · have := (hbits j).mpr ⟨hj, hj', hm⟩
        rw [hb, Nat.zero_testBit] at this
        exact absurd this Bool.false_ne_true
    have hI : UpInv bm (s / 256) (s / 256 / 256)
        (bm.wordBits (s / 256 / 256) &&& bnot (upTo (s / 256 % 256))) := by
      refine ⟨?_, ?_, by omega,
        Nat.and_lt_two_pow _ (Nat.lt_of_le_of_lt (Nat.sub_le _ _) (by decide))⟩
      · intro k
        rw [Nat.testBit_and, testBit_bnot (upTo_lt (by omega)), testBit_upTo (by omega),
          Bool.and_eq_true, hinv.wordBit]
        simp only [Bool.and_eq_true, decide_eq_true_eq, Bool.not_eq_true', decide_eq_false_iff_not]
        constructor
        · rintro ⟨⟨hk, hnz⟩, _, hk'⟩; exact ⟨hk, by omega, hnz⟩
        · rintro ⟨hk, hk', hnz⟩; exact ⟨⟨hk, hnz⟩, hk, by omega⟩
      · intro w h1 h2; omega
    obtain ⟨r, hr, hspec⟩ := upLoop_spec hinv hhigh _ _ _ hI (Nat.le_refl _)
    rw [hr]
    match r, hspec with
    | none, hspec =>
      refine ⟨none, rfl, ?_⟩
      intro x hx
      apply Nat.lt_of_not_le
      intro hxs
      by_cases hxw : x / 256 = s / 256
      · have := hnone (x % 256) (by omega) (by omega)
        rw [show s / 256 * 256 + x % 256 = x by omega, hx] at this
        exact Bool.noConfusion this
      · have h0 := hspec (x / 256) (by omega)
        rw [marked_iff, h0, Nat.zero_testBit] at hx
        exact Bool.noConfusion hx
    | some (g, words), ⟨hw0, hwlt, hlt, hnz, hleast⟩ =>
      have hf := ffs_lt hw0 hwlt
      dsimp only
      rw [shl8_or hf]
      have hf2 := ffs_lt hnz (hinv.slot_lt _)
      rw [shl8_or hf2]
      refine ⟨_, rfl, ?_, by omega, ?_⟩
      · rw [marked_mk hf2]; exact (ffs_spec hnz (hinv.slot_lt _)).1
      · intro x hx hxs
        by_cases hxw : x / 256 = s / 256
        · have := hnone (x % 256) (by omega) (by omega)
          rw [show s / 256 * 256 + x % 256 = x by omega, hx] at this
          exact Bool.noConfusion this
        · have hxnz : bm.slotBits (x / 256) ≠ 0 := by
            intro h0; rw [marked_iff, h0, Nat.zero_testBit] at hx; exact Bool.noConfusion hx
          have := hleast (x / 256) (by omega) hxnz
          by_cases hxe : x / 256 = g * 256 + ffs words
          · rw [marked_iff, hxe] at hx
            have := (ffs_spec hnz (hinv.slot_lt _)).2 _ hx
            omega
          · omega
  · simp only [hb, ↓reduceIte]
    have hf := ffs_lt hb hlt0
    rw [shl8_or hf]
    obtain ⟨hle, _, hm⟩ := (hbits (ffs _)).mp (ffs_spec hb hlt0).1
    refine ⟨_, rfl, hm, by omega, ?_⟩
    intro x hx hxs
    by_cases hxw : x / 256 = s / 256
    · have := (ffs_spec hb hlt0).2 (x % 256) ((hbits (x % 256)).mpr
        ⟨by omega, by omega, by rw [show s / 256 * 256 + x % 256 = x by omega]; exact hx⟩)
      omega
    · omega

/-- Corollary in the contract's terms: when every marked slot lies in `[firstSlot, lastSlot]`,
    both searches are exact, and never run out of fuel. -/
theorem searches_exact {bm : Bitmap} (hinv : Inv bm) {firstSlot lastSlot : Nat}
    (hrange : ∀ x, marked bm x = true → firstSlot ≤ x ∧ x ≤ lastSlot) (s : Nat) :
    (∃ r, takenAtOrBefore bm firstSlot s = .ok r ∧ SpecBefore (marked bm) s r) ∧
    (∃ r, takenAtOrAfter bm lastSlot s = .ok r ∧ SpecAfter (marked bm) s r) :=
  ⟨takenAtOrBefore_spec hinv (fun x hx => (hrange x hx).1) s,
   takenAtOrAfter_spec hinv (fun x hx => (hrange x hx).2) s⟩

end MomentPool
