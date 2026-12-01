# Threat model: MomentPool ("wen 200M?")

Scope: `src/MomentPool.sol` and `src/lib/HeaderLib.sol` at commit 1082611, deployed once by
`script/DeployMomentPool.s.sol` on Ethereum mainnet; the site in `frontend/`; and the
operations in [LAUNCH.md](LAUNCH.md). Out of scope: the internals of Seaport, WETH, Solady and
wallets (trusted as listed below). Last updated 2026-11-30.

## 1. System and trust assumptions

The pool sells ERC-721 tickets, each a guess of a beacon-slot time, into one pot. It learns "the
moment" (the first block with `gasLimit >= 200,000,000`) from a block header whose `keccak256`
equals Ethereum's own hash for that block number (`BLOCKHASH` for the last 256 blocks, the EIP-2935
history contract for the last 8191), or from `proveCrossingNow()` running inside a qualifying
block. Twenty-four hours after the first proof, anyone finalizes; the closest bought-in-time
tickets win; owners claim. There is no admin, oracle, upgrade or pause.

| Trusted | Why it's acceptable |
|---|---|
| Ethereum consensus (block hashes, `block.gaslimit`, `block.timestamp`, `block.number`) | The question is about this chain. If consensus fails, the question has no answer |
| `keccak256` | A forged header would need a preimage or collision |
| The EIP-2935 contract at `0x0000F908…2935` | A system contract. `VerifyDeployment` checks its code |
| Solady v0.1.27 (ERC721, ReentrancyGuard, SafeTransferLib, FixedPointMathLib, LibBit, LibString, Base64, DateTimeLib) | Widely used; pinned by `foundry.lock` and the metadata hash |
| solc 0.8.30 | Pinned |
| Seaport 1.6, WETH9 (trading only) | Never touch the pot |

Trust boundaries: (1) **the contract**: all money and all rules; (2) **the chain data it reads**:
headers, the history contract, block fields; (3) **off-chain helpers that hold no keys or money**:
the site, RPCs, the monitor, `header-rlp.ts`, which can only mislead people; (4) **people's own
wallets**: EOAs, EIP-7702 accounts, contract wallets, marketplaces.

## 2. Assets

| ID | Asset | What "safe" means |
|---|---|---|
| A1 | **The pot**: ticket money + seeds (+ forced ETH) | Leaves the contract only as winners' claims or seed refunds, never more than it holds, never to anyone else |
| A2 | **Ticket ownership** | Each slot owned by exactly one buyer; ownership moves only by its owner or approved operator, and only while the rules allow |
| A3 | **Payouts** | The winners are exactly the tickets bought in time closest to the true moment; each gets `pot / winners`, once, whenever they claim |
| A4 | **The moment** | `target` = the earliest qualifying block at or after `startTime` and before the deadline, or the deadline |
| A5 | **Seeds** | Refundable exactly when no ticket can win |
| A6 | **Liveness** | Settlement (prove, finalize, claim) can't be blocked forever |
| A7 | **Off-chain integrity** | The address people interact with is the real pool; the site and RPC show the truth |

## 3. Actors and capabilities

| Actor | Can | Can't |
|---|---|---|
| **Players** | buy, buyMany, buyLater, seed, trade, prove, void, finalize, claim their winners | anything outside those rules |
| **Whales** | the same, with a lot of capital: many slots (≈100 per tx), big seeds | change prices or rules; buy a taken slot |
| **Block builders / proposers** | order, include or exclude transactions in their block; put their own buys in the crossing block; build with any gas limit their validator asked for (within 1/1024 of the parent) | forge headers; choose timestamps (fixed by the slot clock); censor for long (others build the next blocks) |
| **Validators voting the gas limit** | collectively move the limit up to ±1/1024 per block, so they **decide when 200M happens**. Proposer duties are known an epoch ahead, so a proposer can cross at its own slot if the limit sits within 0.1% | move it faster than 1/1024 per block |
| **MEV searchers** | front-run buys of hot slots; back-run the crossing block with buys; copy proofs | buy a slot twice; make a late ticket win; profit from proving (no reward) |
| **Griefers** | pile up late slots, spam small buys/seeds, force ETH, send failing transactions | lock the pot; make `finalize` impossible (only slower) |
| **Marketplace users** | list and bid on Seaport, including stale orders | fill orders on frozen tickets (proof → finalize) or after finalization through approvals |
| **Contract wallets** (Safe, vaults, escrows) | own tickets, claim if they can call `claim` and receive ETH | move a losing ticket after finalization; let an approved operator move a winner after finalization |
| **EIP-7702 accounts** | run delegate code on incoming ETH (refunds, payouts); execute pre-signed intents as the owner | bypass `nonReentrant` |
| **Frontend / RPC operators** | show anything; build any transaction for the user to sign; hide or fake chain data | sign for users; change the contract; make a fake header verify |
| **Deployer** | choose the deploy moment (sets `startTime`, so the final price) | anything after the deploy: no privileged functions exist |
| **Protocol developers (forks)** | change header format, hashing, slot time, history contract | change deployed code |

