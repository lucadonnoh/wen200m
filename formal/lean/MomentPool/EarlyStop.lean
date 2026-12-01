/-
  EarlyStop.lean — the early stop in `_pickWinners` (lines 423-426) is a pure optimisation.

  `pickWinnersNoStop` is `_pickWinners` with the `if (slotTime(hi) - t >= bound) { ...; break; }`
  removed: it walks past every late slot. Under `Pool.WF`, both write exactly the same result,
  field for field. (Theorem 4 already shows `pickWinners` is the argmin; this isolates the
  optimisation itself.)
-/
import MomentPool.Correctness

namespace MomentPool

set_option maxRecDepth 20000

/-- The walk without the early stop. -/
def walkUpNoStop (p : Pool) (t : Nat) : Nat → Option Nat → Fueled (Option Nat)
  | 0, _ => .outOfFuel
  | _ + 1, none => .ok none
  | fuel + 1, some hi =>
    if p.slotAt hi ≥ t then
      match takenAtOrAfter p.bm p.lastSlot (hi + 1) with
      | .outOfFuel => .outOfFuel
      | .ok next => walkUpNoStop p t fuel next
    else .ok (some hi)

/-- `_pickWinners` without the early stop. -/
def pickWinnersNoStop (p : Pool) (t : Nat) : Fueled Result :=
  let none' := MAX
  let s := (t - p.genesis) / p.slotSeconds
  match takenAtOrBefore p.bm p.firstSlot s with
  | .outOfFuel => .outOfFuel
  | .ok lo =>
    let dLo := orNone (fun lo => t - p.slotTime lo) lo
    match laterBoughtBefore p.laterAt p.laterSold t with
    | .outOfFuel => .outOfFuel
    | .ok laterLive =>
      let dLater := if laterLive ≠ 0 then p.deadline - t else none'
      let bound := minSol dLo dLater
      match takenAtOrAfter p.bm p.lastSlot (s + 1) with
      | .outOfFuel => .outOfFuel
      | .ok hi0 =>
        match walkUpNoStop p t (p.lastSlot - s + 1) hi0 with
        | .outOfFuel => .outOfFuel
        | .ok hi =>
          let dHi := orNone (fun hi => p.slotTime hi - t) hi
          let best := minSol dHi bound
          if best = none' then .ok {}
          else .ok (settle lo hi laterLive dLo dHi dLater best)

/-- The walk without the stop returns exactly the least in-time marked slot above `s`. -/
def WalkSpecExact (p : Pool) (t s : Nat) : Option Nat → Prop
  | some h => p.InTimeAbove t s h ∧ ∀ y, p.InTimeAbove t s y → h ≤ y
  | none => ∀ y, ¬ p.InTimeAbove t s y

theorem walkUpNoStop_spec {p : Pool} {t mh : Nat} (h : p.WF t mh) :
    ∀ fuel cur x, (t - p.genesis) / p.slotSeconds < x → SpecAfter (marked p.bm) x cur →
      (∀ y, marked p.bm y = true → (t - p.genesis) / p.slotSeconds < y → y < x → t ≤ p.slotAt y) →
      p.lastSlot + 1 - x < fuel →
      ∃ r, walkUpNoStop p t fuel cur = .ok r ∧
        WalkSpecExact p t ((t - p.genesis) / p.slotSeconds) r := by
  intro fuel
  induction fuel with
  | zero => intro cur x _ _ _ hf; omega
  | succ fuel ih =>
    intro cur x hx hspec hlate hf
    cases cur with
    | none =>
      refine ⟨none, rfl, ?_⟩
      intro y ⟨hym, hys, hyt⟩
      have := hspec y hym
      have := hlate y hym hys this
      omega
    | some hi =>
      obtain ⟨him, hxhi, hleast⟩ := hspec
      have hhiL := (h.range hi him).2
      simp only [walkUpNoStop]
      by_cases hl : p.slotAt hi ≥ t
      · simp only [hl, ↓reduceIte]
        obtain ⟨r, hr, hspec'⟩ := takenAtOrAfter_spec h.inv (fun x hx => (h.range x hx).2) (hi + 1)
        rw [hr]
        apply ih r (hi + 1) (by omega) hspec' _ (by omega)
        intro y hym hys hyx
        by_cases hyx' : y < x
        · exact hlate y hym hys hyx'
        · have := hleast y hym (by omega)
          have : y = hi := by omega
          subst this
          omega
      · simp only [hl, ↓reduceIte]
        refine ⟨some hi, rfl, ⟨him, by omega, by omega⟩, ?_⟩
        intro y ⟨hym, hys, hyt⟩
        apply hleast y hym
        apply Nat.le_of_not_lt
        intro hyx
        have := hlate y hym hys hyx
        omega

