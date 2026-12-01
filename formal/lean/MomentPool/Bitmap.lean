/-
  Bitmap.lean — the two-level bitmap of bought slots (MomentPool.sol:98-103, 301-313, 384-387).

  * `slotBits w` is `_slotBits[w]`: bit `slot % 256` of word `slot / 256`.
  * `wordBits g` is `_wordBits[g]`: bit `w % 256` of group `w / 256` summarises word `w`.

  Theorem 1: the summary invariant (`Inv`) holds for the empty bitmap and is preserved by
  `markTaken` and `clearTaken`; both do exactly what they say on the set of marked slots.
-/
import MomentPool.Bits

namespace MomentPool

/-- The two storage mappings (unset keys read as 0). -/
structure Bitmap where
  slotBits : Nat → Nat
  wordBits : Nat → Nat

/-- Storage write `m[k] = v`. -/
def update (f : Nat → Nat) (k v : Nat) : Nat → Nat := fun j => if j = k then v else f j

@[simp] theorem update_same (f : Nat → Nat) (k v : Nat) : update f k v k = v := by simp [update]
theorem update_other (f : Nat → Nat) {k j : Nat} (v : Nat) (h : j ≠ k) : update f k v j = f j := by
  simp [update, h]

/-- `_isMarked(slot)` (MomentPool.sol:385-387): `(_slotBits[slot >> 8] >> (slot & 255)) & 1 == 1`. -/
def marked (bm : Bitmap) (slot : Nat) : Bool := (bm.slotBits (slot >>> 8)).testBit (slot &&& 255)

theorem marked_iff (bm : Bitmap) (slot : Nat) :
    marked bm slot = (bm.slotBits (slot / 256)).testBit (slot % 256) := by
  simp [marked]

/-- The summary invariant, together with the fact that every stored value is a uint256. -/
structure Inv (bm : Bitmap) : Prop where
  slot_lt : ∀ w, bm.slotBits w < 2 ^ 256
  word_lt : ∀ g, bm.wordBits g < 2 ^ 256
  /-- A summary bit is set if and only if its word is non-zero. -/
  summary : ∀ w, (bm.wordBits (w / 256)).testBit (w % 256) = true ↔ bm.slotBits w ≠ 0

/-- Freshly deployed: both mappings are all zero. -/
def Bitmap.empty : Bitmap := ⟨fun _ => 0, fun _ => 0⟩

theorem inv_empty : Inv Bitmap.empty := by
  refine ⟨fun _ => Nat.two_pow_pos _, fun _ => Nat.two_pow_pos _, ?_⟩
  intro w
  simp [Bitmap.empty]

/-- `_markTaken(slot)` (MomentPool.sol:308-313). -/
def markTaken (bm : Bitmap) (slot : Nat) : Bitmap :=
  let w := slot >>> 8
  let bits := bm.slotBits w
  let wordBits :=
    if bits = 0 then update bm.wordBits (w >>> 8) (bm.wordBits (w >>> 8) ||| (1 <<< (w &&& 255)))
    else bm.wordBits
  { slotBits := update bm.slotBits w (bits ||| (1 <<< (slot &&& 255))), wordBits }

/-- `_clearTaken(slot)` (MomentPool.sol:301-306). -/
def clearTaken (bm : Bitmap) (slot : Nat) : Bitmap :=
  let w := slot >>> 8
  let bits := bm.slotBits w &&& bnot (1 <<< (slot &&& 255))
  let wordBits :=
    if bits = 0 then update bm.wordBits (w >>> 8) (bm.wordBits (w >>> 8) &&& bnot (1 <<< (w &&& 255)))
    else bm.wordBits
  { slotBits := update bm.slotBits w bits, wordBits }

/-- Two indices with the same quotient and remainder by 256 are equal. -/
theorem eq_of_div_mod {a b : Nat} (h1 : a / 256 = b / 256) (h2 : a % 256 = b % 256) : a = b := by
  omega

/-! ### Theorem 1a: `markTaken` preserves the invariant and marks exactly `slot` -/

