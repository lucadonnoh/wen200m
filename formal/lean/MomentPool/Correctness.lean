/-
  Correctness.lean — Theorem 4: `_pickWinners` selects exactly the argmin set.
-/
import MomentPool.Winners

namespace MomentPool

set_option maxRecDepth 20000

private theorem ite_true_of {c : Prop} [Decidable c] {α : Sort _} {a b : α} (h : c) :
    (if c then a else b) = a := by simp [h]

private theorem ite_false_of {c : Prop} [Decidable c] {α : Sort _} {a b : α} (h : ¬c) :
    (if c then a else b) = b := by simp [h]

open Classical in
/-- **Theorem 4 (winner selection).** Under the contract's state invariants (`Pool.WF`),
    `pickWinners` (with its early stop past late slots) never runs out of fuel and returns a
    result whose winners (`isWinner`) are exactly the in-time tickets at minimal distance from the
    target, ties included; `winnerCount` is the number of such tickets; `bestDistance` is their
    distance; and if no ticket is eligible, nobody wins (`winnerCount = 0`, so seeds refund). -/
theorem pickWinners_correct {p : Pool} {t mh : Nat} (h : p.WF t mh) :
    ∃ r, pickWinners p t = .ok r ∧
      (∀ k, r.IsWinner p k ↔ p.SpecWinner t k) ∧
      r.winnerCount = p.specWinnerCount t ∧
      (∀ k, p.SpecWinner t k → r.bestDistance = p.dist t k) ∧
      ((∀ k, ¬ p.Eligible t k) → r.winnerCount = 0 ∧ r.bestDistance = MAX) := by
  have hS := h.slotSeconds_pos
  have hG := h.genesis_le
  have hD := h.le_deadline
  have hDM := h.deadline_lt
  -- run the four sub-computations
  obtain ⟨lo, hlo, hloS⟩ :=
    takenAtOrBefore_spec h.inv (fun x hx => (h.range x hx).1) ((t - p.genesis) / p.slotSeconds)
  obtain ⟨k, hk, hkS⟩ := laterBoughtBefore_spec h.later_mono t
  obtain ⟨hi0, hhi0, hhi0S⟩ :=
    takenAtOrAfter_spec h.inv (fun x hx => (h.range x hx).2) ((t - p.genesis) / p.slotSeconds + 1)
  obtain ⟨hi, hhi, hhiS⟩ := walkUp_spec h
    (minSol (orNone (fun lo => t - p.slotTime lo) lo) (if k ≠ 0 then p.deadline - t else MAX))
    (p.lastSlot - (t - p.genesis) / p.slotSeconds + 1) hi0 ((t - p.genesis) / p.slotSeconds + 1)
    (by omega) hhi0S (fun y _ h1 h2 => by omega) (by omega)
  have hle_iff : ∀ x, x ≤ (t - p.genesis) / p.slotSeconds ↔ p.slotTime x ≤ t :=
    fun x => slot_le_iff hS hG x
  have hlate_above : ∀ x, p.bought x = true → t ≤ p.slotAt x → (t - p.genesis) / p.slotSeconds < x :=
    fun x hb hl => late_slot_above h hb hl
  unfold pickWinners
  simp only [hlo, hk, hhi0, hhi]
  generalize hdLo : orNone (fun lo => t - p.slotTime lo) lo = dLo at *
  generalize hdLater : (if k ≠ 0 then p.deadline - t else MAX) = dLater at *
  generalize hbound : minSol dLo dLater = bound at *
  generalize hdHi : orNone (fun hi => p.slotTime hi - t) hi = dHi
  generalize hbest : minSol dHi bound = best
  generalize hs : (t - p.genesis) / p.slotSeconds = s at *
  /- Basic facts about slots, times and distances. -/
  have habove : ∀ x, s < x → t < p.slotTime x := by
    intro x hx
    apply Nat.lt_of_not_le
    rw [← hle_iff]
    omega
  have hmono : ∀ x y, x < y → p.slotTime x < p.slotTime y := fun x y hxy => slotTime_lt hS hxy
  have helig_slot : ∀ x, p.Eligible t (.slot x) ↔ marked p.bm x = true ∧ p.slotAt x < t := by
    intro x
    constructor
    · rintro ⟨hb, ht⟩
      exact ⟨h.inTime_marked x hb ht, ht⟩
    · rintro ⟨hm, ht⟩
      exact ⟨h.marked_bought x hm, ht⟩
  have hkn := hkS.1
  have helig_later : ∀ i, p.Eligible t (.later i) ↔ 1 ≤ i ∧ i ≤ k := by
    intro i
    constructor
    · rintro ⟨⟨h1, h2⟩, ht⟩
      exact ⟨h1, (hkS.2 i h1 h2).mp ht⟩
    · rintro ⟨h1, h2⟩
      exact ⟨⟨h1, by omega⟩, (hkS.2 i h1 (by omega)).mpr h2⟩
  -- Theorem 5 in use: a marked slot at or below `s` was bought in time
  have hin_time_below : ∀ x, marked p.bm x = true → x ≤ s → p.slotAt x < t := by
    intro x hm hx
    apply Nat.lt_of_not_le
    intro hl
    have := hlate_above x (h.marked_bought x hm) hl
    omega
  have hdist_below : ∀ x, x ≤ s → p.dist t (.slot x) = t - p.slotTime x := by
    intro x hx
    have := (hle_iff x).mp hx
    show absDiff (p.slotTime x) t = _
    unfold absDiff
    split <;> omega
  have hdist_above : ∀ x, s < x → p.dist t (.slot x) = p.slotTime x - t := by
    intro x hx
    have := habove x hx
    show absDiff (p.slotTime x) t = _
    unfold absDiff
    split <;> omega
  have hdist_later : ∀ i, p.dist t (.later i) = p.deadline - t := by
    intro i
    show absDiff p.deadline t = _
    unfold absDiff
    split <;> omega
  have hdist_lt : ∀ kk, p.Eligible t kk → p.dist t kk < MAX := by
    intro kk hkk
    cases kk with
    | slot x =>
      have := h.guess_lt x hkk.1
      by_cases hx : x ≤ s
      · rw [hdist_below x hx]; omega
      · rw [hdist_above x (by omega)]; omega
    | later i => rw [hdist_later]; omega
  /- The candidate below the target. -/
  have hLO1 : ∀ l, lo = some l → p.Eligible t (.slot l) ∧ l ≤ s ∧ dLo = p.dist t (.slot l) := by
    intro l hl
    subst hl
    obtain ⟨hm, hls, _⟩ := hloS
    refine ⟨(helig_slot l).mpr ⟨hm, hin_time_below l hm hls⟩, hls, ?_⟩
    rw [hdist_below l hls, ← hdLo]
    rfl
  have hLO2 : lo = none → dLo = MAX := by
    intro hl; subst hl; rw [← hdLo]; rfl
  have hLO3 : ∀ x, p.Eligible t (.slot x) → x ≤ s → lo = some x ∨ dLo < p.dist t (.slot x) := by
    intro x hx hxs
    have hm := ((helig_slot x).mp hx).1
    cases lo with
    | none => have := hloS x hm; omega
    | some l =>
      obtain ⟨_, hls, hgreat⟩ := hloS
      have hxl := hgreat x hm hxs
      by_cases he : x = l
      · left; rw [he]
      · right
        have := hmono x l (by omega)
        have := (hle_iff l).mp hls
        rw [hdist_below x hxs, ← hdLo]
        simp only [orNone]
        omega
  /- The minimum. -/
  have hb_le : bound ≤ dLo ∧ bound ≤ dLater ∧ (bound = dLo ∨ bound = dLater) := by
    rw [← hbound]; unfold minSol; split <;> omega
  have hbest_le : best ≤ dHi ∧ best ≤ bound ∧ (best = dHi ∨ best = bound) := by
    rw [← hbest]; unfold minSol; split <;> omega
  /- The candidate above the target (after the walk past late slots, early stop included). -/
  have hHI1 : ∀ y, hi = some y → p.Eligible t (.slot y) ∧ s < y ∧ dHi = p.dist t (.slot y) := by
    intro y hy
    subst hy
    obtain ⟨⟨hym, hys, hyt⟩, _⟩ := hhiS
    refine ⟨(helig_slot y).mpr ⟨hym, hyt⟩, hys, ?_⟩
    rw [hdist_above y hys, ← hdHi]
    rfl
  have hHI2 : hi = none → dHi = MAX := by
    intro hy; subst hy; rw [← hdHi]; rfl
  have hHI3 : ∀ x, p.Eligible t (.slot x) → s < x → hi = some x ∨ best < p.dist t (.slot x) := by
    intro x hx hxs
    obtain ⟨hm, ht⟩ := (helig_slot x).mp hx
    cases hi with
    | none =>
      right
      have := hhiS x ⟨hm, hxs, ht⟩
      rw [hdist_above x hxs]
      omega
    | some y =>
      obtain ⟨⟨_, hys, _⟩, hleast⟩ := hhiS
      have hyx := hleast x ⟨hm, hxs, ht⟩
      by_cases he : x = y
      · left; rw [he]
      · right
        have := hmono y x (by omega)
        have := habove y hys
        have : dHi = p.slotTime y - t := by rw [← hdHi]; rfl
        rw [hdist_above x hxs]
        omega
  /- The "not before" tickets. -/
  have hLater : k ≠ 0 → dLater = p.deadline - t := by
    intro hk0; rw [← hdLater, ite_true_of hk0]
  have hLater0 : k = 0 → dLater = MAX := by
    intro hk0; rw [← hdLater, ite_false_of (by simp [hk0])]
  /- (P1) `best` is a lower bound on every eligible ticket's distance. -/
  have hP1 : ∀ kk, p.Eligible t kk → best ≤ p.dist t kk := by
    intro kk hkk
    cases kk with
    | slot x =>
      by_cases hxs : x ≤ s
      · rcases hLO3 x hkk hxs with he | hlt
        · have := (hLO1 x he).2.2; omega
        · omega
      · rcases hHI3 x hkk (by omega) with he | hlt
        · have := (hHI1 x he).2.2; omega
        · omega
    | later i =>
      obtain ⟨h1, h2⟩ := (helig_later i).mp hkk
      rw [hdist_later, ← hLater (by omega)]
      omega
  /- (P2) unless it is the sentinel, `best` is attained by an eligible ticket. -/
  have hP2 : best ≠ MAX → ∃ kk, p.Eligible t kk ∧ p.dist t kk = best := by
    intro hne
    rcases hbest_le.2.2 with hb1 | hb1
    · cases hhh : hi with
      | none => have := hHI2 hhh; omega
      | some y => obtain ⟨he, _, hd⟩ := hHI1 y hhh; exact ⟨_, he, by omega⟩
    · rcases hb_le.2.2 with hb2 | hb2
      · cases hll : lo with
        | none => have := hLO2 hll; omega
        | some l => obtain ⟨he, _, hd⟩ := hLO1 l hll; exact ⟨_, he, by omega⟩
      · by_cases hk0 : k = 0
        · have := hLater0 hk0; omega
        · refine ⟨.later 1, (helig_later 1).mpr ⟨Nat.le_refl _, by omega⟩, ?_⟩
          rw [hdist_later, ← hLater hk0]
          omega
  have hSpec : best ≠ MAX → ∀ kk, p.SpecWinner t kk ↔ p.Eligible t kk ∧ p.dist t kk = best := by
    intro hne kk
    constructor
    · rintro ⟨he, hmin⟩
      obtain ⟨k', he', hd'⟩ := hP2 hne
      have := hmin k' he'
      have := hP1 kk he
      exact ⟨he, by omega⟩
    · rintro ⟨he, hd⟩
      exact ⟨he, fun k' he' => by have := hP1 k' he'; omega⟩
  have hNoElig : best = MAX → ∀ kk, ¬ p.Eligible t kk := by
    intro hm kk he
    have := hP1 kk he
    have := hdist_lt kk he
    omega
  have hSlotWin : best ≠ MAX → ∀ x, p.SpecWinner t (.slot x) ↔
      (dLo = best ∧ lo = some x) ∨ (dHi = best ∧ hi = some x) := by
    intro hne x
    rw [hSpec hne]
    constructor
    · rintro ⟨he, hd⟩
      by_cases hxs : x ≤ s
      · rcases hLO3 x he hxs with hl | hlt
        · exact Or.inl ⟨by have := (hLO1 x hl).2.2; omega, hl⟩
        · omega
      · rcases hHI3 x he (by omega) with hl | hlt
        · exact Or.inr ⟨by have := (hHI1 x hl).2.2; omega, hl⟩
        · omega
    · rintro (⟨hd, hl⟩ | ⟨hd, hl⟩)
      · obtain ⟨he, _, hd'⟩ := hLO1 x hl; exact ⟨he, by omega⟩
      · obtain ⟨he, _, hd'⟩ := hHI1 x hl; exact ⟨he, by omega⟩
  have hLaterWin : best ≠ MAX → ∀ i, p.SpecWinner t (.later i) ↔ dLater = best ∧ 1 ≤ i ∧ i ≤ k := by
    intro hne i
    rw [hSpec hne, helig_later, hdist_later]
    constructor
    · rintro ⟨⟨h1, h2⟩, hd⟩
      exact ⟨by rw [hLater (by omega)]; exact hd, h1, h2⟩
    · rintro ⟨hd, h1, h2⟩
      exact ⟨⟨h1, h2⟩, by rw [← hLater (by omega)]; exact hd⟩
  /- Assemble. -/
  by_cases hbm : best = MAX
  · -- nobody can win: the early `return` leaves the initial storage
    simp only [hbm, ↓reduceIte]
    refine ⟨{}, rfl, ?_, ?_, ?_, ?_⟩
    · intro kk
      constructor
      · intro hw
        cases kk <;> simp [Result.IsWinner] at hw
      · intro hw
        exact absurd hw.1 (hNoElig hbm kk)
    · unfold Pool.specWinnerCount
      have e1 : countBelow (fun x => decide (p.SpecWinner t (.slot x))) (p.lastSlot + 1) = 0 := by
        rw [countBelow_congr (q := fun _ => false), countBelow_false]
        intro x _
        simp only [decide_eq_false_iff_not]
        exact fun hw => hNoElig hbm _ hw.1
      have e2 : countBelow (fun i => decide (p.SpecWinner t (.later (i + 1)))) p.laterSold = 0 := by
        rw [countBelow_congr (q := fun _ => false), countBelow_false]
        intro x _
        simp only [decide_eq_false_iff_not]
        exact fun hw => hNoElig hbm _ hw.1
      rw [e1, e2]
    · intro kk hw
      exact absurd hw.1 (hNoElig hbm kk)
    · intro _
      exact ⟨rfl, rfl⟩
  · simp only [hbm, ↓reduceIte]
    refine ⟨_, rfl, ?_, ?_, ?_, ?_⟩
    · intro kk
      cases kk with
      | slot x =>
        rw [hSlotWin hbm x]
        simp only [Result.IsWinner, settle, decide_eq_true_eq]
        constructor
        · rintro ⟨_, (⟨hd, hx⟩ | ⟨hd, hx⟩)⟩
          · left
            refine ⟨hd, ?_⟩
            rw [ite_true_of hd] at hx
            cases hll : lo with
            | none => have := hLO2 hll; omega
            | some l => rw [hll] at hx; simp only [Option.getD_some] at hx; rw [hx]
          · right
            refine ⟨hd, ?_⟩
            rw [ite_true_of hd] at hx
            cases hhh : hi with
            | none => have := hHI2 hhh; omega
            | some y => rw [hhh] at hx; simp only [Option.getD_some] at hx; rw [hx]
        · rintro (⟨hd, hl⟩ | ⟨hd, hl⟩)
          · refine ⟨((hLO1 x hl).1).1, Or.inl ⟨hd, ?_⟩⟩
            rw [ite_true_of hd, hl]; rfl
          · refine ⟨((hHI1 x hl).1).1, Or.inr ⟨hd, ?_⟩⟩
            rw [ite_true_of hd, hl]; rfl
      | later i =>
        rw [hLaterWin hbm i]
        simp only [Result.IsWinner, settle, decide_eq_true_eq]
        constructor
        · rintro ⟨⟨h1, _⟩, hd, hik⟩
          rw [ite_true_of hd] at hik
          exact ⟨hd, h1, hik⟩
        · rintro ⟨hd, h1, h2⟩
          refine ⟨⟨h1, by omega⟩, hd, ?_⟩
          rw [ite_true_of hd]; exact h2
    · -- the count
      unfold Pool.specWinnerCount
      rw [countBelow_congr (q := fun x => (decide (dLo = best) && decide (x = lo.getD 0)) ||
          (decide (dHi = best) && decide (x = hi.getD 0)))]
      · rw [countBelow_two]
        · rw [countBelow_congr (q := fun i => decide (dLater = best) && decide (i < k)),
            countBelow_prefix hkn]
          · simp only [settle, decide_eq_true_eq]
          · intro i _
            rw [Bool.eq_iff_iff]
            simp only [decide_eq_true_eq, Bool.and_eq_true]
            rw [hLaterWin hbm]
            omega
        · intro hd
          simp only [decide_eq_true_eq] at hd
          cases hll : lo with
          | none => have := hLO2 hll; omega
          | some l =>
            have := (helig_slot l).mp (hLO1 l hll).1
            have := (h.range l this.1).2
            simp only [Option.getD_some]; omega
        · intro hd
          simp only [decide_eq_true_eq] at hd
          cases hhh : hi with
          | none => have := hHI2 hhh; omega
          | some y =>
            have := (helig_slot y).mp (hHI1 y hhh).1
            have := (h.range y this.1).2
            simp only [Option.getD_some]; omega
        · intro hd1 hd2
          simp only [decide_eq_true_eq] at hd1 hd2
          cases hll : lo with
          | none => have := hLO2 hll; omega
          | some l =>
            cases hhh : hi with
            | none => have := hHI2 hhh; omega
            | some y =>
              have := (hLO1 l hll).2.1
              have := (hHI1 y hhh).2.1
              simp only [Option.getD_some]; omega
      · intro x _
        rw [Bool.eq_iff_iff]
        simp only [decide_eq_true_eq, Bool.or_eq_true, Bool.and_eq_true]
        rw [hSlotWin hbm]
        constructor
        · rintro (⟨hd, hl⟩ | ⟨hd, hl⟩)
          · exact Or.inl ⟨hd, by rw [hl]; rfl⟩
          · exact Or.inr ⟨hd, by rw [hl]; rfl⟩
        · rintro (⟨hd, hl⟩ | ⟨hd, hl⟩)
          · left
            refine ⟨hd, ?_⟩
            cases hll : lo with
            | none => have := hLO2 hll; omega
            | some l => rw [hll] at hl; simp only [Option.getD_some] at hl; rw [hl]
          · right
            refine ⟨hd, ?_⟩
            cases hhh : hi with
            | none => have := hHI2 hhh; omega
            | some y => rw [hhh] at hl; simp only [Option.getD_some] at hl; rw [hl]
    · intro kk hw
      exact ((hSpec hbm kk).mp hw).2.symm
    · intro hno
      obtain ⟨kk, he, _⟩ := hP2 hbm
      exact absurd he (hno kk)

/-- **Corollary (no winner or tie dropped).** Every eligible ticket at minimal distance from the
    target, including every tie, is a winner of the result `pickWinners` (with the early stop)
    computes. -/
theorem pickWinners_keeps_every_winner {p : Pool} {t mh : Nat} (h : p.WF t mh) {r : Result}
    (hr : pickWinners p t = .ok r) : ∀ k, p.SpecWinner t k → r.IsWinner p k := by
  obtain ⟨r', hr', hiff, _⟩ := pickWinners_correct h
  rw [hr] at hr'
  cases hr'
  exact fun k hk => (hiff k).mpr hk

/-- **Corollary (late tickets never win).** Every winner exists and was bought before the target. -/
theorem pickWinners_late_never_wins {p : Pool} {t mh : Nat} (h : p.WF t mh) {r : Result}
    (hr : pickWinners p t = .ok r) : ∀ k, r.IsWinner p k → p.Exists k ∧ p.boughtTime k < t := by
  obtain ⟨r', hr', hiff, _⟩ := pickWinners_correct h
  rw [hr] at hr'
  cases hr'
  exact fun k hk => ((hiff k).mp hk).1

end MomentPool
