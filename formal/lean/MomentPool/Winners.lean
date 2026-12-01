/-
  Winners.lean — `_pickWinners(t)` (MomentPool.sol:406-451) and `isWinner` (527-532).

  Theorem 4: `pickWinners` (with the early stop on late slots) selects exactly the argmin set
  of eligible tickets (in-time tickets at minimal distance from the target, ties included), and
  `winnerCount` is that set's size. Theorem 5: late slots only lie above the target.
-/
import MomentPool.BinarySearch

namespace MomentPool

set_option maxRecDepth 20000

/-! ### The model -/

/-- The part of the contract's configuration and state that `_pickWinners` reads. -/
structure Pool where
  /-- `genesisTime` -/
  genesis : Nat
  /-- `slotSeconds` -/
  slotSeconds : Nat
  /-- `deadline`: also the guess of every "not before" ticket -/
  deadline : Nat
  /-- `_firstSlot` -/
  firstSlot : Nat
  /-- `_lastSlot` -/
  lastSlot : Nat
  /-- `_slotBits`, `_wordBits` -/
  bm : Bitmap
  /-- `_exists(slot)` for slot token ids (`< LATER_BASE`) -/
  bought : Nat → Bool
  /-- `_getExtraData(slot)`: when a slot was bought -/
  slotAt : Nat → Nat
  /-- `laterSold` -/
  laterSold : Nat
  /-- `_getExtraData(LATER_BASE + i)`: when "not before" ticket `i` was bought -/
  laterAt : Nat → Nat

/-- `slotTime(slot)` (line 220-222). -/
def Pool.slotTime (p : Pool) (x : Nat) : Nat := p.genesis + x * p.slotSeconds

/-- The `while (hasHi && _getExtraData(hi) >= t)` loop (lines 422-428), with fuel.
    `cur` is `(hasHi, hi)`. -/
def walkUp (p : Pool) (t bound : Nat) : Nat → Option Nat → Fueled (Option Nat)
  | 0, _ => .outOfFuel
  | _ + 1, none => .ok none
  | fuel + 1, some hi =>
    if p.slotAt hi ≥ t then
      if p.slotTime hi - t ≥ bound then .ok none
      else
        match takenAtOrAfter p.bm p.lastSlot (hi + 1) with
        | .outOfFuel => .outOfFuel
        | .ok next => walkUp p t bound fuel next
    else .ok (some hi)

/-- The storage written by `_pickWinners` (defaults: the initial storage values). -/
structure Result where
  bestDistance : Nat := MAX
  winningSlotBelow : Nat := 0
  winningSlotAbove : Nat := 0
  belowWins : Bool := false
  aboveWins : Bool := false
  laterWins : Bool := false
  laterCounted : Nat := 0
  winnerCount : Nat := 0

/-- Lines 433-450: record everyone at distance `best`. -/
def settle (lo hi : Option Nat) (laterLive dLo dHi dLater best : Nat) : Result where
  bestDistance := best
  belowWins := decide (dLo = best)
  winningSlotBelow := if dLo = best then lo.getD 0 else 0
  aboveWins := decide (dHi = best)
  winningSlotAbove := if dHi = best then hi.getD 0 else 0
  laterWins := decide (dLater = best)
  laterCounted := if dLater = best then laterLive else 0
  winnerCount := (if dLo = best then 1 else 0) + (if dHi = best then 1 else 0) +
    (if dLater = best then laterLive else 0)

/-- `hasX ? f(x) : none` (lines 412, 429). -/
def orNone (f : Nat → Nat) : Option Nat → Nat
  | some x => f x
  | none => MAX

/-- `a < b ? a : b` (lines 415, 430). -/
def minSol (a b : Nat) : Nat := if a < b then a else b

/-- `_pickWinners(t)` (lines 408-451). The walk gets fuel `lastSlot - s + 1`: it visits each
    marked slot in `(s, lastSlot]` at most once. -/
def pickWinners (p : Pool) (t : Nat) : Fueled Result :=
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
        match walkUp p t bound (p.lastSlot - s + 1) hi0 with
        | .outOfFuel => .outOfFuel
        | .ok hi =>
          let dHi := orNone (fun hi => p.slotTime hi - t) hi
          let best := minSol dHi bound
          if best = none' then .ok {}
          else .ok (settle lo hi laterLive dLo dHi dLater best)

