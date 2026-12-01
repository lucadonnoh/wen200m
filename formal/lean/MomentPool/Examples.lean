/-
  Examples.lean — the model on concrete inputs, checked by the kernel (`rfl`), as a sanity check
  that the model computes what the contract does and that the hypotheses are not vacuous.
  Slots are 12 s from genesis 0; `deadline` = 10,005 (off the slot grid).
-/
import MomentPool.Reachable

namespace MomentPool

set_option maxRecDepth 200000

/-- A pool with slot tickets `(slot, boughtAt)` and "not before" tickets bought at `laters`. -/
def mkPool (slots : List (Nat × Nat)) (laters : List Nat) (lastSlot : Nat := 833) : Pool where
  genesis := 0
  slotSeconds := 12
  deadline := 10005
  firstSlot := 0
  lastSlot := lastSlot
  bm := slots.foldl (fun bm sb => markTaken bm sb.1) Bitmap.empty
  bought := fun x => slots.any (fun sb => sb.1 == x)
  slotAt := fun x => ((slots.find? (fun sb => sb.1 == x)).map Prod.snd).getD 0
  laterSold := laters.length
  laterAt := fun i => laters.getD (i - 1) 0

/-- `[bestDistance, belowWins, winningSlotBelow, aboveWins, winningSlotAbove, laterWins,
    laterCounted, winnerCount]` (booleans as 0/1), or `[]` if out of fuel. -/
def summary : Fueled Result → List Nat
  | .ok r => [r.bestDistance, r.belowWins.toNat, r.winningSlotBelow, r.aboveWins.toNat,
      r.winningSlotAbove, r.laterWins.toNat, r.laterCounted, r.winnerCount]
  | .outOfFuel => []

/-- Closest slot above wins: t = 1242 (slot 103.5); slot 100 is 42 s away, slot 105 is 18 s. -/
example : summary (pickWinners (mkPool [(100, 50), (105, 50), (200, 50)] []) 1242) =
    [18, 0, 0, 1, 105, 0, 0, 1] := rfl

/-- A tie: slots 100 and 106 are both 36 s from t = 1236; both win, `winnerCount = 2`. -/
example : summary (pickWinners (mkPool [(100, 50), (106, 50)] []) 1236) =
    [36, 1, 100, 1, 106, 0, 0, 2] := rfl

/-- Early stop: t = 1206; slot 100 (in time) is 6 s away; late slot 101 (bought at t) is also
    6 s away, so the walk stops there and never reaches in-time slot 103 (30 s). Slot 100 wins. -/
example : summary (pickWinners (mkPool [(100, 50), (101, 1206), (102, 1206), (103, 50)] []) 1206) =
    [6, 1, 100, 0, 0, 0, 0, 1] := rfl

/-- Walking past late slots: t = 1206, no in-time slot below; late slots 101 and 102 are skipped
    and in-time slot 103 (30 s) wins. -/
example : summary (pickWinners (mkPool [(101, 1206), (102, 1206), (103, 50)] []) 1206) =
    [30, 0, 0, 1, 103, 0, 0, 1] := rfl

/-- No crossing: t = deadline. The three "not before" tickets bought in time share the pot. -/
example : summary (pickWinners (mkPool [(100, 50), (833, 50)] [10, 20, 30]) 10005) =
    [0, 0, 0, 0, 0, 1, 3, 3] := rfl

/-- Only the "not before" tickets bought before t count: two of three were bought before t = 9000
    (binary search); they are 1005 s away and beat slot 100. -/
example : summary (pickWinners (mkPool [(100, 50)] [10, 20, 9500]) 9000) =
    [1005, 0, 0, 0, 0, 1, 2, 2] := rfl

/-- Everything late: nobody wins, `winnerCount = 0` (seeds refundable). -/
example : summary (pickWinners (mkPool [(101, 1206)] [1300]) 1206) =
    [MAX, 0, 0, 0, 0, 0, 0, 0] := rfl

/-- Across 256-slot words and 65,536-slot groups: slots 3 and 70,000 around t = 12 · 40,000;
    slot 70,000 (group 1) is 360,000 s away, slot 3 is 479,964 s away. -/
example : summary (pickWinners (mkPool [(3, 1), (70000, 1)] [] 100000) 480000) =
    [360000, 0, 0, 1, 70000, 0, 0, 1] := by decide +kernel

/-- Non-vacuity: a reachable state with a ticket (so `Pool.WF` holds for a non-empty pool). -/
def exampleConfig : Config where
  genesis := 0
  slotSeconds := 12
  startTime := 1
  deadline := 10005
  minHorizon := 100
  slotSeconds_pos := by decide
  genesis_le_start := by decide
  start_before_deadline := by decide
  minHorizon_pos := by decide
  startTime_pos := by decide
  deadline_lt := by decide

example : ∃ σ, Reachable exampleConfig σ ∧ σ.bought 100 = true :=
  ⟨_, .step (.init 0) (.buySlot _ 50 100 (by decide) rfl (by decide) (by decide) (by decide)
      (by decide) rfl), rfl⟩

end MomentPool
