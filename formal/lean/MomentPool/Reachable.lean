/-
  Reachable.lean — discharging the assumptions of Theorem 4.

  `pickWinners_correct` assumes `Pool.WF`: facts about the contract's state at finalization.
  Here the state-changing operations that touch that state are modelled as a transition
  relation (`Step`), and `WF` is proven for every reachable state at the target that
  `finalize()` picks. Operations that don't touch this state (transfers, seeds, claims, …) are
  `Step.other`. The relation is deliberately more permissive than the contract (it omits some
  of the contract's checks: `finalized`, the proof window, gas, payment, header verification),
  which only strengthens the result.
-/
import MomentPool.Correctness

namespace MomentPool

set_option maxRecDepth 20000

/-- Immutables, with the constructor checks (lines 167-193) that the proof needs. -/
structure Config where
  genesis : Nat
  slotSeconds : Nat
  startTime : Nat
  deadline : Nat
  minHorizon : Nat
  /-- `c.slotSeconds == 0` reverts (line 168) -/
  slotSeconds_pos : 0 < slotSeconds
  /-- `c.genesisTime > c.startTime` reverts (line 170) -/
  genesis_le_start : genesis ≤ startTime
  /-- `c.deadline <= c.startTime + c.minHorizon` reverts (line 170) -/
  start_before_deadline : startTime + minHorizon < deadline
  /-- `c.minHorizon < FINALIZATION_DELAY` reverts (line 172) -/
  minHorizon_pos : 0 < minHorizon
  /-- Not checked by the constructor, but true of any real start time; `crossingTime == 0`
      means "no proof yet", so a proof at time 0 would be ambiguous. -/
  startTime_pos : 0 < startTime
  /-- `deadline` is a `uint64` -/
  deadline_lt : deadline < MAX

/-- `_firstSlot` (line 188). -/
def Config.firstSlot (c : Config) : Nat := (c.startTime - c.genesis) / c.slotSeconds

/-- `_lastSlot` (line 189). -/
def Config.lastSlot (c : Config) : Nat :=
  (c.deadline - c.genesis + c.slotSeconds - 1) / c.slotSeconds - 1

def Config.slotTime (c : Config) (x : Nat) : Nat := c.genesis + x * c.slotSeconds

/-- The mutable state that `_pickWinners` depends on. -/
structure State where
  bm : Bitmap
  bought : Nat → Bool
  slotAt : Nat → Nat
  laterSold : Nat
  laterAt : Nat → Nat
  /-- `crossingTime` (0 = none) -/
  crossing : Nat
  /-- `block.timestamp` of the latest transaction: time never goes backwards -/
  now : Nat

def State.init (now : Nat) : State :=
  ⟨Bitmap.empty, fun _ => false, fun _ => 0, 0, fun _ => 0, 0, now⟩

def updB (f : Nat → Bool) (k : Nat) (v : Bool) : Nat → Bool := fun j => if j = k then v else f j

inductive Step (c : Config) : State → State → Prop
  /-- `buy` / `buyMany` → `_buySlot` (lines 231-290), behind `salesOpen()` (214-217). -/
  | buySlot (σ : State) (now slot : Nat) :
      σ.now ≤ now → σ.crossing = 0 → c.startTime ≤ now → now + c.minHorizon ≤ c.deadline →
      now + c.minHorizon ≤ c.slotTime slot → c.slotTime slot < c.deadline → σ.bought slot = false →
      Step c σ { σ with bm := markTaken σ.bm slot, bought := updB σ.bought slot true,
                        slotAt := update σ.slotAt slot now, now := now }
  /-- `buyLater` (lines 259-268). -/
  | buyLater (σ : State) (now : Nat) :
      σ.now ≤ now → σ.crossing = 0 → c.startTime ≤ now → now + c.minHorizon ≤ c.deadline →
      Step c σ { σ with laterSold := σ.laterSold + 1,
                        laterAt := update σ.laterAt (σ.laterSold + 1) now, now := now }
  /-- `proveCrossing` / `proveCrossingNow` → `_recordCrossing` (lines 332-349). -/
  | prove (σ : State) (now ts : Nat) :
      σ.now ≤ now → c.startTime ≤ ts → ts < c.deadline → (σ.crossing = 0 ∨ ts < σ.crossing) →
      Step c σ { σ with crossing := ts, now := now }
  /-- One id of `voidLate` (lines 364-376) that reaches `_clearTaken`. -/
  | voidLate (σ : State) (now x : Nat) :
      σ.now ≤ now → σ.crossing ≠ 0 → σ.bought x = true → σ.crossing ≤ σ.slotAt x →
      marked σ.bm x = true →
      Step c σ { σ with bm := clearTaken σ.bm x, now := now }
  /-- Everything else leaves this state unchanged. -/
  | other (σ : State) (now : Nat) : σ.now ≤ now → Step c σ { σ with now := now }

inductive Reachable (c : Config) : State → Prop
  | init (now : Nat) : Reachable c (State.init now)
  | step {σ σ' : State} : Reachable c σ → Step c σ σ' → Reachable c σ'

/-- The state invariant. -/
structure StateInv (c : Config) (σ : State) : Prop where
  inv : Inv σ.bm
  marked_bought : ∀ x, marked σ.bm x = true → σ.bought x = true
  horizon : ∀ x, σ.bought x = true → σ.slotAt x + c.minHorizon ≤ c.slotTime x
  guess_lt : ∀ x, σ.bought x = true → c.slotTime x < c.deadline
  after_start : ∀ x, σ.bought x = true → c.startTime ≤ σ.slotAt x
  unmarked_late : ∀ x, σ.bought x = true → marked σ.bm x = false →
    σ.crossing ≠ 0 ∧ σ.crossing ≤ σ.slotAt x
  later_mono : Mono σ.laterAt σ.laterSold
  later_le_now : ∀ i, 1 ≤ i → i ≤ σ.laterSold → σ.laterAt i ≤ σ.now
  later_before : ∀ i, 1 ≤ i → i ≤ σ.laterSold → σ.laterAt i + c.minHorizon ≤ c.deadline
  crossing_range : σ.crossing ≠ 0 → c.startTime ≤ σ.crossing ∧ σ.crossing < c.deadline

theorem marked_empty (x : Nat) : marked Bitmap.empty x = false := by
  simp [marked, Bitmap.empty]

theorem stateInv_init (c : Config) (now : Nat) : StateInv c (State.init now) := by
  refine ⟨inv_empty, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_, ?_⟩ <;> simp [State.init, marked_empty, Mono]
  all_goals omega

theorem stateInv_step {c : Config} {σ σ' : State} (h : StateInv c σ) (hs : Step c σ σ') :
    StateInv c σ' := by
  cases hs with
  | buySlot now slot hnow hcross hstart hopen hguess hdl hfree =>
    refine ⟨markTaken_inv h.inv slot, ?_, ?_, ?_, ?_, ?_, h.later_mono, ?_, h.later_before,
      h.crossing_range⟩
    · intro x hx
      simp only [marked_markTaken, Bool.or_eq_true, decide_eq_true_eq] at hx
      simp only [updB]
      by_cases hxs : x = slot
      · simp [hxs]
      · simp only [hxs, ↓reduceIte]
        exact h.marked_bought x (hx.resolve_right hxs)
    · intro x hx
      simp only [updB, update] at hx ⊢
      by_cases hxs : x = slot
      · simp only [hxs, ↓reduceIte]; exact hguess
      · simp only [hxs, ↓reduceIte] at hx ⊢; exact h.horizon x hx
    · intro x hx
      simp only [updB] at hx
      by_cases hxs : x = slot
      · rw [hxs]; exact hdl
      · simp only [hxs, ↓reduceIte] at hx; exact h.guess_lt x hx
    · intro x hx
      simp only [updB, update] at hx ⊢
      by_cases hxs : x = slot
      · simp only [hxs, ↓reduceIte]; exact hstart
      · simp only [hxs, ↓reduceIte] at hx ⊢; exact h.after_start x hx
    · intro x hx hm
      simp only [marked_markTaken, Bool.or_eq_false_iff, decide_eq_false_iff_not] at hm
      simp only [updB, update] at hx ⊢
      simp only [hm.2, ↓reduceIte] at hx ⊢
      exact h.unmarked_late x hx hm.1
    · intro i h1 h2
      exact Nat.le_trans (h.later_le_now i h1 h2) hnow
  | buyLater now hnow hcross hstart hopen =>
    refine ⟨h.inv, h.marked_bought, h.horizon, h.guess_lt, h.after_start, h.unmarked_late, ?_, ?_,
      ?_, h.crossing_range⟩
    · intro i j h1 h2 h3
      dsimp only at h3 ⊢
      simp only [update]
      by_cases hj : j = σ.laterSold + 1
      · by_cases hi : i = σ.laterSold + 1
        · simp [hi, hj]
        · simp only [hi, hj, ↓reduceIte]
          exact Nat.le_trans (h.later_le_now i h1 (by omega)) hnow
      · have hi : i ≠ σ.laterSold + 1 := by omega
        simp only [hi, hj, ↓reduceIte]
        exact h.later_mono i j h1 h2 (by omega)
    · intro i h1 h2
      dsimp only at h2 ⊢
      simp only [update]
      by_cases hi : i = σ.laterSold + 1
      · simp [hi]
      · simp only [hi, ↓reduceIte]
        exact Nat.le_trans (h.later_le_now i h1 (by omega)) hnow
    · intro i h1 h2
      dsimp only at h2 ⊢
      simp only [update]
      by_cases hi : i = σ.laterSold + 1
      · simp only [hi, ↓reduceIte]; exact hopen
      · simp only [hi, ↓reduceIte]
        exact h.later_before i h1 (by omega)
  | prove now ts hnow hts hdl hearlier =>
    refine ⟨h.inv, h.marked_bought, h.horizon, h.guess_lt, h.after_start, ?_, h.later_mono, ?_,
      h.later_before, ?_⟩
    · intro x hx hm
      dsimp only at *
      have := c.startTime_pos
      refine ⟨by omega, ?_⟩
      rcases hearlier with h0 | hlt
      · exact absurd h0 (h.unmarked_late x hx hm).1
      · have := (h.unmarked_late x hx hm).2; omega
    · intro i h1 h2
      exact Nat.le_trans (h.later_le_now i h1 h2) hnow
    · intro _; exact ⟨hts, hdl⟩
  | voidLate now x hnow hcross hb hlate hm =>
    refine ⟨clearTaken_inv h.inv x, ?_, h.horizon, h.guess_lt, h.after_start, ?_, h.later_mono,
      ?_, h.later_before, h.crossing_range⟩
    · intro y hy
      simp only [marked_clearTaken, Bool.and_eq_true] at hy
      exact h.marked_bought y hy.1
    · intro y hy hmy
      simp only [marked_clearTaken, Bool.and_eq_false_iff, Bool.not_eq_false',
        decide_eq_true_eq] at hmy
      by_cases hyx : y = x
      · rw [hyx]; exact ⟨hcross, hlate⟩
      · rcases hmy with hmy | hmy
        · exact h.unmarked_late y hy hmy
        · exact absurd hmy hyx
    · intro i h1 h2
      exact Nat.le_trans (h.later_le_now i h1 h2) hnow
  | other now hnow =>
    refine ⟨h.inv, h.marked_bought, h.horizon, h.guess_lt, h.after_start, h.unmarked_late,
      h.later_mono, ?_, h.later_before, h.crossing_range⟩
    intro i h1 h2
    exact Nat.le_trans (h.later_le_now i h1 h2) hnow

theorem Reachable.stateInv {c : Config} {σ : State} (h : Reachable c σ) : StateInv c σ := by
  induction h with
  | init now => exact stateInv_init c now
  | step _ hs ih => exact stateInv_step ih hs

/-- A slot that passes `_buySlot`'s checks lies in `[_firstSlot, _lastSlot]`. -/
theorem slot_in_range (c : Config) {x : Nat} (hstart : c.startTime ≤ c.slotTime x)
    (hdl : c.slotTime x < c.deadline) : c.firstSlot ≤ x ∧ x ≤ c.lastSlot := by
  have hS := c.slotSeconds_pos
  have hG := c.genesis_le_start
  unfold Config.slotTime at hstart hdl
  constructor
  · unfold Config.firstSlot
    apply Nat.le_of_lt_succ
    rw [Nat.div_lt_iff_lt_mul hS, Nat.succ_mul]
    omega
  · unfold Config.lastSlot
    have : x + 1 ≤ (c.deadline - c.genesis + c.slotSeconds - 1) / c.slotSeconds := by
      rw [Nat.le_div_iff_mul_le hS, Nat.succ_mul]
      omega
    omega

/-- The target `finalize()` picks (lines 394-400). -/
def State.target (c : Config) (σ : State) : Nat := if σ.crossing ≠ 0 then σ.crossing else c.deadline

/-- The view of the state that `_pickWinners` reads. -/
def State.pool (c : Config) (σ : State) : Pool :=
  ⟨c.genesis, c.slotSeconds, c.deadline, c.firstSlot, c.lastSlot, σ.bm, σ.bought, σ.slotAt,
    σ.laterSold, σ.laterAt⟩

/-- Every state satisfying the invariant meets `Pool.WF` at the finalization target. -/
theorem StateInv.wf {c : Config} {σ : State} (h : StateInv c σ) :
    (σ.pool c).WF (σ.target c) c.minHorizon := by
  refine ⟨c.slotSeconds_pos, h.inv, ?_, h.marked_bought, ?_, c.minHorizon_pos, h.horizon,
    h.guess_lt, h.later_mono, ?_, ?_, c.deadline_lt⟩
  · intro x hx
    have hb := h.marked_bought x hx
    have := h.horizon x hb
    have := h.after_start x hb
    exact slot_in_range c (by omega)
      (h.guess_lt x hb)
  · intro x hb hlt
    cases hm : marked σ.bm x
    · obtain ⟨hc, hle⟩ := h.unmarked_late x hb hm
      simp only [State.pool, State.target, hc, ne_eq, not_false_eq_true, ↓reduceIte] at hlt
      omega
    · exact hm
  · simp only [State.pool, State.target]
    have := c.genesis_le_start
    split
    · rename_i hc; have := (h.crossing_range hc).1; omega
    · have := c.start_before_deadline; omega
  · simp only [State.pool, State.target]
    split
    · rename_i hc; have := (h.crossing_range hc).2; omega
    · exact Nat.le_refl _

/-- `isLate(tokenId)` (lines 353-355): `crossingTime != 0 && _exists(tokenId) &&
    _getExtraData(tokenId) >= crossingTime`. -/
def State.IsLate (c : Config) (σ : State) (k : Ticket) : Prop :=
  σ.crossing ≠ 0 ∧ (σ.pool c).Exists k ∧ σ.crossing ≤ (σ.pool c).boughtTime k

/-- The spec's eligibility is the contract's own notion: a ticket can win iff it exists and is
    not `isLate`. In particular, without a proof (target = deadline) every ticket is eligible. -/
theorem eligible_iff_not_late {c : Config} {σ : State} (h : StateInv c σ) (k : Ticket) :
    (σ.pool c).Eligible (σ.target c) k ↔ (σ.pool c).Exists k ∧ ¬ σ.IsLate c k := by
  unfold Pool.Eligible State.IsLate State.target
  by_cases hc : σ.crossing = 0
  · simp only [hc, ne_eq, not_true_eq_false, ↓reduceIte, false_and, not_false_eq_true, and_true]
    constructor
    · exact fun he => he.1
    · intro he
      refine ⟨he, ?_⟩
      have := c.minHorizon_pos
      cases k with
      | slot x =>
        have := h.horizon x he
        have := h.guess_lt x he
        show σ.slotAt x < c.deadline
        unfold Config.slotTime at *
        omega
      | later i =>
        have := h.later_before i he.1 he.2
        show σ.laterAt i < c.deadline
        omega
  · simp only [hc, ne_eq, not_false_eq_true, ↓reduceIte, true_and]
    constructor
    · rintro ⟨he, hlt⟩
      exact ⟨he, fun ⟨_, hle⟩ => by omega⟩
    · rintro ⟨he, hn⟩
      exact ⟨he, Nat.lt_of_not_le fun hle => hn ⟨he, hle⟩⟩

/-- **End-to-end (Theorems 1–5 combined).** In every reachable state, the winner search that
    `finalize()` runs is exact: it terminates within its fuel, its winners are exactly the argmin
    set of in-time tickets (ties included), `winnerCount` is that set's size, and if no ticket
    can win nobody does. -/
theorem reachable_pickWinners_correct {c : Config} {σ : State} (h : Reachable c σ) :
    ∃ r, pickWinners (σ.pool c) (σ.target c) = .ok r ∧
      (∀ k, r.IsWinner (σ.pool c) k ↔ (σ.pool c).SpecWinner (σ.target c) k) ∧
      r.winnerCount = (σ.pool c).specWinnerCount (σ.target c) ∧
      (∀ k, (σ.pool c).SpecWinner (σ.target c) k → r.bestDistance = (σ.pool c).dist (σ.target c) k) ∧
      ((∀ k, ¬ (σ.pool c).Eligible (σ.target c) k) → r.winnerCount = 0 ∧ r.bestDistance = MAX) :=
  pickWinners_correct h.stateInv.wf

end MomentPool