theorem markTaken_inv {bm : Bitmap} (h : Inv bm) (slot : Nat) : Inv (markTaken bm slot) := by
  have hm : 2 ^ (slot % 256) < 2 ^ 256 := Nat.pow_lt_pow_right (by decide) (Nat.mod_lt _ (by decide))
  have hg : 2 ^ ((slot / 256) % 256) < 2 ^ 256 := Nat.pow_lt_pow_right (by decide) (Nat.mod_lt _ (by decide))
  refine ⟨?_, ?_, ?_⟩
  · intro w
    simp only [markTaken, shr8, and255, Nat.one_shiftLeft, update]
    split
    · exact Nat.or_lt_two_pow (h.slot_lt _) hm
    · exact h.slot_lt w
  · intro g
    simp only [markTaken, shr8, and255, Nat.one_shiftLeft]
    split
    · simp only [update]
      split
      · exact Nat.or_lt_two_pow (h.word_lt _) hg
      · exact h.word_lt g
    · exact h.word_lt g
  · intro w
    simp only [markTaken, shr8, and255, Nat.one_shiftLeft]
    by_cases hw : w = slot / 256
    · -- the word that receives the slot: it becomes non-zero, and its summary bit is set
      subst hw
      simp only [update_same]
      have hne : (bm.slotBits (slot / 256) ||| 2 ^ (slot % 256)) ≠ 0 := by
        apply ne_zero_iff_testBit.mpr
        exact ⟨slot % 256, by simp [Nat.testBit_or]⟩
      simp only [hne, not_false_eq_true, iff_true, ne_eq]
      split
      · simp [Nat.testBit_or]
      · rename_i h0
        exact (h.summary _).mpr h0
    · rw [update_other _ _ hw, ← h.summary w]
      split
      · simp only [update]
        split
        · rename_i _ hg'
          have : w % 256 ≠ slot / 256 % 256 := fun he => hw (eq_of_div_mod hg' he)
          rw [hg']
          simp [Nat.testBit_or, Ne.symm this]
        · rfl
      · rfl

theorem marked_markTaken (bm : Bitmap) (slot x : Nat) :
    marked (markTaken bm slot) x = (marked bm x || decide (x = slot)) := by
  simp only [marked_iff, markTaken, shr8, and255, Nat.one_shiftLeft, update]
  by_cases hw : x / 256 = slot / 256
  · simp only [hw, ↓reduceIte, Nat.testBit_or, Nat.testBit_two_pow]
    congr 1
    simp only [decide_eq_decide]
    constructor
    · intro he; exact (eq_of_div_mod hw he.symm)
    · intro he; rw [he]
  · simp only [hw, ↓reduceIte]
    have : x ≠ slot := fun he => hw (by rw [he])
    simp [this]

/-! ### Theorem 1b: `clearTaken` preserves the invariant and unmarks exactly `slot`

  The contract only clears a marked slot (`voidLate` checks `_isMarked` first, line 372), but the
  invariant is preserved even without that precondition. -/

theorem clearTaken_inv {bm : Bitmap} (h : Inv bm) (slot : Nat) : Inv (clearTaken bm slot) := by
  have hm : 2 ^ (slot % 256) < 2 ^ 256 := Nat.pow_lt_pow_right (by decide) (Nat.mod_lt _ (by decide))
  have hg : 2 ^ ((slot / 256) % 256) < 2 ^ 256 := Nat.pow_lt_pow_right (by decide) (Nat.mod_lt _ (by decide))
  refine ⟨?_, ?_, ?_⟩
  · intro w
    simp only [clearTaken, shr8, and255, Nat.one_shiftLeft, update]
    split
    · exact Nat.and_lt_two_pow _ (Nat.lt_of_le_of_lt (Nat.sub_le _ _) (by decide))
    · exact h.slot_lt w
  · intro g
    simp only [clearTaken, shr8, and255, Nat.one_shiftLeft]
    split
    · simp only [update]
      split
      · exact Nat.and_lt_two_pow _ (Nat.lt_of_le_of_lt (Nat.sub_le _ _) (by decide))
      · exact h.word_lt g
    · exact h.word_lt g
  · intro w
    simp only [clearTaken, shr8, and255, Nat.one_shiftLeft]
    by_cases hw : w = slot / 256
    · subst hw
      simp only [update_same]
      split
      · -- the word became zero: its summary bit is cleared
        rename_i h0
        simp only [h0, ne_eq, not_true_eq_false, iff_false, Bool.not_eq_true]
        simp [Nat.testBit_and, testBit_bnot hg]
      · -- the word is still non-zero, so it was non-zero before: summary bit already set
        rename_i h0
        simp only [ne_eq, h0, not_false_eq_true, iff_true]
        apply (h.summary _).mpr
        intro hz
        apply h0
        rw [hz]
        simp
    · rw [update_other _ _ hw, ← h.summary w]
      split
      · simp only [update]
        split
        · rename_i _ hg'
          have : w % 256 ≠ slot / 256 % 256 := fun he => hw (eq_of_div_mod hg' he)
          rw [hg']
          simp [Nat.testBit_and, testBit_bnot hg, Ne.symm this,
            Nat.mod_lt _ (show 256 > 0 by decide)]
        · rfl
      · rfl

theorem marked_clearTaken (bm : Bitmap) (slot x : Nat) :
    marked (clearTaken bm slot) x = (marked bm x && !decide (x = slot)) := by
  have hm : 2 ^ (slot % 256) < 2 ^ 256 := Nat.pow_lt_pow_right (by decide) (Nat.mod_lt _ (by decide))
  simp only [marked_iff, clearTaken, shr8, and255, Nat.one_shiftLeft, update]
  by_cases hw : x / 256 = slot / 256
  · simp only [hw, ↓reduceIte, Nat.testBit_and, testBit_bnot hm, Nat.testBit_two_pow,
      Nat.mod_lt _ (show 256 > 0 by decide), decide_true, Bool.true_and]
    congr 2
    simp only [decide_eq_decide]
    constructor
    · intro he; exact (eq_of_div_mod hw he.symm)
    · intro he; rw [he]
  · simp only [hw, ↓reduceIte]
    have : x ≠ slot := fun he => hw (by rw [he])
    simp [this]

end MomentPool
