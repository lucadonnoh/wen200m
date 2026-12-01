------------------------------ MODULE MomentPool ------------------------------
(***************************************************************************)
(* Lifecycle and timing model of src/MomentPool.sol ("wen 200M?") at      *)
(* commit 1082611.                                                         *)
(*                                                                         *)
(* Time is abstract: integers on a slot grid (SLOT units per beacon slot,  *)
(* GENESIS = slot 0). Every block timestamp is on the grid; the deadline   *)
(* is off it, exactly like the constructor requires. One Tick is one slot  *)
(* (one possible block). Each action below is one successful call; a call  *)
(* that would revert is simply not enabled. Comments name the Solidity     *)
(* function and the revert each guard stands for.                          *)
(***************************************************************************)
EXTENDS Integers, FiniteSets, TLC

CONSTANTS
    Actors,      \* buyers / owners / seeders / claimers (model values)
    Operator,    \* an address every owner approved with setApprovalForAll (a marketplace such as Seaport)
    Nobody,      \* owner of a token that does not exist
    GENESIS,     \* genesisTime
    SLOT,        \* slotSeconds
    START,       \* startTime
    DEADLINE,    \* deadline (also the guess of every "not before" ticket)
    MINH,        \* minHorizon
    FIN,         \* FINALIZATION_DELAY (24h)
    NOPROOF,     \* NO_PROOF_DELAY (30h)
    WMIN,        \* shortest time the EIP-2935 window (8191 blocks) can span: 8191 slots, no empty slot (~27.3h)
    MaxTickets,  \* model bound: tickets sold in total
    MaxLater,    \* model bound: "not before" tickets sold
    MaxSeeds,    \* model bound: number of seed() calls (1 wei each)
    MaxForced,   \* model bound: number of forced-ETH deposits (SELFDESTRUCT / coinbase, 1 wei each)
    MaxQual,     \* model bound: usable qualifying blocks (gasLimit >= threshold, see UsefulQual) at once
    PriceStep,   \* price() is 1 wei before this time and 2 wei from it (it only rises)
    WithTransfers, \* FALSE turns transfers off, for runs that focus on money and winners
    Mutant       \* "none" for the contract as written; other values are deliberate model mutants

(* Constructor checks (MomentPool.constructor) plus facts about mainnet. *)
ASSUME /\ SLOT > 0 /\ GENESIS <= START
       /\ (START - GENESIS) % SLOT = 0                 \* deployed in a block: startTime is on the grid
       /\ DEADLINE > START + MINH                      \* BadConfig: deadline <= startTime + minHorizon
       /\ Mutant = "shortHorizon" \/ MINH >= FIN        \* BadConfig: minHorizon < FINALIZATION_DELAY
       /\ Mutant = "deadlineOnGrid" \/ (DEADLINE - GENESIS) % SLOT # 0   \* BadConfig: deadline on the slot grid
       /\ FIN < WMIN /\ WMIN < NOPROOF                  \* 24h < 8191 slots (~27.3h) < 30h
       /\ FIN % SLOT = 0 /\ NOPROOF % SLOT = 0 /\ MINH % SLOT = 0 /\ WMIN % SLOT = 0

NONE == -1          \* crossingTime == 0 ("no proof yet") in Solidity
NOPE == 1000000     \* type(uint256).max: "no such distance" in _pickWinners
LB   == 1000        \* LATER_BASE: ids above it are "not before" tickets (every model slot id is below it)

SlotTime(s) == GENESIS + s * SLOT                     \* slotTime(slot)
GridUpTo(x) == {SlotTime(k) : k \in 0..((x - GENESIS) \div SLOT)}

\* Slot ids the model can name: every slot up to and including the first one at/after the deadline,
\* so the GuessAfterDeadline guard is exercised.
AllSlots == 0..((DEADLINE - GENESIS) \div SLOT + 1)
LaterIds == {LB + i : i \in 1..MaxLater}
Tokens   == AllSlots \cup LaterIds
Callers  == Actors \cup {Operator}

Guess(t) == IF t > LB THEN DEADLINE ELSE SlotTime(t)  \* guessOf(tokenId)