## 4. Threat summary

Residual risk after the mitigations: **None**, **Low**, **Medium**, **High**, or **Accepted** (by
design, documented). "L#" refers to the README's *Known limitations*, in order:
L1 proof window · L2 late buys before the proof · L3 near-crossing buys still play · L4 tickets move
until the proof · L5 hard-coded header format and slot clock · L6 `buyMany` gas · L7 announced
schedules · L8 forced and stuck ETH · L9 contract holders · L10 escrow venues and pre-signed intents ·
L11 constructor bounds and the deploy guard.

| ID | Threat | Residual | README | Main coverage |
|---|---|---|---|---|
| T1 | Forged or malformed header proof | None | header check | U, F, S, D, Mut, K, R |
| T2 | Proving a later block to pick the moment | Low | L1 | U, I, E/M, R, Mon |
| T3 | Nobody proves in time; the true moment leaves the window | Medium (ops) | L1 | U, R, Mon, runbook |
| T4 | Validators/builders time the crossing | **Accepted** | L7, game | n/a |
| T5 | Buying after the crossing, before the proof | Low (Accepted for honest late buyers) | L2 | U, I, E/M, Mut, R |
| T6 | Informed buys just before the crossing block | **Accepted** | L3 | U (horizon) |
| T7 | Censoring or delaying proofs | Low | L1 | R, Mon |
| T8 | Timestamp and slot-clock tricks | None / Low | L5 | U, F |
| T9 | A fork breaks header proofs, EIP-2935 or the 12 s clock | Medium (external) | L5 | U, D, R, K |
| T10 | Reorgs around the crossing or a proof | Low | n/a | n/a (by analysis) |
| T11 | A late first proof racing finalization without one | None | `NO_PROOF_DELAY` | U |
| T12 | Reentrancy, double claim, overpayment | None | security notes | U, I, E/M, Slither |
| T13 | Gas DoS of `finalize` (late pile, sparse tickets) | Low | security notes, L11 | U, gas tests, R, Mon |
| T14 | Accounting error: balance < obligations | None | n/a | I (solvency), E/M, Mon |
| T15 | Forced, stuck or dust ETH | **Accepted** | L8 | U, I |
| T16 | ETH through ERC-721 side doors | None | security notes | U |
| T17 | Seed refund abuse or misdirection | None | jackpot rules | U |
| T18 | Wrong winners: ties, "not before" counting, bitmap search | None / Low | lifecycle | U, F, I, E/M, S, Mut |
| T19 | Price curve error or overflow | None | rules | U, F, D, I |
| T20 | Front-running hot slots | **Accepted** | n/a | U |
| T21 | Whale domination | **Accepted** | game | Mon |
| T22 | Payout to an EIP-7702-delegated or compromised EOA | Medium (user-side) | **new** | R (observed) |
| T23 | Contract wallets that can't claim or can't move tickets | Low (user-side) | L9 | U |
| T24 | Stale marketplace orders | Low | L4 | U, K (Seaport), I |
| T25 | Escrow venues and pre-signed intents bypassing owner-only moves | Low (user-side) | L10 | n/a (documented) |
| T26 | Batch-buy griefing | None | lifecycle | U |
| T27 | Frontend compromise | Medium | n/a | runbook (hashes, IPFS) |
| T28 | Lying or failing RPC | Low | n/a | on-chain checks, Mon (2 RPCs) |
| T29 | Wrong deploy, deployer key, impostor pools | Low | L11 | V, runbook |
| T30 | Unknown contract bug with no pause | Low-Medium | security notes | all of the above; Safe Harbor |
| T31 | Monitoring blind spots | Low | n/a | R |
| T32 | Late guesses once the schedule is announced | **Accepted** | L7 | n/a |