/-- **The early stop is a pure optimisation**: with or without it, `_pickWinners` writes the
    same result. -/
theorem pickWinners_eq_noStop {p : Pool} {t mh : Nat} (h : p.WF t mh) :
    pickWinners p t = pickWinnersNoStop p t := by
  have hS := h.slotSeconds_pos
  have hG := h.genesis_le
  have hD := h.le_deadline
  have hDM := h.deadline_lt
  obtain ⟨lo, hlo, hloS⟩ :=
    takenAtOrBefore_spec h.inv (fun x hx => (h.range x hx).1) ((t - p.genesis) / p.slotSeconds)
  obtain ⟨k, hk, _⟩ := laterBoughtBefore_spec h.later_mono t
  obtain ⟨hi0, hhi0, hhi0S⟩ :=
    takenAtOrAfter_spec h.inv (fun x hx => (h.range x hx).2) ((t - p.genesis) / p.slotSeconds + 1)
  obtain ⟨hiS, hhiS, hhiSS⟩ := walkUp_spec h
    (minSol (orNone (fun lo => t - p.slotTime lo) lo) (if k ≠ 0 then p.deadline - t else MAX))
    (p.lastSlot - (t - p.genesis) / p.slotSeconds + 1) hi0 ((t - p.genesis) / p.slotSeconds + 1)
    (by omega) hhi0S (fun y _ h1 h2 => by omega) (by omega)
  obtain ⟨hiN, hhiN, hhiNS⟩ := walkUpNoStop_spec h
    (p.lastSlot - (t - p.genesis) / p.slotSeconds + 1) hi0 ((t - p.genesis) / p.slotSeconds + 1)
    (by omega) hhi0S (fun y _ h1 h2 => by omega) (by omega)
  have habove : ∀ y, (t - p.genesis) / p.slotSeconds < y → t < p.slotTime y := by
    intro y hy
    apply Nat.lt_of_not_le
    rw [← slot_le_iff hS hG]
    omega
  unfold pickWinners pickWinnersNoStop
  simp only [hlo, hk, hhi0, hhiS, hhiN]
  generalize hdLo : orNone (fun lo => t - p.slotTime lo) lo = dLo at *
  generalize hdLater : (if k ≠ 0 then p.deadline - t else MAX) = dLater at *
  generalize hbound : minSol dLo dLater = bound at *
  generalize hs : (t - p.genesis) / p.slotSeconds = s at *
  -- `bound` is never above the sentinel
  have hbMAX : bound ≤ MAX := by
    have : dLo ≤ MAX := by
      rw [← hdLo]; cases lo <;> simp only [orNone] <;> omega
    have : dLater ≤ MAX := by rw [← hdLater]; split <;> omega
    rw [← hbound]; unfold minSol; split <;> omega
  cases hiS with
  | some hS' =>
    -- both walks find the least in-time slot above `s`
    cases hiN with
    | none => exact absurd hhiSS.1 (hhiNS hS')
    | some hN =>
      have h1 := hhiSS.2 hN hhiNS.1
      have h2 := hhiNS.2 hS' hhiSS.1
      have : hS' = hN := by omega
      rw [this]
  | none =>
    cases hiN with
    | none => rfl
    | some hN =>
      -- the walk stopped early: the slot it skipped is strictly farther than `bound`
      have hfar := hhiSS hN hhiNS.1
      have hbest1 : minSol (orNone (fun hi => p.slotTime hi - t) none) bound = bound := by
        have : ¬ MAX < bound := by omega
        simp only [orNone, minSol, this, ↓reduceIte]
      have hbest2 : minSol (orNone (fun hi => p.slotTime hi - t) (some hN)) bound = bound := by
        have : ¬ p.slotTime hN - t < bound := by omega
        simp only [orNone, minSol, this, ↓reduceIte]
      rw [hbest1, hbest2]
      by_cases hbm : bound = MAX
      · simp only [hbm, ↓reduceIte]
      · simp only [hbm, ↓reduceIte, settle, orNone]
        have hne1 : ¬ (MAX = bound) := fun he => hbm he.symm
        have hne2 : ¬ (p.slotTime hN - t = bound) := by omega
        simp only [hne1, hne2, ↓reduceIte, decide_false]

end MomentPool