/-- A ticket: a slot, or "not before" ticket number `i` (token id `LATER_BASE + i`). -/
inductive Ticket where
  | slot (x : Nat)
  | later (i : Nat)

/-- `_exists(tokenId)`. -/
def Pool.Exists (p : Pool) : Ticket → Prop
  | .slot x => p.bought x = true
  | .later i => 1 ≤ i ∧ i ≤ p.laterSold

/-- `isWinner(tokenId)` after finalization (lines 528-532). -/
def Result.IsWinner (r : Result) (p : Pool) : Ticket → Prop
  | .slot x => p.bought x = true ∧
      ((r.belowWins = true ∧ x = r.winningSlotBelow) ∨ (r.aboveWins = true ∧ x = r.winningSlotAbove))
  | .later i => (1 ≤ i ∧ i ≤ p.laterSold) ∧ r.laterWins = true ∧ i ≤ r.laterCounted

/-! ### The abstract specification -/

/-- A ticket's guess (`guessOf`, line 514-517). -/
def Pool.guess (p : Pool) : Ticket → Nat
  | .slot x => p.slotTime x
  | .later _ => p.deadline

/-- When a ticket was bought. -/
def Pool.boughtTime (p : Pool) : Ticket → Nat
  | .slot x => p.slotAt x
  | .later i => p.laterAt i

/-- `|a - b|`. -/
def absDiff (a b : Nat) : Nat := if a ≤ b then b - a else a - b

/-- Seconds between a ticket's guess and the target (`distance`, lines 520-525). -/
def Pool.dist (p : Pool) (t : Nat) (k : Ticket) : Nat := absDiff (p.guess k) t

/-- A ticket can win iff it exists and was bought before the target. -/
def Pool.Eligible (p : Pool) (t : Nat) (k : Ticket) : Prop := p.Exists k ∧ p.boughtTime k < t

/-- **Specification**: the winners are the argmin of the distance over eligible tickets. -/
def Pool.SpecWinner (p : Pool) (t : Nat) (k : Ticket) : Prop :=
  p.Eligible t k ∧ ∀ k', p.Eligible t k' → p.dist t k ≤ p.dist t k'

open Classical in
/-- The size of the spec's winner set: winning slots (all at most `lastSlot`) plus winning
    "not before" tickets (ids `1..laterSold`). -/
noncomputable def Pool.specWinnerCount (p : Pool) (t : Nat) : Nat :=
  countBelow (fun x => decide (p.SpecWinner t (.slot x))) (p.lastSlot + 1) +
    countBelow (fun i => decide (p.SpecWinner t (.later (i + 1)))) p.laterSold

/-- What the contract guarantees about its state when `_pickWinners(t)` runs (see README). -/
structure Pool.WF (p : Pool) (t minHorizon : Nat) : Prop where
  slotSeconds_pos : 0 < p.slotSeconds
  inv : Inv p.bm
  /-- every marked slot is a bought slot in `[firstSlot, lastSlot]` -/
  range : ∀ x, marked p.bm x = true → p.firstSlot ≤ x ∧ x ≤ p.lastSlot
  marked_bought : ∀ x, marked p.bm x = true → p.bought x = true
  /-- only late slots are ever unmarked (`voidLate` checks lateness) -/
  inTime_marked : ∀ x, p.bought x = true → p.slotAt x < t → marked p.bm x = true
  /-- `_buySlot`: `guess >= block.timestamp + minHorizon`, constructor: `minHorizon >= 24h` -/
  minHorizon_pos : 0 < minHorizon
  horizon : ∀ x, p.bought x = true → p.slotAt x + minHorizon ≤ p.slotTime x
  /-- `_buySlot`: `guess < deadline` -/
  guess_lt : ∀ x, p.bought x = true → p.slotTime x < p.deadline
  /-- "not before" ids are issued in purchase order -/
  later_mono : Mono p.laterAt p.laterSold
  /-- `t >= startTime >= genesisTime`, and `t <= deadline` -/
  genesis_le : p.genesis ≤ t
  le_deadline : t ≤ p.deadline
  /-- real timestamps are far below the `none` sentinel (`type(uint256).max`) -/
  deadline_lt : p.deadline < MAX

/-! ### Theorem 5: late slots only lie above the target -/