Coverage keys: **U** unit tests (`test/MomentPool.t.sol`, `test/MomentPool.gaps.t.sol`,
`test/HeaderLib.t.sol`) · **F** fuzz tests (`testFuzz_*`, 1000 runs) · **I** invariant tests
(`test/MomentPool.invariant.t.sol`, 9 invariants; 27.6M calls at depth 500 before launch) ·
**E/M** Echidna and Medusa on the same handler (`test/fuzz/CryticTester.sol`, 3.6M and 3.4M
calls) · **S** symbolic proofs (`test/proofs/`) · **D** differential tests (`test/HeaderLib.diff.t.sol`
against client-decoded headers from every fork since London plus Glamsterdam Sepolia;
`test/MomentPool.diff.t.sol` price vs 100-digit exact maths) · **Mut** mutation testing (1,982
mutants; every non-equivalent one killed, 179 equivalent) · **K** fork tests on real mainnet
blocks and real Seaport and WETH · **R** the Sepolia-fork rehearsal (docs/REHEARSAL.md) ·
**V** `script/VerifyDeployment.s.sol` · **Mon** `monitoring/monitor.mjs` · plus **Slither** and
the **AI reviews** (eight Claude Fable, and GPT-6.1 Sol; see section 7).

## 5. Threats in detail

### A. The moment

**T1. Forged or malformed header proof.**
*Attack:* submit RLP with made-up `gasLimit` or `timestamp`, or crafted RLP that the decoder reads
differently from how the block was hashed. *Impact:* wrong moment, wrong winners, the whole pot
(critical if possible). *Mitigation:* `HeaderLib.verify` requires `keccak256(rlp)` to equal the
canonical hash for the *decoded* block number, from `BLOCKHASH` or EIP-2935, with
`number < block.number`. The decoder needs one list spanning the whole input, at least 16 fields,
scalars ≤ 32 bytes, and fixed positions (8, 9, 11, 15). Trailing fields are ignored, so
Glamsterdam's appended fields decode. Because the hash pins the bytes, the decoder only has to
read correctly, not reject non-canonical encodings. *Residual:* none beyond keccak and consensus.
*Coverage:* `test_prove_rejectsForgedHeader`, `test_verify_rejectsForgedHeader`,
`test_revertsOnTruncatedHeader / TrailingBytes / TooFewFields / NonList`, `testFuzz_roundTrip`,
`test_decodesRealMainnetHeader`, `test_decodesRealGlamsterdamHeader`,
`test_decodesEveryForkLikeTheClient` (D), `prove_header{Number,GasLimit,Timestamp,BaseFee}Decodes`
(S: every 64-bit value), decoder mutants (Mut), `test_fork_verifiesViaBlockhash` /
`test_fork_verifiesViaEip2935` (K). Rehearsal: real 23-field Sepolia headers accepted through both
paths; a one-byte change → `NotCanonical`; 9,000 blocks back → `OutOfWindow`.

**T2. Proving a later qualifying block to choose the moment.**
*Attack:* a player whose slot is near a later qualifying block (the gas limit can dip below 200M
and come back) proves that block, or uses `proveCrossingNow()` late, and hopes nobody submits the
earlier one. *Impact:* the winners shift. *Mitigation:* until `finalize()` (24h after the *first*
proof), anyone can replace the proof with an earlier qualifying block, and the earliest wins. 24h
is less than the ~27.3h window. The site's Prove button finds the earliest provable block. The
monitor raises `EARLIER BLOCK PROVABLE` (critical, repeating). *Residual:* low. It only works if
nobody acts for 24h, or if the earlier block is already near the window's edge when the first proof
lands (`finalizeAt` doesn't move with replacements, but an earlier block still has to be in the
window). *Coverage:* `test_prove_earliestProofWins`, `invariant_crossingOnlyMovesEarlier`
(I, E/M). Rehearsal: `proveCrossingNow()` at X+2 replaced by the header of X; the monitor alert
asserted.