\* The last block time at which a first proof is accepted (block.timestamp < deadline + NO_PROOF_DELAY)
LastFirstProof == SlotTime((DEADLINE + NOPROOF - 1 - GENESIS) \div SLOT)
FirstNoProofFinalize == SlotTime((DEADLINE + NOPROOF - GENESIS + SLOT - 1) \div SLOT)
\* Time stops here: the latest moment finalize() can first become possible.
MaxT == IF LastFirstProof + FIN > FirstNoProofFinalize THEN LastFirstProof + FIN ELSE FirstNoProofFinalize

\* Blocks whose gas limit matters: proofs need START <= timestamp < DEADLINE; we also let the chain
\* have qualifying blocks before START and one just after DEADLINE so those guards are exercised.
QualTimes == GridUpTo(DEADLINE + SLOT)
HistCap   == DEADLINE + 2 * SLOT                       \* every interesting block has left the window

Max(S) == CHOOSE x \in S : \A y \in S : y <= x
Min(S) == CHOOSE x \in S : \A y \in S : x <= y
RECURSIVE SumOver(_, _)
SumOver(f, S) == IF S = {} THEN 0 ELSE LET x == CHOOSE y \in S : TRUE IN f[x] + SumOver(f, S \ {x})

VARIABLES
    \* the chain
    now,         \* block.timestamp of the current block
    qual,        \* timestamps of blocks so far whose gasLimit >= threshold
    histFloor,   \* oldest block time still in the BLOCKHASH / EIP-2935 window
    \* tickets (ERC-721 state and the pool's per-ticket data)
    minted,      \* existing token ids (_exists)
    owner,       \* ownerOf
    boughtAt,    \* _getExtraData: purchase timestamp
    marked,      \* slots whose bitmap bit is set (_slotBits / _wordBits, abstracted to a set)
    laterSold, ticketsSold,
    \* money
    seedOf, balance,
    \* proving and result
    crossing,    \* crossingTime (NONE = 0 in Solidity)
    finalizeAt, finalized, target,
    res,         \* what _pickWinners stores: bestDistance, winningSlotBelow/Above, belowWins, aboveWins,
                 \* laterWins, laterCounted, winnerCount
    payout, claimed,
    \* ghost variables (not in the contract; used only by the properties)
    ticketMoney, seedMoney, forcedMoney, forcedAfterClaim, claimsPaid, claimCount,
    refundsPaid, refunded, refundCount, seededTotal, potAtFirstClaim

chainVars  == <<now, qual, histFloor>>
ticketVars == <<minted, owner, boughtAt, marked, laterSold, ticketsSold>>
moneyVars  == <<seedOf, balance>>
proofVars  == <<crossing, finalizeAt>>
resultVars == <<finalized, target, res, payout, claimed>>
ghostVars  == <<ticketMoney, seedMoney, forcedMoney, forcedAfterClaim, claimsPaid, claimCount,
                refundsPaid, refunded, refundCount, seededTotal, potAtFirstClaim>>
vars == <<chainVars, ticketVars, moneyVars, proofVars, resultVars, ghostVars>>

\* Qualifying blocks that can still be used by some proof: in the window, before the deadline, earlier
\* than the current crossing, and only while a first proof is still accepted. Any other block can never
\* pass ProveCrossing/ProveCrossingNow again (AfterDeadline, NotEarlier, ProofWindowClosed, OutOfWindow).
UsefulQual ==
    {q \in qual : /\ q >= histFloor /\ q < DEADLINE
                  /\ crossing # NONE => q < crossing
                  /\ (crossing = NONE /\ Mutant # "noProofWindow") => now < DEADLINE + NOPROOF}

NoRes == [best |-> NOPE, below |-> 0, belowWins |-> FALSE, above |-> 0, aboveWins |-> FALSE,
          laterWins |-> FALSE, laterCounted |-> 0, winnerCount |-> 0]

-----------------------------------------------------------------------------
(* Views of contract state                                                  *)

Price == IF now < PriceStep THEN 1 ELSE 2              \* price(): only rises

\* salesOpen()
SalesOpen == crossing = NONE /\ ~finalized /\ now >= START /\ now + MINH <= DEADLINE

\* isLate(tokenId)
IsLate(t) == crossing # NONE /\ t \in minted /\ boughtAt[t] >= crossing

\* isWinner(tokenId)
IsWinner(t) ==
    /\ finalized /\ t \in minted
    /\ IF t > LB THEN res.laterWins /\ t - LB <= res.laterCounted
                 ELSE (res.belowWins /\ t = res.below) \/ (res.aboveWins /\ t = res.above)

\* transferable(tokenId)
Transferable(t) ==
    IF finalized THEN IsWinner(t) /\ t \notin claimed
                 ELSE t \in minted /\ crossing = NONE /\ now < DEADLINE

-----------------------------------------------------------------------------
(* _pickWinners, step by step                                               *)

\* _takenAtOrBefore / _takenAtOrAfter: the bitmap walk is abstracted to "latest/earliest marked slot".
TakenAtOrBefore(s) == LET S == {x \in marked : x <= s} IN IF S = {} THEN <<FALSE, 0>> ELSE <<TRUE, Max(S)>>
TakenAtOrAfter(s)  == LET S == {x \in marked : x >= s} IN IF S = {} THEN <<FALSE, 0>> ELSE <<TRUE, Min(S)>>

\* _laterBoughtBefore(t): the binary search, as written (relies on ids being issued in purchase order).
RECURSIVE LaterBS(_, _, _)
LaterBS(t, lo, hi) ==
    IF lo < hi
    THEN LET mid == (lo + hi + 1) \div 2
         IN IF boughtAt[LB + mid] < t THEN LaterBS(t, mid, hi) ELSE LaterBS(t, lo, mid - 1)
    ELSE lo

\* The "while (hasHi && late(hi))" loop: skip late slots above the target, stop once one is at
\* least `bound` away.
RECURSIVE HiWalk(_, _, _)
HiWalk(h, t, bound) ==
    IF h[1] /\ boughtAt[h[2]] >= t /\ Mutant # "noLateSkip"
    THEN IF SlotTime(h[2]) - t >= bound THEN <<FALSE, h[2]>>
         ELSE HiWalk(TakenAtOrAfter(h[2] + 1), t, bound)
    ELSE h

PickWinners(t) ==
    LET s       == (t - GENESIS) \div SLOT
        L       == TakenAtOrBefore(s)
        dLo     == IF L[1] THEN t - SlotTime(L[2]) ELSE NOPE
        laterLive == LaterBS(t, 0, laterSold)
        dLater  == IF laterLive # 0 THEN DEADLINE - t ELSE NOPE
        bound   == IF dLo < dLater THEN dLo ELSE dLater
        H       == HiWalk(TakenAtOrAfter(s + 1), t, bound)
        dHi     == IF H[1] THEN SlotTime(H[2]) - t ELSE NOPE
        best    == IF dHi < bound THEN dHi ELSE bound
    IN IF best = NOPE THEN NoRes
       ELSE [best        |-> best,
             below       |-> IF dLo = best THEN L[2] ELSE 0,
             belowWins   |-> dLo = best,
             above       |-> IF dHi = best THEN H[2] ELSE 0,
             aboveWins   |-> dHi = best,
             laterWins   |-> dLater = best,
             laterCounted |-> IF dLater = best THEN laterLive ELSE 0,
             winnerCount |-> (IF dLo = best THEN 1 ELSE 0) + (IF dHi = best THEN 1 ELSE 0)
                             + (IF dLater = best THEN laterLive ELSE 0)]

-----------------------------------------------------------------------------
(* Initial state                                                            *)

Init ==
    /\ now = START
    \* Chain history at deploy: any qualifying blocks up to and including the deploy block.
    /\ qual \in {Q \in SUBSET GridUpTo(START) : Cardinality(Q) <= MaxQual}
    /\ histFloor = GENESIS
    /\ minted = {} /\ owner = [t \in Tokens |-> Nobody] /\ boughtAt = [t \in Tokens |-> 0]
    /\ marked = {} /\ laterSold = 0 /\ ticketsSold = 0
    /\ seedOf = [a \in Actors |-> 0] /\ balance = 0
    /\ crossing = NONE /\ finalizeAt = 0
    /\ finalized = FALSE /\ target = 0 /\ res = NoRes /\ payout = 0 /\ claimed = {}
    /\ ticketMoney = 0 /\ seedMoney = 0 /\ forcedMoney = 0 /\ forcedAfterClaim = 0
    /\ claimsPaid = 0 /\ claimCount = [t \in Tokens |-> 0]
    /\ refundsPaid = 0 /\ refunded = [a \in Actors |-> 0] /\ refundCount = [a \in Actors |-> 0]
    /\ seededTotal = [a \in Actors |-> 0] /\ potAtFirstClaim = 0

-----------------------------------------------------------------------------
(* Environment: time, gas limits, the history window, forced ETH            *)

\* A new slot. Its block may or may not have gasLimit >= threshold. An empty slot is a Tick with no
\* calls in it; its only other effect (stretching the 8191-block window in time) is Expire's slack.
\* Time stops at MaxT and once finalized (nothing after finalization reads the clock).
Tick ==
    /\ ~finalized
    /\ now + SLOT <= MaxT
    /\ now' = now + SLOT
    /\ \/ qual' = qual
       \/ /\ now' \in QualTimes /\ Cardinality(UsefulQual) < MaxQual
          /\ qual' = qual \cup {now'}
    /\ UNCHANGED <<histFloor, ticketVars, moneyVars, proofVars, resultVars, ghostVars>>

\* The oldest block leaves the history window. It may happen as late as we like (empty slots stretch
\* the window), but never before the block is WMIN old (8191 slots with no empty slot).
Expire ==
    /\ ~finalized
    /\ histFloor + SLOT <= now - WMIN
    /\ histFloor + SLOT <= HistCap
    /\ histFloor' = histFloor + SLOT
    /\ UNCHANGED <<now, qual, ticketVars, moneyVars, proofVars, resultVars, ghostVars>>

\* ETH forced in with no call (SELFDESTRUCT, block reward). Never refused.
ForceEth ==
    /\ forcedMoney < MaxForced
    /\ balance' = balance + 1
    /\ forcedMoney' = forcedMoney + 1
    /\ forcedAfterClaim' = IF claimed # {} THEN forcedAfterClaim + 1 ELSE forcedAfterClaim
    /\ UNCHANGED <<chainVars, ticketVars, seedOf, proofVars, resultVars,
                   ticketMoney, seedMoney, claimsPaid, claimCount, refundsPaid, refunded,
                   refundCount, seededTotal, potAtFirstClaim>>

-----------------------------------------------------------------------------
(* 1. Buying                                                                *)

\* buy(slot) (buyMany is a sequence of these in one block; excess ETH is refunded, so the pool keeps price())
Buy(a, s) ==
    /\ SalesOpen                                  \* SalesClosed
    /\ ticketsSold < MaxTickets                   \* (model bound)
    /\ SlotTime(s) >= now + MINH                  \* _buySlot: GuessTooSoon
    /\ SlotTime(s) < DEADLINE                     \* _buySlot: GuessAfterDeadline
    /\ s \notin minted                            \* _buySlot: SlotTaken
    /\ minted' = minted \cup {s}
    /\ owner' = [owner EXCEPT ![s] = a]
    /\ boughtAt' = [boughtAt EXCEPT ![s] = now]
    /\ marked' = marked \cup {s}                  \* _markTaken
    /\ ticketsSold' = ticketsSold + 1
    /\ balance' = balance + Price
    /\ ticketMoney' = ticketMoney + Price
    /\ UNCHANGED <<chainVars, laterSold, seedOf, proofVars, resultVars,
                   seedMoney, forcedMoney, forcedAfterClaim, claimsPaid, claimCount,
                   refundsPaid, refunded, refundCount, seededTotal, potAtFirstClaim>>

\* buyLater()
BuyLater(a) ==
    /\ SalesOpen                                  \* SalesClosed
    /\ ticketsSold < MaxTickets /\ laterSold < MaxLater   \* (model bounds)
    /\ LET id == LB + laterSold + 1 IN
       /\ minted' = minted \cup {id}
       /\ owner' = [owner EXCEPT ![id] = a]
       /\ boughtAt' = [boughtAt EXCEPT ![id] = now]
    /\ laterSold' = laterSold + 1
    /\ ticketsSold' = ticketsSold + 1
    /\ balance' = balance + Price
    /\ ticketMoney' = ticketMoney + Price
    /\ UNCHANGED <<chainVars, marked, seedOf, proofVars, resultVars,
                   seedMoney, forcedMoney, forcedAfterClaim, claimsPaid, claimCount,
                   refundsPaid, refunded, refundCount, seededTotal, potAtFirstClaim>>

\* seed()
Seed(a) ==
    /\ ~finalized                                 \* AlreadyFinalized
    /\ seedMoney < MaxSeeds                       \* (model bound)
    /\ seedOf' = [seedOf EXCEPT ![a] = @ + 1]
    /\ balance' = balance + 1
    /\ seedMoney' = seedMoney + 1
    /\ seededTotal' = [seededTotal EXCEPT ![a] = @ + 1]
    /\ UNCHANGED <<chainVars, ticketVars, proofVars, resultVars,
                   ticketMoney, forcedMoney, forcedAfterClaim, claimsPaid, claimCount,
                   refundsPaid, refunded, refundCount, potAtFirstClaim>>

-----------------------------------------------------------------------------
(* 2. Proving the crossing                                                  *)

\* _recordCrossing(number, timestamp, gasLimit), after the caller's own checks.
RecordCrossing(ts) ==
    /\ ts >= START                                \* BeforeStart
    /\ ts < DEADLINE                              \* AfterDeadline
    /\ IF crossing = NONE
       THEN /\ (Mutant = "noProofWindow" \/ now < DEADLINE + NOPROOF)   \* ProofWindowClosed
            /\ finalizeAt' = now + FIN
       ELSE /\ ts < crossing                      \* NotEarlier
            /\ UNCHANGED finalizeAt
    /\ crossing' = ts
    /\ UNCHANGED <<chainVars, ticketVars, moneyVars, resultVars, ghostVars>>

\* proveCrossing(header) for the past block at time b.
ProveCrossing(b) ==
    /\ ~finalized                                 \* AlreadyFinalized
    /\ b \in qual                                 \* BelowThreshold (gasLimit < threshold)
    /\ b < now                                    \* HeaderLib.canonicalHash: number >= block.number -> OutOfWindow
    /\ b >= histFloor                             \* HeaderLib.canonicalHash: out of BLOCKHASH / EIP-2935 window
    /\ RecordCrossing(b)

\* proveCrossingNow(): the current block's own gas limit.
ProveCrossingNow ==
    /\ ~finalized                                 \* AlreadyFinalized
    /\ now \in qual                               \* BelowThreshold
    /\ RecordCrossing(now)

\* voidLate([t]) (a batch is a sequence of these; an id that is skipped is a no-op)
VoidLate(t) ==
    /\ crossing # NONE                            \* NoCrossing
    /\ ~finalized                                 \* AlreadyFinalized
    /\ t < LB                                     \* "not before" ids are skipped
    /\ t \in minted                               \* NoSuchTicket
    /\ boughtAt[t] >= crossing                    \* NotLate
    /\ t \in marked                               \* already out of the search: skipped
    /\ marked' = marked \ {t}                     \* _clearTaken
    /\ UNCHANGED <<chainVars, minted, owner, boughtAt, laterSold, ticketsSold,
                   moneyVars, proofVars, resultVars, ghostVars>>

-----------------------------------------------------------------------------
(* 3. Finalizing                                                            *)

FinalizeTarget == IF crossing # NONE THEN crossing ELSE DEADLINE

Finalize ==
    /\ ~finalized                                 \* AlreadyFinalized
    /\ IF crossing # NONE
       THEN now >= finalizeAt                     \* NotFinalizable
       ELSE now >= DEADLINE + NOPROOF             \* NotFinalizable
    /\ target' = FinalizeTarget
    /\ finalized' = TRUE
    /\ res' = PickWinners(FinalizeTarget)
    /\ UNCHANGED <<chainVars, ticketVars, moneyVars, proofVars, payout, claimed, ghostVars>>

-----------------------------------------------------------------------------
(* 4. Claiming and refunds                                                  *)

ClaimAmount == IF payout = 0 THEN balance \div res.winnerCount ELSE payout

\* claim(tokenId), called by c
Claim(c, t) ==
    /\ finalized                                  \* NotFinalized
    /\ IsWinner(t)                                \* NotWinner
    /\ owner[t] = c                               \* NotOwner
    /\ t \notin claimed                           \* AlreadyClaimed
    /\ ClaimAmount <= balance                     \* SafeTransferLib.safeTransferETH would revert
    /\ claimed' = claimed \cup {t}
    /\ payout' = ClaimAmount                      \* "if (amount == 0) amount = payout = balance / winnerCount"
    /\ balance' = balance - ClaimAmount
    /\ claimsPaid' = claimsPaid + ClaimAmount
    /\ claimCount' = [claimCount EXCEPT ![t] = @ + 1]
    /\ potAtFirstClaim' = IF claimed = {} THEN balance ELSE potAtFirstClaim
    /\ UNCHANGED <<chainVars, ticketVars, seedOf, proofVars, finalized, target, res,
                   ticketMoney, seedMoney, forcedMoney, forcedAfterClaim,
                   refundsPaid, refunded, refundCount, seededTotal>>

\* refundSeed(to), called by c (to is any non-zero address: it doesn't change the pool's state)
RefundSeed(c) ==
    /\ finalized                                  \* NotFinalized
    /\ Mutant = "refundWithWinners" \/ res.winnerCount = 0   \* NothingToRefund
    /\ seedOf[c] # 0                              \* NothingToRefund
    /\ seedOf[c] <= balance                       \* safeTransferETH would revert
    /\ seedOf' = [seedOf EXCEPT ![c] = 0]
    /\ balance' = balance - seedOf[c]
    /\ refundsPaid' = refundsPaid + seedOf[c]
    /\ refunded' = [refunded EXCEPT ![c] = @ + seedOf[c]]
    /\ refundCount' = [refundCount EXCEPT ![c] = @ + 1]
    /\ UNCHANGED <<chainVars, ticketVars, proofVars, resultVars,
                   ticketMoney, seedMoney, forcedMoney, forcedAfterClaim, claimsPaid, claimCount,
                   seededTotal, potAtFirstClaim>>

-----------------------------------------------------------------------------
(* Transfers: transferFrom / safeTransferFrom by caller c (owner or operator) *)

Transfer(c, t, to) ==
    /\ WithTransfers                              \* (model switch)
    /\ t \in minted                               \* Solady: TokenDoesNotExist (from = ownerOf(t))
    /\ Transferable(t)                            \* _beforeTokenTransfer: NotTransferable
    /\ (Mutant = "operatorAfterFinal" \/ ~(finalized /\ c # owner[t]))  \* _beforeTokenTransfer: msg.sender != from
    /\ c = owner[t] \/ c = Operator               \* Solady: NotOwnerNorApproved (Operator is approved for all)
    /\ owner' = [owner EXCEPT ![t] = to]          \* to is never the zero address (TransferToZeroAddress)
    /\ UNCHANGED <<chainVars, minted, boughtAt, marked, laterSold, ticketsSold,
                   moneyVars, proofVars, resultVars, ghostVars>>

-----------------------------------------------------------------------------

Next ==
    \/ Tick \/ Expire \/ ForceEth
    \/ \E a \in Actors : \E s \in AllSlots : Buy(a, s)
    \/ \E a \in Actors : BuyLater(a) \/ Seed(a) \/ RefundSeed(a)
    \/ \E b \in QualTimes : ProveCrossing(b)
    \/ ProveCrossingNow
    \/ \E t \in AllSlots : VoidLate(t)
    \/ Finalize
    \/ \E c \in Actors, t \in Tokens : Claim(c, t)
    \/ \E c \in Callers, t \in Tokens, to \in Actors : Transfer(c, t, to)

Spec == Init /\ [][Next]_vars

Fairness ==
    /\ WF_vars(Tick)
    /\ WF_vars(Finalize)
    /\ \A t \in Tokens : WF_vars(\E c \in Actors : Claim(c, t))
    /\ \A a \in Actors : WF_vars(RefundSeed(a))

LiveSpec == Spec /\ Fairness

-----------------------------------------------------------------------------
(* Reference definitions written from the README, independent of the code   *)

\* Tickets bought before the moment (the target), and the closest of them by brute force.
InTime     == {t \in minted : boughtAt[t] < target}
Dist(t)    == IF Guess(t) >= target THEN Guess(t) - target ELSE target - Guess(t)
ClosestSet == IF InTime = {} THEN {}
              ELSE LET d == Min({Dist(t) : t \in InTime}) IN {t \in InTime : Dist(t) = d}

Unpaid   == {t \in Tokens : IsWinner(t) /\ t \notin claimed}
SeedSum  == SumOver(seedOf, Actors)
Settled  == finalized /\ Unpaid = {} /\ (res.winnerCount = 0 => SeedSum = 0)

FirstProof == crossing = NONE /\ (ProveCrossingNow \/ \E b \in QualTimes : ProveCrossing(b))

-----------------------------------------------------------------------------
(* P1 money                                                                 *)

TypeOK ==
    /\ now \in GridUpTo(MaxT) /\ now >= START
    /\ minted \subseteq Tokens /\ marked \subseteq minted \cap AllSlots
    /\ balance \in Nat /\ payout \in Nat
    /\ crossing = NONE \/ crossing \in QualTimes

\* The pool holds exactly what came in minus what went out (invariant_solvency).
Accounting == balance = ticketMoney + seedMoney + forcedMoney - claimsPaid - refundsPaid

\* The balance covers what is still owed: every unpaid winner's share once the share is fixed,
\* and every refundable seed.
BalanceCoversObligations ==
    /\ balance >= 0
    /\ (~finalized \/ res.winnerCount = 0) => balance >= SeedSum
    /\ (finalized /\ res.winnerCount > 0 /\ claimed # {}) => balance >= payout * Cardinality(Unpaid)
    \* before the first claim the share is balance / winnerCount, and it is never zero
    /\ (finalized /\ res.winnerCount > 0 /\ claimed = {}) => balance \div res.winnerCount >= 1

\* Each winning ticket is paid at most once, only winners are paid, and never more than the pot.
PaidAtMostOnce ==
    /\ \A t \in Tokens : claimCount[t] <= 1 /\ (claimCount[t] = 1 <=> t \in claimed)
    /\ claimed \subseteq ClosestSet
    /\ claimsPaid = payout * Cardinality(claimed)
    /\ claimsPaid <= potAtFirstClaim

\* Refunds pay only the caller's own seed, at most once, and only when nobody won.
RefundsOnlyOwnSeed ==
    /\ \A a \in Actors : refundCount[a] <= 1 /\ refunded[a] + seedOf[a] = seededTotal[a]
    /\ refundsPaid > 0 => finalized /\ res.winnerCount = 0 /\ ClosestSet = {}

ClaimsXorRefunds == ~(claimed # {} /\ refundsPaid > 0)

-----------------------------------------------------------------------------
(* P2 winners                                                               *)

\* finalize() uses the earliest proven crossing, or the deadline without one.
TargetIsMoment ==
    finalized => /\ target = FinalizeTarget
                 /\ (crossing # NONE => START <= crossing /\ crossing < DEADLINE)

\* Winners are exactly the closest tickets bought in time, ties share, nobody in time is missed.
WinnersAreClosest ==
    finalized => /\ \A t \in Tokens : IsWinner(t) <=> t \in ClosestSet
                 /\ res.winnerCount = Cardinality(ClosestSet)
                 /\ (InTime # {} => res.winnerCount > 0)

LateNeverWins == \A t \in Tokens : IsLate(t) => ~IsWinner(t)

\* README: "A tie only happens with two slots equally far away, one on each side."
TieShape ==
    finalized =>
        /\ res.laterWins => ~res.belowWins /\ ~res.aboveWins
        /\ res.belowWins /\ res.aboveWins =>
               target - SlotTime(res.below) = SlotTime(res.above) - target

\* Supporting facts the search relies on.
LateSlotsAboveMoment == \A s \in minted \cap AllSlots : IsLate(s) => SlotTime(s) > crossing
VoidedAreLate        == \A s \in (minted \cap AllSlots) \ marked : IsLate(s)
LaterIdsInBuyOrder   == \A i, j \in 1..laterSold : i < j => boughtAt[LB + i] <= boughtAt[LB + j]

-----------------------------------------------------------------------------
(* P3 no stuck states                                                       *)

\* Before finalization something can always happen; at the end of time finalize() can.
FinalizeAlwaysReachable ==
    /\ ~finalized => ENABLED (Tick \/ Finalize)
    /\ (~finalized /\ now = MaxT) => ENABLED Finalize

\* Every unpaid winner's owner can claim right now; every refundable seeder can refund right now.
WinnerCanAlwaysClaim == \A t \in Unpaid : ENABLED Claim(owner[t], t)
SeederCanAlwaysRefund ==
    (finalized /\ res.winnerCount = 0) => \A a \in Actors : seedOf[a] > 0 => ENABLED RefundSeed(a)

\* Once everyone who can be paid is paid, what is left is exactly what the README lists as stuck:
\* rounding dust and ETH forced in after the first claim; or, when nobody can win, late tickets'
\* money and ETH forced in.
StuckOnlyDocumented ==
    Settled =>
        balance = IF res.winnerCount > 0
                  THEN (potAtFirstClaim - payout * res.winnerCount) + forcedAfterClaim
                  ELSE ticketMoney + forcedMoney

\* The README's list read literally: forced ETH is stuck "when no tickets were ever sold".
StuckAsReadmeWords ==
    (Settled /\ res.winnerCount = 0) =>
        balance = ticketMoney + (IF ticketsSold = 0 THEN forcedMoney ELSE 0)

DustBelowWinnerCount ==
    (finalized /\ res.winnerCount > 0 /\ claimed # {}) =>
        potAtFirstClaim - payout * res.winnerCount < res.winnerCount

-----------------------------------------------------------------------------
(* P4 timing                                                                *)

\* No moment admits both a first proof and a finalization without a proof.
NoFirstProofVsNoProofFinalizeRace ==
    crossing = NONE => ~(ENABLED Finalize /\ ENABLED FirstProof)

\* Sales are closed once a crossing is proven (or the pool is finalized).
SalesClosedAfterProof ==
    (crossing # NONE \/ finalized) =>
        \A a \in Actors : ~ENABLED BuyLater(a) /\ \A s \in AllSlots : ~ENABLED Buy(a, s)

\* Nothing moves from the first proof (or the deadline) until finalization.
TransfersFrozen ==
    (~finalized /\ (crossing # NONE \/ now >= DEADLINE)) =>
        \A c \in Callers, t \in Tokens, to \in Actors : ~ENABLED Transfer(c, t, to)

\* Before that, every ticket moves, by its owner and by an approved operator.
TransfersFreeBefore ==
    (~finalized /\ crossing = NONE /\ now < DEADLINE) =>
        \A t \in minted, to \in Actors : ENABLED Transfer(owner[t], t, to) /\ ENABLED Transfer(Operator, t, to)

\* After finalization only an unclaimed winner moves, and only by its owner directly ...
AfterFinalOnlyUnclaimedWinnerByOwner ==
    finalized =>
        \A c \in Callers, t \in Tokens, to \in Actors :
            ENABLED Transfer(c, t, to) => (t \in ClosestSet /\ t \notin claimed /\ c = owner[t])

\* ... and every unclaimed winner can still be moved by its owner.
UnclaimedWinnerMovable ==
    finalized => \A t \in Unpaid, to \in Actors : ENABLED Transfer(owner[t], t, to)

\* Action properties (checked on every step).
CrossingOnlyMovesEarlier ==
    [][ /\ crossing # NONE => crossing' # NONE /\ crossing' <= crossing
        /\ crossing' # crossing => crossing' \in qual ]_vars
FinalizeAtSetOnce   == [][crossing # NONE => finalizeAt' = finalizeAt]_vars
ResultFixed         == [][finalized => finalized' /\ target' = target /\ res' = res]_vars
OwnersChangeOnlyByRule ==
    [][\A t \in Tokens : owner'[t] # owner[t] /\ t \in minted =>
          IF finalized THEN t \in ClosestSet /\ t \notin claimed
          ELSE crossing = NONE /\ now < DEADLINE]_vars

\* Liveness (LiveSpec)
EventuallyFinalized == <>finalized
EventuallySettled   == <>Settled

-----------------------------------------------------------------------------
(* State-space reduction for safety runs (TLC VIEW: states with equal View  *)
(* are merged). After finalization nothing reads now, histFloor, finalizeAt  *)
(* or qual (Tick, Expire and proofs are disabled), so they are dropped.      *)
(* Before it, only UsefulQual matters for any future step: a block outside   *)
(* it never passes a proof again, and histFloor only matters through it      *)
(* (moving histFloor without changing UsefulQual is a stutter step). No      *)
(* property reads histFloor, or qual outside UsefulQual.                     *)
View ==
    IF finalized
    THEN <<"final", ticketVars, moneyVars, crossing, resultVars, ghostVars>>
    ELSE <<"open", now, UsefulQual, ticketVars, moneyVars, proofVars, resultVars, ghostVars>>

Symm == Permutations(Actors)
=============================================================================