/-- **Theorem 5 (time form).** A ticket bought at or after `t` whose guess is at least
    `minHorizon > 0` after its purchase guesses strictly after `t`. -/
theorem late_guess_above {bought guess t minHorizon : Nat} (hpos : 0 < minHorizon)
    (hguess : bought + minHorizon ≤ guess) (hlate : t ≤ bought) : t < guess := by
  omega

theorem slot_le_iff {p : Pool} {t : Nat} (hS : 0 < p.slotSeconds) (hG : p.genesis ≤ t) (x : Nat) :
    x ≤ (t - p.genesis) / p.slotSeconds ↔ p.slotTime x ≤ t := by
  rw [Nat.le_div_iff_mul_le hS]
  unfold Pool.slotTime
  omega

theorem slotTime_lt {p : Pool} (hS : 0 < p.slotSeconds) {x y : Nat} (h : x < y) :
    p.slotTime x < p.slotTime y := by
  unfold Pool.slotTime
  have := Nat.mul_lt_mul_of_pos_right h hS
  omega

/-- **Theorem 5 (slot form).** A late bought slot lies strictly above `s`, the last slot at or
    before the target. So every marked slot at or below `s` was bought in time. -/
theorem late_slot_above {p : Pool} {t mh : Nat} (h : p.WF t mh) {x : Nat} (hb : p.bought x = true)
    (hlate : t ≤ p.slotAt x) : (t - p.genesis) / p.slotSeconds < x := by
  apply Nat.lt_of_not_le
  rw [slot_le_iff h.slotSeconds_pos h.genesis_le]
  have := late_guess_above h.minHorizon_pos (h.horizon x hb) hlate
  omega

/-! ### The walk past late slots -/

/-- In-time marked slots above `s`: the candidates on the upper side. -/
def Pool.InTimeAbove (p : Pool) (t s y : Nat) : Prop :=
  marked p.bm y = true ∧ s < y ∧ p.slotAt y < t

/-- What the walk returns: the least in-time marked slot above `s`, or `none`, in which case
    every in-time marked slot above `s` is strictly farther than `bound`. -/
def WalkSpec (p : Pool) (t s bound : Nat) : Option Nat → Prop
  | some h => p.InTimeAbove t s h ∧ ∀ y, p.InTimeAbove t s y → h ≤ y
  | none => ∀ y, p.InTimeAbove t s y → bound < p.slotTime y - t

/-- The walk (including its early stop) is correct, and fuel `lastSlot + 1 - x + 1` suffices,
    where every marked slot in `(s, x)` is late and `cur` is the least marked slot `≥ x`. -/
theorem walkUp_spec {p : Pool} {t mh : Nat} (h : p.WF t mh) (bound : Nat) :
    ∀ fuel cur x, (t - p.genesis) / p.slotSeconds < x → SpecAfter (marked p.bm) x cur →
      (∀ y, marked p.bm y = true → (t - p.genesis) / p.slotSeconds < y → y < x → t ≤ p.slotAt y) →
      p.lastSlot + 1 - x < fuel →
      ∃ r, walkUp p t bound fuel cur = .ok r ∧
        WalkSpec p t ((t - p.genesis) / p.slotSeconds) bound r := by
  have hS := h.slotSeconds_pos
  have hG := h.genesis_le
  -- every slot above `s` has its guess strictly after `t`
  have habove : ∀ y, (t - p.genesis) / p.slotSeconds < y → t < p.slotTime y := by
    intro y hy
    apply Nat.lt_of_not_le
    rw [← slot_le_iff hS hG]
    omega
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
      simp only [walkUp]
      by_cases hl : p.slotAt hi ≥ t
      · simp only [hl, ↓reduceIte]
        by_cases hb : p.slotTime hi - t ≥ bound
        · simp only [hb, ↓reduceIte]
          refine ⟨none, rfl, ?_⟩
          intro y ⟨hym, hys, hyt⟩
          have hxy : x ≤ y := by
            apply Nat.le_of_not_lt
            intro hyx
            have := hlate y hym hys hyx
            omega
          have hhiy : hi < y := by
            have := hleast y hym hxy
            apply Nat.lt_of_le_of_ne this
            intro he; subst he; omega
          have := slotTime_lt (p := p) hS hhiy
          have := habove y hys
          omega
        · simp only [hb, ↓reduceIte]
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

end MomentPool