**T3. Nobody proves within the window.** (L1)
*Attack or failure:* the first qualifying block goes unproven for 8191 blocks (about 27.3h), for
example during an outage or a holiday. A griefer can just wait. *Impact:* the true moment can no
longer be proven. The earliest provable block moves later, and whoever proves first can pick among
the qualifying blocks still in the window. Tickets bought after the true crossing aren't late
relative to the later proof. *Mitigation:* incentives (the would-be winners want it proven; every
pre-proof purchase is late money for their pot); `proveCrossingNow()` in any qualifying block, no
header needed; the site stops selling when it sees a 200M block; the monitor raises
`UNPROVEN CROSSING` with a block countdown and `MISSED` if it happens; LAUNCH.md §10 puts two
provers on call. *Residual:* medium operationally, low in practice. A v2 could accept older blocks
through a chain of parent hashes. *Coverage:* `test_proveCrossingNow_*`, `test_fork_proveCrossingNow`
(K). Rehearsal: the unproven-block alert with "8190 blocks (~27.3h) left".

**T4. Validators and builders time the crossing.** (game; L7)
*Attack:* validators (or builders, through the gas limit they register) holding tickets keep the
limit just under 200M, then cross at their own slot. The proposer lookahead is about one epoch, so
one proposer can cross at a slot of its choosing once the limit is within 0.1%. *Impact:* outcomes
skewed toward insiders. *Mitigation:* none in code. The 7-day minimum horizon and the rising price
make last-minute insider tickets expensive and at least a week out. Validator gas-limit
preferences are public signals. *Residual:* **accepted**. It is the thing the game is about. The
deploy script refuses to launch within 1% of the threshold (L11).

**T5. Buying after the crossing, before the proof.** (L2)
*Attack:* the crossing block's builder buys in that same block, or searchers buy right after it,
knowing the moment. *Impact:* if such a ticket could win, a whole pot. *Mitigation:*
`isLate(id) = boughtAt >= crossingTime`, where the purchase time is stored in the token's extra
data. `finalize()` skips late slots (they can only sit above the target, since a guess is ≥ 7 days
after its purchase), and late "not before" tickets aren't counted (binary search on purchase
order). Late money stays in the pot. `voidLate` is optional (gas only). Sales stop at the proof,
and anyone can prove in the crossing block itself with `proveCrossingNow()`. There are
deliberately no `block.gaslimit` checks on buys: the limit can dip between qualifying blocks, so
only a proof is reliable. *Residual:* low for the pot. For honest buyers it is **accepted**: a
purchase has no expiry, so a buy that lands after the crossing loses its money (the site stops
selling; LAUNCH.md asks players not to buy once a 200M block exists). *Coverage:*
`test_lateTicket_boughtAfterTheCrossing_isVoidedAndCantWin`, `test_finalize_skipsLateSlotsNobodyVoided`,
`test_finalize_countsOnlyLaterTicketsBoughtInTime`, `invariant_winnersAreExactlyTheClosest`,
`invariant_onlyLateTicketsAreVoided`, `invariant_salesStopOnceCrossed` (I, E/M). Rehearsal: a
sniper in X+1 is late once X is proven and is skipped by `finalize`; pool B's ticket, bought after
a real Sepolia crossing, is late, so there is no winner and the seed is refunded.

**T6. Informed buys just before the crossing block.** (L3)
*Attack:* buy when the limit is at 199.9M. *Impact:* such a ticket still plays. *Mitigation:* its
guess must be ≥ 7 days after purchase, so it wins only if nobody guessed within about a week of
the moment. *Residual:* **accepted** (thin markets).

**T7. Censoring or delaying proofs.**
*Attack:* builders exclude proof transactions to stretch the pre-proof window (more late buys) or
to push the true block out of the window. *Impact:* the first is harmless (late tickets can't
win); the second needs about 27h of censorship across builders. *Mitigation:* permissionless
proofs from anyone; `proveCrossingNow()`; private or alternative relays. *Residual:* low.

**T8. Timestamp and slot-clock tricks.**
*Attack:* skew block timestamps; use a slot that ties with the deadline. *Mitigation:* after the
Merge, timestamps are `genesis + 12·slot`. The deadline sits off the slot grid (constructor check;
mainnet's is 1 s past a slot), so no slot can tie the "not before" tickets. Two slots equally far,
one on each side, split. *Residual:* none today. If slots become shorter (L5, T9), real blocks
fall between ticket times; the game stays well defined, but a token id is then a 12 s grid index,
not the beacon slot. *Coverage:* `test_constructor_rejectsBadConfig`, `test_constructor_newBounds`,
`test_tiesSplitThePot`. `VerifyDeployment` checks the deadline is off the grid.

**T9. A fork breaks header proofs, the history contract or the 12 s clock.** (L5)
*Impact:* `proveCrossing` stops working, and `proveCrossingNow()` gives a moment that is at best
the block it lands in. *Mitigation:* `proveCrossingNow()` needs no header. Appended fields are
supported: Glamsterdam's are tested with a real Sepolia header (U, D) and rehearsed through both
paths on real Sepolia blocks. LAUNCH.md §1.3 checks the fork schedule and §9 S4 prepares a
`proveCrossingNow` sender. *Residual:* medium, but external and documented.

**T10. Reorgs around the crossing or a proof.**
*Attack or failure:* the proven block, or the block holding the proof, is reorged out.
*Mitigation:* proofs check canonicality when they execute. Mainnet finalizes in about 13 minutes,
far inside the 24h before finalization. If a proven block were orphaned, a replacement block at
that height (usually with the same limit) or any earlier block can still be proven. *Residual:*
low. The monitor reads events 2 blocks behind and alerts on qualifying headers immediately (a
false alarm beats a late one).

**T11. A late first proof racing finalization without one.**
*Mitigation:* without a proof, `finalize()` waits until deadline + 30h (`NO_PROOF_DELAY`, past the
window even with missed slots), and from then on a *first* proof is refused. Proofs of blocks at or
after the deadline are refused anyway. *Residual:* none. *Coverage:*
`test_noProof_finalizationWaitsOutTheProofWindow`,
`test_noProof_firstProofsCloseWhenFinalizingWithoutOneOpens`,
`test_prove_rejectsBlocksAtOrAfterDeadline`, `test_proofBoundaries`.

### B. The pot and payouts

**T12. Reentrancy, double claim, overpayment.**
*Mitigation:* all ETH-sending functions are `nonReentrant` and follow checks-effects-interactions;
`claimed[id]` is set before paying; `payout` is fixed by the first claim at `balance / winnerCount`;
mints run no receiver callbacks. *Residual:* none. *Coverage:* `test_claim_reentrancyCannotDoublePay`,
`invariant_payoutsBounded`, `invariant_solvency` (I, E/M), Slither (no reentrancy or
arbitrary-send findings).

**T13. Gas DoS of `finalize()`.**
*Attack:* thousands of late slots just above the moment, with nothing bought in time closer, make
the upward walk long; or tickets spread over the whole season. *Impact:* `finalize()` above the
16.78M per-transaction cap, so settlement is delayed (never locked: there's no deadline).
*Mitigation:* the two-level bitmap (a few dozen reads at most, ≤ 512 groups); the walk stops at
the first late slot at least as far as the best guess below; `voidLate` (anyone, cheap, creates no
storage) clears piles; the site sizes void batches; `monitor --list-late` prints them; the monitor
warns on piles and on a heavy finalize estimate. A pile costs the attacker the full ticket price
per slot, paid to the winners. *Residual:* low. *Coverage:*
`test_finalize_gasIsSmallEvenWhenTicketsAreFarApart`, `test_finalize_stopsAtALatePileWhenSomethingIsCloser`,
`test_finalize_walkPastALateSlotJustShortOfTheBound`, `test_finalize_stopAtALateSlotOnTheBound`,
`test_voidLate_createsNoNewStorage`, `test_winnerSearch_acrossWordAndGroupBoundaries`. Rehearsal:
`voidLate` at 34k gas; `finalize` at 120k and 139k.

**T14. Accounting error: balance below obligations.**
*Mitigation:* tickets and seeds are the only ways in (plus forced ETH); claims and seed refunds the
only ways out. *Residual:* none known. *Coverage:* `invariant_solvency`, which checks the pool
holds exactly what came in minus what went out (I, E/M). The monitor checks it on mainnet
continuously (`SOLVENCY`), and after finalization it checks `payout × unclaimed` (or outstanding
seeds) against the balance. Rehearsal: a one-wei shortfall made with `anvil_setBalance` raised
`SOLVENCY` (exit 2).

**T15. Forced, stuck or dust ETH.** (L8)
Forced ETH before the first claim goes to the winners; after it, it stays. Unclaimed shares,
rounding dust (< 1 wei per winner), ETH forced in when nothing was sold, and late money when nobody
can win all stay for good, since there is no admin to sweep. *Residual:* **accepted**. The monitor
reports surplus ETH as info.

**T16. ETH through the ERC-721 side doors.**
Solady makes `approve` and the transfers `payable`. The pool overrides them to refuse ETH.
*Coverage:* `test_erc721_refusesEther`, `test_safeTransferFromRefusesEther`.

**T17. Seed refund abuse or misdirection.**
Refunds are possible only when finalized with no possible winner, only of the caller's own seed,
paid to a recipient they name (not the zero address); seeds are closed after finalization.
*Coverage:* `test_refundSeed_onlyWhenNoTickets`, `_notWhenTicketsSold`, `_whenEveryTicketIsLate`,
`_toAnotherAddress`, `_rejectsZeroRecipient`, `test_seedTwiceRefundsTheSum`. Rehearsal: pool B's
refund.

**T18. Wrong winners: ties, "not before" counting, the bitmap search.**
*Mitigation:* the on-chain search finds the closest bought slot on each side, skips late ones, and
counts "not before" tickets bought in time by binary search. Nobody has to submit winners, so none
can be missed or raced (the fix for the first review's mediums). *Coverage:*
`invariant_winnersAreExactlyTheClosest` (brute force over every ticket; I, E/M),
`testFuzz_winnerSearchMatchesBruteForce`, `testFuzz_bitmapSearchMatchesBruteForce`,
`testFuzz_closestTicketsWin`, `prove_laterCountIsExact` (S: any moment, up to 4 tickets),
`test_laterCountEverySplit`, `test_tiesSplitThePot`, Mut. The bitmap symbolic proofs don't finish
yet (path/solver limits, no counterexample), so they're covered by the brute-force fuzzing and
mutation testing instead.

**T19. Price curve error or overflow.**
`basePrice · 2^(elapsed/7d)` via `expWad`, frozen at `capTime`; the constructor rejects curves near
`expWad`'s limit. *Coverage:* `testFuzz_price_monotoneAndBounded`,
`invariant_priceNeverDecreasesAndStaysInBounds`, `testFuzz_priceMatchesExactMath` (D, within
1e-12), `test_constructorRefusesAnAbsurdPriceCurve`. `VerifyDeployment` recomputes `maxPrice` and
`price()` exactly.

### C. Tickets and trading

**T20. Front-running hot slots.**
A searcher copies a pending `buy(slot)` and buys the slot first, to resell it. The victim's `buy`
reverts `SlotTaken` (gas only), and `buyMany` skips taken slots and refunds them. *Residual:*
**accepted** (it's a market). Players can use a private RPC. *Coverage:* `test_buy_slotsAreExclusive`,
`test_buyMany_skipsTakenSlotsAndRefundsThem`, `invariant_slotsAreExclusive`.

**T21. Whale domination.**
Covering a range of slots is allowed. Every slot costs the current price, and only the closest
wins. *Residual:* **accepted**. The monitor flags large buys.

**T22. Payout to an EIP-7702-delegated or compromised EOA.** (new, observed in the rehearsal)
*Attack or failure:* `claim` pays `msg.sender`, and refunds of overpayment go to `msg.sender`. If
that account has an EIP-7702 delegation, the delegate's code runs on receipt. Sweeper delegations,
typical of leaked or phished keys, forward every incoming wei. All nine anvil dev accounts on real
Sepolia carry one (`0xff0bdcd0…a013`, forwarding to `0x6eba01d1…f761`). In one rehearsal run the
winner was such an account: `claim` succeeded and emitted `Claimed`, and the whole pot was
forwarded to the sweeper's beneficiary. *Impact:* the winner loses the payout. The pool behaves
exactly as specified. *Mitigation (off-chain, no contract change):* the winner can move the
unclaimed winning ticket to a clean wallet first (owner-direct moves of unclaimed winners are
allowed after finalization) and claim there. If the key itself leaked, that's a race, so send the
transfer privately. LAUNCH.md §10.4 tells winners to check `cast code <address>` for the `0xef0100`
prefix. **Recommendation:** have the site warn before `claim` (and before buys, since excess
refunds go the same way) when the connected account's code starts with `0xef0100` and the delegate
isn't a known wallet's. A `claim(tokenId, to)` like `refundSeed(to)` would be a v2 design option,
not a fix for this deployment. *Residual:* medium, but user-side.

**T23. Contract wallets that can't claim or can't move tickets.** (L9)
A contract owner without a receive function can't claim; it can move its unclaimed winner itself
and claim elsewhere. A contract that can't make arbitrary calls (some vaults or escrows) can't do
either. Losing tickets held by contracts can't be returned after finalization. *Residual:* low,
user-side, documented. *Coverage:* `test_afterFinalization_onlyTheOwnerMovesAWinner`,
`test_transfers_afterFinalizationOnlyUnclaimedWinnersMove`.

**T24. Stale marketplace orders.** (L4)
*Attack:* (a) between the crossing block and its proof, sell a ticket that just lost into an old
offer; (b) after finalization, fill a cheap listing of the winner posted long before.
*Mitigation:* from the first proof (or the deadline) until finalization nothing moves. After it,
only unclaimed winners move, and only by their owner directly, so every approval-based order is
dead. *Residual:* low. (a) still exists for at least one block, so the docs say to cancel open
offers as 200M approaches. *Coverage:* `test_seaport_afterFinalization_noOrderFills` and the other
Seaport fork tests (K), `test_transfers_frozenFromTheProofUntilFinalization`,
`test_transfers_frozenAfterTheDeadlineWithoutAProof`, `invariant_onlyLiveTicketsMove` (I, E/M).
Rehearsal: transfers refused while frozen and after finalization.

**T25. Escrow venues and pre-signed intents bypassing owner-only moves.** (L10)
A venue that holds listed tickets is their owner, so its own hand-over passes after finalization.
Likewise, an intent executed by a smart account or 7702 account that holds a ticket is an "owner"
move. *Residual:* low, user-side. The site never uses escrow venues, and the README warns.

**T26. Batch-buy griefing.**
One front-run slot can't sink a `buyMany`: taken or repeated slots are skipped and refunded. A
batch where every slot is taken reverts. *Coverage:* `test_buyMany_skipsTakenSlotsAndRefundsThem`,
`test_buyManyUnderpaidReverts`, `test_buyMany_rejectsEmptyBatch`.

### D. Off-chain and operations

**T27. Frontend compromise** (domain hijack, malicious build, a poisoned dependency, a hijacked
WalletConnect project).
*Impact:* users buy from or approve a fake contract, sign Seaport orders to an attacker, or are
shown false state. This is the most realistic way for *users* to lose money. *Mitigation:* the
pool address is published in several places; the release is built from the tag with its hashes and
IPFS CID published (LAUNCH.md §5, §8); `package-lock.json`; names are display-only; the contract
needs no frontend (Etherscan works). *Residual:* medium. The monitor can't see it.

**T28. Lying or failing RPC.**
A lying RPC can hide the crossing (so the site keeps selling and users buy late tickets) or show
fake state. It can't make a fake header verify: `rawHeader` checks the hash locally, and the
contract checks it on-chain. *Mitigation:* a dedicated RPC for the site; two monitors on
independent RPCs, each with fallbacks; the RPC staleness alert. *Residual:* low.

**T29. Wrong deploy, deployer key, impostor pools.**
*Mitigation:* a fresh hardware-wallet deployer with no powers after the deploy; the script's chain
and gas-limit guards; `VerifyDeployment` (bytecode equal to a fresh build with the same config, so
immutables, compiler settings and sources match; every parameter; fresh state; the EIP-2935 code;
the deploy block); Etherscan and Sourcify exact matches; the address published only after the
checks pass. Clones can copy the name and symbol, so the address is what counts. *Residual:* low.
*Coverage:* V was tested against good deploys (local, Sepolia fork) and bad ones (a tampered
metadata byte, a tampered constant, a wrong base price, a wrong expected threshold, no code, a
used pool).

**T30. Unknown contract bug, with no pause.**
*Mitigation:* the coverage listed here; no privileged code paths; small custom surface (the
marketplace was dropped for Seaport). In an incident: SEAL Safe Harbor lets whitehats rescue funds
to a published recovery address, plus communication (LAUNCH.md §7, §9). *Residual:* low to medium:
**not audited by a human**. Safe Harbor brings back a custodian (the recovery multisig) only in the
rescue case, and that has to be disclosed.

**T31. Monitoring blind spots.**
One monitor, one RPC, one webhook is one point of failure. *Mitigation:* two instances, separate
hosts and RPCs; `--once` exit codes for cron or a dead-man's switch; critical alerts repeat. The
rehearsal asserts every alert class against a live fork. *Residual:* low.

**T32. Late guesses once the schedule is announced.** (L7)
When client releases fix the gas-limit schedule (typically 4–5 weeks ahead), late buyers can guess
closely. *Residual:* **accepted**. The rising price makes those tickets cost more.

## 6. Accepted by design

- **Gas-limit manipulation is part of the game** (T4). Validators collectively decide the moment;
  the pool doesn't try to stop them.
- **No `block.gaslimit` checks on buys or transfers** (T5, L2). The limit can dip between
  qualifying blocks, so the check alone wouldn't hold. A proof is the signal; late tickets can't
  win.
- **Honest buys that land after the crossing lose their money** (no expiry parameter). The site
  stops selling at the first 200M block it sees.
- **The ~27h proof window** (T3, L1). Mitigated by incentives, `proveCrossingNow()`, the monitor
  and the runbook, not by code.
- **Fork risk** (T9, L5) and **stuck ETH** (T15, L8).
- **Front-running and whales** (T20, T21) and **announcement-driven guesses** (T32).
- **Payouts go to `msg.sender`** (T22). Simple and reentrancy-safe, but delegated accounts have
  to take care.
- **No human audit, no pause, no upgrade.**

## 7. Assurance and reviews: what covers what

| Method | Covers | Doesn't |
|---|---|---|
| Unit + gap tests (`MomentPool.t.sol`, `MomentPool.gaps.t.sol`, `HeaderLib.t.sol`) | every rule and revert path; boundaries found by mutation testing | unknown interactions |
| Fuzz (1000 runs) | price curve, winner search vs brute force, header round trip | — |
| Invariants (Foundry) + Echidna + Medusa, same 9 properties | solvency, payout bounds, slot exclusivity, sales stop, crossing only moves earlier, price bounds, freeze rule, only late tickets voided, winners exactly the closest | properties not written down |
| Symbolic proofs (`test/proofs/`) | "not before" count exact (≤ 4 tickets, any moment); each header field decodes for every 64-bit value | the bitmap search (doesn't finish) |
| Differential | header decoding vs the client on every fork since London plus Glamsterdam Sepolia; price vs exact maths | — |
| Mutation testing | test-suite strength: 1,982 mutants, all non-equivalent ones killed | — |
| Fork tests | the real EIP-2935 contract and mainnet headers; `proveCrossingNow` on a real block; Seaport and WETH | Glamsterdam on mainnet (not live yet) |
| Rehearsal (this work) | the real deploy script plus post-deploy check on a Glamsterdam chain; both proof paths; real 23-field headers via `BLOCKHASH` and EIP-2935; finalize, claim, refund; the monitor | Glamsterdam gas pricing (anvil runs Prague) |
| `VerifyDeployment` | the deployed bytecode and parameters | anything after launch |
| Slither | no reentrancy, unchecked-call, arbitrary-send or access-control findings | logic |
| AI reviews: eight Claude Fable (Nov 2026), plus GPT-6.1 Sol reviews | findings and their fixes: on-chain winner search (T18), `voidLate` and the transfer freeze (T5, T24), refundable seeds and the 512-group bound (T17, T13), owner-only moves after finalization (T24), `proveCrossingNow` (T3, T9), `NO_PROOF_DELAY` and the first-proof cut-off (T11), voids creating no storage (T13), `refundSeed(to)` (T17, T23), no refund to address zero, `finalize` stopping at late piles (T13) | — |

Note: the README says GPT-6.1 Sol reviewed **twice**; this task's brief says **three** times.
Reconcile the README before launch.

## 8. Recommendations (no contract changes)

1. Site: warn before `claim` and buys when the account has an unknown EIP-7702 delegation (T22).
2. Site: once a 200M block is seen, offer `proveCrossingNow()` as a one-click "close sales" next
   to Prove (T3, T5).
3. Ops: two monitors, two provers on call from 95% of the threshold, the no-site proof path
   rehearsed on mainnet blocks (LAUNCH.md §10).
4. Publish the frontend build hashes or IPFS CID and the Safe Harbor fact page with the payout
   commitment (T27, T30).
5. Fix `.gitignore`, which ignores `docs/`, so these documents ship with the tag.
