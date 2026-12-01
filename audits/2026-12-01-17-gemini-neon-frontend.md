# 17. Gemini 4 Neon, xhigh: frontend review, 2026-12-01

An AI review of the web frontend (`frontend/`), kept as the reviewer wrote it (local paths removed). Line numbers point at the code as it was at the time of the review, not the current code.

- **Result:** rated 1 critical, 3 high, 7 medium
- **What changed:** Fixed before launch (overlaps 16)

---

## Security and Correctness Review: `wen 200M?` Frontend

Findings are ranked from most severe to least severe. No files in `~/hobby/wen200m` were created, edited, or deleted.

---

### Findings

#### 1. [CRITICAL] Unbounded Seaport `tokenId` on offers crashes `render()` and permanently bricks every transaction button in the app
- **Where:** [seaport.ts:229-231](../frontend/src/seaport.ts#L229), [main.ts:156](../frontend/src/main.ts#L156), [main.ts:297-300](../frontend/src/main.ts#L297), [main.ts:1455-1458](../frontend/src/main.ts#L1455), [main.ts:1605](../frontend/src/main.ts#L1605), [main.ts:1614-1630](../frontend/src/main.ts#L1614), [main.ts:1653-1675](../frontend/src/main.ts#L1653), [main.ts:1706-1707](../frontend/src/main.ts#L1706), [main.ts:1767-1779](../frontend/src/main.ts#L1767), [main.ts:1996-1999](../frontend/src/main.ts#L1996)
- **What's wrong:**
  - `MarketIndex.check()` accepts an offer whenever `holder !== o.maker.toLowerCase()`, even when `holder` is `undefined` (i.e. `o.tokenId` has never been minted).
  - `renderMarket()` filters offers only by `o.tokenId < 1n << 64n`. Any `tokenId` in `[719_866_097_999n, 2^64 - 1]` computes `slotTime(Number(o.tokenId)) * 1000 > 8.64e15`, producing `Invalid Date`. Calling `f.utc(g)` (`Intl.DateTimeFormat.format`) and `f.clock(g)` (`Date.prototype.toISOString`) in `marketBoard()` and `marketStub()` throws an uncaught `RangeError: Invalid time value`.
  - Because `readPool()` stores `S.market = market.live` before `announceOrders()` throws (swallowed inside the market `try/catch`), every subsequent `render()` throws inside `renderMarket()` (preventing `renderBoard()` and `renderFoot()` from ever running).
  - Worse, both `run()` ([main.ts:297-300](../frontend/src/main.ts#L297)) and `runSteps()` ([main.ts:1455-1458](../frontend/src/main.ts#L1455)) add `key` to `S.pending` and call `render()` **before** entering `try { ... } finally { S.pending.delete(key); }`. Every action (`buy`, `buyCart`, `prove`, `voidLate`, `finalize`, `claim`, `listForSale`, `makeOffer`, `fillListing`, `acceptOffer`, `cancelOrder`) throws inside `render()` before reaching `writeContract`, permanently freezing the button on its spinner and leaking `key` in `S.pending`.
  - Related variants of the same bug:
    - Any offer for a non-existent `tokenId < 719_866_097_999n` still passes `MarketIndex.check()` and spams `#market` with phantom offers on unminted/impossible slots.
    - `announceOrders()` ([main.ts:1605](../frontend/src/main.ts#L1605)) does not filter `o.tokenId < 1n << 64n`, so any legitimate Seaport order on a `"not before"` ticket (`LATER_BASE + n`) throws `RangeError` there.
    - `#slots=` parsing ([main.ts:1997-1998](../frontend/src/main.ts#L1997)) and `pruneCart()` ([main.ts:1767-1779](../frontend/src/main.ts#L1767)) do not reject slots `>= deadline` or slots overflowing `Date`, so a shared link `#slots=1000000000000` crashes `render()` in `cartChips()`, and `#slots=<valid>,<past-deadline>` causes `buyMany` to revert `GuessAfterDeadline`.
- **Concrete failure scenario:** Anyone on mainnet submits one `Seaport.validate` tx posting a 1-wei WETH offer (`balance = 1 wei`, `allowance = 1 wei`) on `tokenId = 1_000_000_000_000` of `MomentPool` with a far-future `endTime`. Every visitor loads that order into `S.market`. Whenever any user clicks **Buy**, **Prove it** (since `tradable()` stays `true` until a proof lands on-chain), **Sell**, **Accept**, or **Cancel**, `run()`/`runSteps()` throws `RangeError` inside `render()`, sends no transaction, and locks the button permanently until a crossing is proven externally or the deadline passes.
- **Suggested fix:**
  1. In `MarketIndex.check()` ([seaport.ts:229-231](../frontend/src/seaport.ts#L229)), require the ticket to exist: `if (!holder) return false;`.
  2. In `announceOrders()` ([main.ts:1605](../frontend/src/main.ts#L1605)), read the ticket's `guess` from `index.tickets.get(o.tokenId)` instead of calling `slotTime(Number(o.tokenId))`.
  3. In `pruneCart()` and `#slots=` boot parsing, drop slots with `slotTime(s) >= Number(S.statics.deadline)` or outside safe `Date` bounds.
  4. In `run()` and `runSteps()`, move `render()` inside `try { ... }`, and isolate `renderMarket()` so a market rendering failure cannot break core pool actions.
- **How verified:** Ran a local Node check confirming `RangeError: Invalid time value` on `1_000_000_000_000n` in both `Intl.DateTimeFormat.format` and `Date.prototype.toISOString`, and traced the full call chain in `seaport.ts` and `main.ts`.

---

#### 2. [HIGH] Hidden uncancelled Seaport orders silently revive and drain user WETH or tickets on later approvals/wraps
- **Where:** [seaport.ts:191-233](../frontend/src/seaport.ts#L191), [main.ts:1481-1486](../frontend/src/main.ts#L1481), [main.ts:1510-1546](../frontend/src/main.ts#L1510), [main.ts:1562-1581](../frontend/src/main.ts#L1562), [main.ts:1583-1596](../frontend/src/main.ts#L1583)
- **What's wrong:**
  - `MarketIndex.check()` omits any order whose maker currently lacks WETH balance, WETH allowance, `isApprovedForAll(maker, SEAPORT)`, or ownership of the listed ticket. Those orders remain `validated` and uncancelled on Seaport for 120 days, yet the UI hides them completely and `cancelOrder()` only looks in `S.market` (live orders), giving users no visibility and no cancel button.
  - Because `makeOffer()` wraps ETH and approves WETH to Seaport, and `approveSeaport()` grants collection-wide `setApprovalForAll(SEAPORT, true)`, previously hidden orders immediately become fillable again:
    1. **WETH offer revival:** Wrapping ETH (`WETH.deposit`) and approving WETH (`WETH.approve`) for a new offer on Slot B revives any old uncancelled offer on Slot A that had disappeared only because the user's WETH balance/allowance dropped.
    2. **Listing revival via `setApprovalForAll`:** Approving Seaport to sell or accept an offer on Slot Y revives any old uncancelled cheap listing on Slot X that had disappeared after approval was revoked.
    3. **Stale listing left alive after accepting an offer:** If a seller lists Slot X at 0.01 ETH and then accepts a higher 0.05 WETH offer on Slot X, the 0.01 ETH listing is never cancelled; if they ever buy Slot X back within 120 days (with `isApprovedForAll` still `true`), the old 0.01 ETH listing becomes instantly fillable.
- **Concrete failure scenario:**
  - *Offer revival:* Alice posts a 0.5 WETH offer on Slot A (`endTime = +120d`), later spends/unwraps her WETH. The UI hides her offer and shows `"Make offer"` on Slot A. Weeks later, Slot A is off-pace and near worthless; Alice makes a 0.5 WETH offer on hot Slot B. Step 1 (`WETH.deposit(0.5)`) and Step 2 (`WETH.approve(SEAPORT, 0.5)`) confirm — before Step 3 even runs, Slot A's holder (or an MEV bot) fills Alice's old 0.5 WETH offer on Slot A, taking her 0.5 WETH.
  - *Listing revival:* Alice listed Slot X for 0.01 ETH, then revoked Seaport approval (the listing vanishes from the site). Weeks later Slot X is worth 1 ETH; Alice clicks **Accept** or **Sell** on Slot Y. `approveSeaport()` sends `setApprovalForAll(SEAPORT, true)` without warning; an MEV bot backruns it in the same block and buys Slot X for 0.01 ETH.
- **Suggested fix:**
  - Track and display all uncancelled, unexpired orders made by `S.account` (including currently inactive/unfunded/unapproved ones) with individual `Cancel` buttons and a `"Cancel all"` action (`Seaport.incrementCounter()`).
  - Before `WETH.deposit`/`WETH.approve` in `makeOffer()` and before `setApprovalForAll` in `approveSeaport()`, check for any uncancelled inactive orders by `account` that would become fillable and warn/prompt to cancel first.
  - Warn (or offer to cancel) when accepting an offer on a ticket for which the seller also has an uncancelled listing.
  - Consider single-token `approve(SEAPORT, tokenId)` instead of `setApprovalForAll(SEAPORT, true)` (updating `MarketIndex.check()` to also check `getApproved(tokenId)`), so trading Slot Y cannot unlock Slot X.
- **How verified:** Reasoned from `seaport.ts:191-233` and `main.ts:1481-1596` against Seaport 1.6 order semantics.

---

#### 3. [HIGH] Unproven 200M crossing can stay hidden for up to 60s (or after a dip), keeping primary and Seaport buys active after the moment has passed
- **Where:** [main.ts:147-172](../frontend/src/main.ts#L147), [main.ts:407-453](../frontend/src/main.ts#L407), [main.ts:1371-1376](../frontend/src/main.ts#L1371), [main.ts:1704-1722](../frontend/src/main.ts#L1704), [chain.ts:257-281](../frontend/src/chain.ts#L257)
- **What's wrong:** Four gaps undermine the safeguard that the site stops selling once a 200M block is on-chain:
  1. **60-second cooldown blinds the page to a live crossing ([main.ts:164-168](../frontend/src/main.ts#L164)):** Once `live.gasLimit >= 99%` of threshold (198M), `findEarliestCrossing` is throttled by `Date.now() - S.crossingCheckedAt > 60_000`. If the 200M block lands right after a check, `readPool()` already sees `live.gasLimit >= st.threshold` in `live`, yet skips crossing detection for up to 60s (~5 blocks) — leaving primary Buy buttons live and withholding `"Prove it"`. Neither `buy()` nor `buyCart()` checks `live.gasLimit >= st.threshold` or `S.crossing` after their own `readLive()` call.
  2. **Transient RPC error re-enables sales ([main.ts:148, 172](../frontend/src/main.ts#L148)):** `S.live = live` (with contract `salesOpen = true`) is assigned before `index.sync()` and `findEarliestCrossing()` run; line 172 mutates `live.salesOpen = false` only afterward. If any intermediate RPC call throws while an unproven crossing exists, `finally { render(); }` renders with `S.live.salesOpen === true`, re-showing Buy buttons.
  3. **Secondary trading stays open during an unproven crossing ([main.ts:1371-1376](../frontend/src/main.ts#L1371), [main.ts:1704](../frontend/src/main.ts#L1704)):** `tradable()` checks `live.crossingTime === 0n && now() < st.deadline`, ignoring `S.crossing` and `live.gasLimit >= st.threshold`. Even after primary sales are halted for a seen 200M block, Seaport **Buy**, **Accept**, **Sell**, and **Make offer** remain active. Also, `renderMarket()` never checks `tradable()`, so if `market.sync()` throws after a proof/finalization, stale `S.market` Buy/Accept cards stay visible.
  4. **Gas-limit dips below 99% hide unproven or earlier crossings ([main.ts:164-165](../frontend/src/main.ts#L164), [chain.ts:278](../frontend/src/chain.ts#L278)):** If the gas limit crosses 200M and dips below 198M (~11 blocks at −1/1024 per block), `near` becomes `false` so `findEarliestCrossing` never runs (neither to detect an unproven crossing nor to find an earlier block replacing a later proof). Even when `near` is `true`, `findEarliestCrossing` breaks on the first 64-block chunk with `max < 99%`, missing an earlier crossing separated by a dip; it also does not filter `b.timestamp >= deadline`, so a post-deadline block can mask a valid pre-deadline block before line 169 clears `S.crossing`.
- **Concrete failure scenario:** Gas limit is 198.5M; `readPool()` checks `findEarliestCrossing` (`null`, updates `S.crossingCheckedAt`). Twelve seconds later, block `N` hits 200M. For the next ~48 seconds, Alice sees live **Buy this slot** and Seaport **Buy** buttons; she buys a primary ticket (or a listed losing ticket). Because `boughtAt >= crossingTime`, her primary ticket is guaranteed late (`isLate == true`), can never win, and her ETH stays permanently in the pot; any losing Seaport listing she bought is worthless. Meanwhile no visitor sees **Prove it** until the 60s timer expires.
- **Suggested fix:**
  - Bypass the 60s throttle immediately whenever `live.gasLimit >= st.threshold` (or `S.blocks.at(-1)?.gasLimit >= st.threshold`) and `!S.crossing`.
  - Compute `salesOpen()` as a derived helper (`!!S.live?.salesOpen && !S.crossing && S.live.gasLimit < S.statics.threshold`) instead of mutating `live.salesOpen` in place; re-check `live.gasLimit >= st.threshold || !!S.crossing` inside `buy()` and `buyCart()` right after `readLive()`.
  - When `S.crossing` is detected (unproven), disable/hide **Buy** (listing), **Sell**, **Make offer**, and **Accept** across `#tuner` and `#market`, while **keeping Cancel offer / Cancel listing visible** (cancelling open offers before the proof is urgent). Guard `renderMarket()` with `tradable()`.
  - Pass `before = st.deadline` into `findEarliestCrossing` (skip `b.timestamp >= before`), remove the fragile `< 99%` early-exit when searching for an earlier proof (e.g. coarse-sample across the 8,000-block window), and keep checking for earlier blocks while `live.crossingTime !== 0n && !live.finalized` regardless of current `live.gasLimit`.
- **How verified:** Reasoned from `main.ts:147-172, 407-453, 1371-1376, 1704` and `chain.ts:257-281` against `MomentPool.sol:332-355`.

---

#### 4. [HIGH] Incomplete Seaport order validation in `classify()` and `stillFillable()` lets attackers hijack Best Offer / Cheapest Listing and bait `setApprovalForAll`
- **Where:** [seaport.ts:124-136](../frontend/src/seaport.ts#L124), [seaport.ts:144-161](../frontend/src/seaport.ts#L144), [seaport.ts:191-233](../frontend/src/seaport.ts#L191), [main.ts:1562-1581](../frontend/src/main.ts#L1562)
- **What's wrong:**
  - `classify()` checks only item types, token addresses, recipient, `orderType === 0`, `zone === zeroAddress`, and price `startAmount === endAmount`, omitting critical fields that Seaport `validate()` does not enforce but `fulfillOrder()` rejects:
    - `p.conduitKey === zeroHash` (both `MarketIndex.check()` and `stillFillable()` only check allowance/approval to `SEAPORT`, ignoring `p.conduitKey`);
    - `o.startAmount === 1n && o.endAmount === 1n` on listings and `c.startAmount === 1n && c.endAmount === 1n` on offers (otherwise `InvalidERC721TransferAmount`);
    - `c.token === zeroAddress && c.identifierOrCriteria === 0n` on listings and `o.identifierOrCriteria === 0n` on offers (otherwise `UnusedItemParameters`);
    - `price > 0n` (`0n` reverts `MissingItemAmount`, yet passes `balance >= 0n && allowance >= 0n` with zero WETH);
    - `p.totalOriginalConsiderationItems === 1n`.
  - Additionally, `acceptOffer()` ([main.ts:1567](../frontend/src/main.ts#L1567)) calls `stillFillable(client, o, now())`:
    - using local wall clock `now()` instead of `chainNow()`;
    - without checking `pool.transferable(o.tokenId)` or `pool.ownerOf(o.tokenId) === account` before sending `setApprovalForAll`;
    - outside `try/catch` and outside `S.pending` (so an RPC error becomes an unhandled rejection with no user feedback, and rapid double-clicks can overlap).
- **Concrete failure scenario:** An attacker holding 1 WETH approved to `SEAPORT` validates a 1 WETH offer on Bob's ticket with `p.conduitKey = 0x...01` (or `c.startAmount = 2n`, or `o.identifierOrCriteria = 1n`). `classify()`, `MarketIndex.check()`, and `stillFillable()` all pass. Bob sees `"Best offer: 1 ETH"` and `"Accept $3,000"`, hiding all real lower offers behind the primary Accept button. Clicking Accept passes `stillFillable()`, sends Step 1 (`setApprovalForAll(SEAPORT, true)` — costing gas and granting permanent collection-wide approval, potentially reviving hidden old listings), and then Step 2 (`fulfillOrder`) reverts. The same happens if a crossing was just proven between polls (`stillFillable` does not check `transferable`, so `setApprovalForAll` still executes before `fulfillOrder` reverts `NotTransferable`), or with a zero-WETH offer.
- **Suggested fix:**
  - Tighten `classify()` in `seaport.ts`: require `p.conduitKey === zeroHash`, `p.totalOriginalConsiderationItems === 1n`, ERC721 `startAmount === 1n && endAmount === 1n`, NATIVE `token === zeroAddress && identifierOrCriteria === 0n && startAmount > 0n`, and ERC20 `identifierOrCriteria === 0n && startAmount > 0n`.
  - In `acceptOffer()`, run the pre-approval check inside `runSteps` (or guarded by `S.pending` and `try/catch`), pass `await chainNow()` to `stillFillable()`, and also verify `transferable(o.tokenId) === true` and `ownerOf(o.tokenId) === account` before `approveSeaport`.
- **How verified:** Reasoned from `seaport.ts:124-233`, `main.ts:1562-1581`, and Seaport 1.6 `validate`/`fulfillOrder` behavior.

---

#### 5. [MEDIUM] Mobile/short-screen `#buybar` shows the single-slot mint price beside Seaport listing "Buy" and multi-slot cart "Buy N slots" buttons
- **Where:** [index.html:85-88](../frontend/index.html#L85), [main.ts:1361-1362](../frontend/src/main.ts#L1361), [main.ts:2078](../frontend/src/main.ts#L2078)
- **What's wrong:** `#buybar` displays `<span class="bb-price" data-meter-usd></span>`, which `tickMeters()` overwrites every second with `meterUsd()` — always the primary mint price of **1** slot. However, `renderPick()` puts the Seaport trade buttons (`[Make offer] [Buy]`) into `#bb-action` on taken/listed slots (`owner && !n`), and puts `Buy N slots` into `#bb-action` when a cart is active.
- **Concrete failure scenario:** On a phone (or short viewport), Alice taps a listed slot priced on Seaport at **0.5 ETH ($1,500)** while the pool's primary mint price is **0.0005 ETH ($1.50)**. The sticky bottom bar reads `Feb 11, 14:00:11 UTC  $1.50  [Make offer] [Buy]`. Clicking `Buy` triggers `fillListing` sending **0.5 ETH ($1,500)** — 1,000× the price displayed beside the button. Likewise, with 10 slots in a cart ($10 each), `#buybar` displays `10 slots  $10.00  [Buy 10 slots]` instead of `$100`.
- **Suggested fix:** Remove `data-meter-usd` from `#buybar` and set `#bb-price` explicitly according to the active mode: listing price (`moneyText(listing.price)`) for a listed slot, empty for an unlisted taken slot, cart total (`N * price`) for a cart, and `meterUsd()` only for a single primary slot.
- **How verified:** Reasoned from `index.html:85-88`, `main.ts:1361-1362`, and `main.ts:2078`.

---

#### 6. [MEDIUM] Proving the crossing while it is still the latest block fails simulation with `OutOfWindow` ("too old")
- **Where:** [main.ts:501-509](../frontend/src/main.ts#L501), [chain.ts:262](../frontend/src/chain.ts#L262), [HeaderLib.sol:41-42](../src/lib/HeaderLib.sol#L41)
- **What's wrong:** `findEarliestCrossing()` scans starting at `tip = await client.getBlockNumber()`. When the crossing block is the current head (`c.number === tip`), `prove()` runs `simulateContract` at `"latest"`, where `block.number === c.number`. `HeaderLib.canonicalHash(number)` checks `if (number >= block.number) revert OutOfWindow();`, so simulation reverts and `errors.ts:24` shows the contradictory message `"That block is too old to prove (more than ~27 hours ago)."` (The e2e test `03-settle.test.mjs` missed this because `buyDirect` mined block `N + 1` before clicking Prove.)
- **Concrete failure scenario:** Mainnet produces its first 200M block `N`. Within the ~12 seconds before block `N + 1` is mined, a user clicks **Prove it**. `simulateContract` reverts `OutOfWindow` against block `N`, no transaction is sent, and the UI tells the user the 5-second-old block is more than 27 hours old.
- **Suggested fix:** In `prove()`, if `c.number >= (await client.getBlockNumber())`, either wait for the next block / call `proveCrossingNow()` (when `live.gasLimit >= threshold`), or simulate against `blockTag: "pending"` rather than failing with a misleading `OutOfWindow` error.
- **How verified:** Reasoned from `main.ts:501-509`, `chain.ts:262`, `HeaderLib.sol:41-42`, and `errors.ts:24`.

---

#### 7. [MEDIUM] Instant dial jumps (`prefers-reduced-motion`, `#ballot-time`, arrow keys/wheel) report `tuner.moving === false` before `S.pick` updates, and `+ Add` ignores `tuner.moving`
- **Where:** [tuner.ts:163-167](../frontend/src/tuner.ts#L163), [tuner.ts:648-664](../frontend/src/tuner.ts#L648), [tuner.ts:691-693](../frontend/src/tuner.ts#L691), [main.ts:411](../frontend/src/main.ts#L411), [main.ts:738-745](../frontend/src/main.ts#L738)
- **What's wrong:**
  - In `tuner.set(t, glide)` ([tuner.ts:655-663](../frontend/src/tuner.ts#L655)), whenever `!glide || reduceMotion` (every user with OS "Reduce motion" enabled, plus `#ballot-time` edits and `tuner.step()` from arrow keys or the thumbwheel), `mode` is immediately set to `"idle"` and `c` is updated, **but `onTune(c)` (which updates `S.pick`) is deferred to `requestAnimationFrame`**. Until the next frame fires, `tuner.moving` is `false` while `S.pick` still holds the previous slot.
  - Independently, `cart-add` ([main.ts:738-745](../frontend/src/main.ts#L738)) does not check `if (tuner.moving)` at all.
- **Concrete failure scenario:**
  1. A user with `prefers-reduced-motion: reduce` is on Slot A, types Slot B into `#ballot-slot`, and clicks **Buy this slot**. On `mousedown`, `#ballot-slot` blurs and fires `change` -> `tuner.set(slotTime(B), true)` -> sets `c = slotTime(B)`, `mode = "idle"`, defers `onTune` to `rAF`. When `click` fires before the `rAF` tick, `buy()` sees `tuner.moving === false`, reads stale `S.pick === A`, and sends `buy(A)` instead of `buy(B)`.
  2. Any user types Slot B into `#ballot-slot` and quickly clicks **+ Add** while the dial glides -> `cart-add` freezes the dial on an intermediate slot and puts the wrong slot in their cart.
- **Suggested fix:** Call `onTune(c)` synchronously (and update `lastC = c`) in `tuner.set()` when jumping immediately (`!glide || reduceMotion`), or define `get moving() { return mode !== "idle" || lastC !== c; }`. Check `if (tuner.moving) return;` in `cart-add`, `listForSale`, and `makeOffer`.
- **How verified:** Reasoned from `tuner.ts:163-167, 648-664, 691-693` and `main.ts:411, 738-745`.

---

#### 8. [MEDIUM] Global Seaport `OrderValidated` scanning, sequential 9k-block catch-up, and zero-confirmation cursors degrade or drop events on mainnet
- **Where:** [seaport.ts:138](../frontend/src/seaport.ts#L138), [seaport.ts:172-182](../frontend/src/seaport.ts#L172), [chain.ts:142](../frontend/src/chain.ts#L142), [chain.ts:154-177](../frontend/src/chain.ts#L154), [config.ts:17](../frontend/src/config.ts#L17)
- **What's wrong:**
  - Seaport 1.6's `OrderValidated(bytes32 orderHash, OrderParameters orderParameters)` has **no indexed fields**. `MarketIndex.sync()` fetches **all `OrderValidated` events across every NFT collection on Ethereum mainnet** in sequential 9,000-block chunks from `DEPLOY_BLOCK` to tip. Over 9 months (~1.95M blocks ≈ 217 chunks), fresh page loads issue ~217 sequential Seaport `getLogs` requests plus ~434 sequential pool `getLogs` requests (`Bought` + `Transfer`). If any single 9,000-block Seaport chunk exceeds an RPC's log-count limit (commonly 10k logs) or times out, `market.sync()` throws (swallowed at [main.ts:158](../frontend/src/main.ts#L158)) and `market.next` wedges permanently at that chunk, blocking all later orders. Meanwhile `TicketIndex.sync()` gates `indexReady = true`, hiding the tuner until all chunks finish (and leaving `VITE_DEPLOY_BLOCK` at its default `0` attempts a 26.5M-block scan).
  - Both `TicketIndex.sync()` and `MarketIndex.sync()` advance `this.next = live.blockNumber + 1n` on the 0-confirmation tip with no rollback window. On a 1-block reorg or when a load-balanced RPC answers `getBlock()` at block `B` and `getLogs(B, B)` from a replica at `B - 1` (returning `[]`), all `Bought`, `Transfer`, and `OrderValidated` logs in block `B` are permanently skipped for the session, and orphaned tickets/owners remain stuck in memory.
- **Concrete failure scenario:**
  1. Months after launch, a busy Seaport window exceeds the RPC's `eth_getLogs` response cap in a 9,000-block slice -> `market.sync()` fails silently on every poll -> no new listings or offers ever appear.
  2. Alice buys a slot in block `B`; a load-balanced RPC serves `getBlock()` = `B` and `getLogs(B, B)` = `[]`. `TicketIndex.next` advances to `B + 1`. Alice's slot never appears in `#mine` and still shows as available on the dial until she reloads.
- **Suggested fix:**
  - Adaptively halve the chunk size when `getLogs` fails with range/limit/timeout errors so `MarketIndex.sync` and `TicketIndex.sync` cannot wedge on a dense block range; combine `Bought` and `Transfer` into one `getLogs` call per chunk and fetch historical chunks with bounded concurrency (plus optional IndexedDB caching).
  - Re-scan a small safety tail (e.g. `max(fromBlock, this.next - 6n)`) on each sync and track block hashes (or verify reorged tips) so 1-block reorgs and RPC replica lag cannot permanently drop events.
  - Refuse or loudly warn if `CHAIN_ID === 1 && DEPLOY_BLOCK === 0n`.
- **How verified:** Reasoned from `seaport.ts:31, 138, 172-182`, `chain.ts:142, 154-177`, and `main.ts:149-161`.

---

#### 9. [MEDIUM] After finalization, `readTicketFlags()` queries every `closest()` winner every 4s without multicall, breaking "Claim" when many "not before" tickets win
- **Where:** [main.ts:174-177](../frontend/src/main.ts#L174), [main.ts:263-267](../frontend/src/main.ts#L263), [main.ts:1902](../frontend/src/main.ts#L1902), [chain.ts:122-134](../frontend/src/chain.ts#L122)
- **What's wrong:** `S.flags` is only ever read for `mine()` tickets (`canClaim` and `renderMine`). Yet `main.ts:175` passes `[...closest().map(t => t.id), ...mine().map(t => t.id)]` to `readTicketFlags()`, which runs `2 × ids.length` un-multicalled `readContract` calls (at `batchSize: 3`) on every 4-second poll. If `"not before Aug 31"` wins (`laterWins === true`) with hundreds of holders, `closest()` contains all of them — triggering hundreds of HTTP requests every 4 seconds. When the RPC rate-limits those requests, `readPool()` catches the error before assigning `S.flags`, so `canClaim(t)` returns `false` and no winner sees a **Claim** button.
- **Concrete failure scenario:** No 200M block lands before Aug 31, 2027, and 500 `"not before"` tickets were bought in time. After `finalize()`, every visitor's browser sends 1,000 `eth_call`s (334 HTTP requests) every 4 seconds; the RPC returns HTTP 429; `S.flags` stays empty; winners cannot claim through the UI.
- **Suggested fix:** Pass only `mine().map(t => t.id)` to `readTicketFlags()` and use `client.multicall` (or compute `winner` directly from `S.live` as `closest()` already does and only multicall `claimed(id)` for the connected user's winning tickets).
- **How verified:** Grepped all `S.flags` references in `frontend/src/` and inspected `chain.ts:122-134` and `main.ts:174-177`.

---

#### 10. [MEDIUM] Disqualified late tickets remain in territory windows and "The moment falls in X's window", and listing/tuner window lengths include past time
- **Where:** [main.ts:180](../frontend/src/main.ts#L180), [main.ts:1108-1139](../frontend/src/main.ts#L1108), [main.ts:1242-1249](../frontend/src/main.ts#L1242), [main.ts:1298](../frontend/src/main.ts#L1298), [main.ts:1617](../frontend/src/main.ts#L1617), [main.ts:1896](../frontend/src/main.ts#L1896), [main.ts:1919](../frontend/src/main.ts#L1919), [main.ts:1965](../frontend/src/main.ts#L1965)
- **What's wrong:**
  - `stakes()` and `myWindows()` never exclude late tickets (`isLate == true`, which `MomentPool.sol` disqualifies), and `main.ts:180` clears `S.late = []` after finalization. Consequently, both between proof and finalization and **after finalization**, `renderTuner()` announces `"The moment falls in <late sniper>'s window"`, `renderMine()` puts `"it landed here"` on the disqualified late ticket's card (with no `"late/void"` badge) instead of the true winner's card, and `renderBoard()` displays late tickets next to `"The moment"` with no late marker.
  - Separately, `renderPick()` ([main.ts:1298](../frontend/src/main.ts#L1298)) and `marketStub()` ([main.ts:1617](../frontend/src/main.ts#L1617)) compute window length from `from ?? Date.now() / 1000` without clamping `Math.max(from, Date.now() / 1000)` (unlike `myWindows`, `tuner.ts`, and `cartCoverage`). When the nearest earlier guess is in the past, the tuner and Seaport listing cards overstate the remaining winnable window by including already-elapsed time.
- **Concrete failure scenario:**
  1. A sniper buys a late slot closer to the 200M block than Alice's valid ticket. After proving and even after finalizing, the page tells everyone `"The moment falls in <sniper>'s window"` and marks the sniper's losing card `"it landed here"`.
  2. In March 2027, the previous guess sits in January 2027. A seller lists a March 15 slot on Seaport; its Market card advertises a ~45-day window even though ~30 of those days have already passed.
- **Suggested fix:** Exclude late tickets from `stakes()`/`myWindows()` once `crossingTime !== 0n` (and when finalized, drive `"The moment falls in..."` and `"it landed here"` from `closest()`), label late tickets clearly in `#mine` and `#all`, and clamp `from` to `Date.now() / 1000` at `main.ts:1298` and `main.ts:1617`.
- **How verified:** Reasoned from `main.ts` against `MomentPool.sol:353-355, 422-450`.

---

#### 11. [MEDIUM] Market cards hide the ETH/WETH price when USD is loaded, and trade errors/inputs are lost across `#market`, `#mine`, and `carryOn()` chain switches
- **Where:** [main.ts:573-576](../frontend/src/main.ts#L573), [main.ts:686](../frontend/src/main.ts#L686), [main.ts:1305](../frontend/src/main.ts#L1305), [main.ts:1358-1360](../frontend/src/main.ts#L1358), [main.ts:1414-1435](../frontend/src/main.ts#L1414), [main.ts:1622-1626](../frontend/src/main.ts#L1622), [main.ts:1908](../frontend/src/main.ts#L1908)
- **What's wrong:**
  1. **USD-only pricing on Market cards ([main.ts:1626](../frontend/src/main.ts#L1626)):** Whenever Chainlink ETH/USD is loaded (valid for up to 6 hours of staleness per [chain.ts:371](../frontend/src/chain.ts#L371)), a Market card shows only a rounded USD sticker (e.g. `"$50"`) with neither the ETH/WETH amount nor the `WETH` unit; similarly `main.ts:1305` still reads `"Best offer: 0.02 ETH ($50)"` instead of `WETH`, and Accept buttons say `"Accept $50"` or `"Accept"`.
  2. **`#trade-amount` wiped during chain switch / connect ([main.ts:575, 1358, 1433](../frontend/src/main.ts#L1358)):** When a wrong-chain (or disconnected) user types a price in `#trade-amount` and clicks `"List for sale"` / `"Post offer"`, `chainChanged` triggers `render()` -> `renderPick()`. Because `action()` changes from `data-act="ready"` to `data-act="offer"`, `setHTML("trade-form", ...)` replaces `#trade-form`'s HTML and wipes `<input id="trade-amount">` to `""` right before `carryOn()` invokes `makeOffer()` / `listForSale()`, failing with `"Enter an amount in ETH."`.
  3. **Swallowed `carryOn()` errors ([main.ts:686](../frontend/src/main.ts#L686)):** If a chain switch fails/is rejected for `fill:*`, `accept:*`, `list`, or `offer`, `carryOn()` writes the error to `S.errors.set(next, ...)`, which is never rendered anywhere (only `"cart"`, `"buy"`, `"trade"` are rendered in `#ballot-feedback`).
  4. **Off-screen feedback & unguarded Cancel buttons ([main.ts:1360, 1416, 1422, 1622](../frontend/src/main.ts#L1622)):** Clicking **Buy**, **Accept**, or **Cancel** in `#market` or **Accept** in `#mine` writes status/errors only to `#ballot-feedback` inside `#tuner` above the fold. Cancel buttons also bypass `action()`, so on the wrong chain they throw a raw viem `ChainMismatchError` instead of prompting a chain switch, and show no disabled/spinner state while pending.
- **Concrete failure scenario:** A user on Base opens a slot, clicks **Make offer**, types `0.05`, and clicks **Post offer**. After approving the switch to mainnet, `chainChanged` re-renders `#trade-form`, erasing `0.05`, and the page errors with `"Enter an amount in ETH."`. If they instead reject the chain switch, no error is shown at all.
- **Suggested fix:** Show exact ETH/WETH alongside USD on Market stubs and `"WETH"` in `main.ts:1305`; persist the typed trade input value in `S` across re-renders; normalize trade keys to `"trade"` in `carryOn()`/`startConnect()`; route Cancel buttons through `action()`; and render trade feedback inline (or in a toast) when triggered from `#market` or `#mine`.
- **How verified:** Reasoned directly from `main.ts:573-576, 673-695, 1305, 1358-1360, 1414-1435, 1622-1626, 1908`.

---

#### 12. [LOW] Seller names under the dial next to "Buy" and "Make offer" omit the short address
- **Where:** [main.ts:1314-1315](../frontend/src/main.ts#L1314) (compare [main.ts:1305, 1395-1400, 1625](../frontend/src/main.ts#L1395))
- **What's wrong:** `nameAndAddr()` was added so a `.gwei`/`.wei` name (which outranks `.eth` in `names.ts:14`) always displays with the short address wherever money moves. It is used for offers (`main.ts:1305`) and `#market` stubs (`main.ts:1625`), but lines 1314–1315 directly next to the tuner's **Buy** and **Make offer** buttons still call `addr(owner)`, rendering only the resolved name with no address visible unless hovered.
- **Concrete failure scenario:** Someone registers `vitalik.gwei` (forward-verified, ENSIP-15 valid), buys a slot, and lists it at a premium. Right next to the tuner's **Buy** button, the page reads `"vitalik.gwei sells it for 0.5 ETH"` with no short address alongside it.
- **Suggested fix:** Render `name (0x1234…5678)` inside the explorer link at `main.ts:1314-1315` (and link the address in `main.ts:1305`).
- **How verified:** Reasoned from `main.ts:803-807, 1305, 1314-1315, 1395-1400` and `names.ts:14`.

---

#### 13. [LOW] Wallet lifecycle edge cases: empty `eth_requestAccounts`, stale `connectWith` race, unescaped `S.account` in modal, missing WalletConnect `disconnect` listener
- **Where:** [wallet.ts:75-94](../frontend/src/wallet.ts#L75), [wallet.ts:113-117](../frontend/src/wallet.ts#L113), [wallet.ts:131-143](../frontend/src/wallet.ts#L131), [main.ts:597-638](../frontend/src/main.ts#L597), [main.ts:886](../frontend/src/main.ts#L886)
- **What's wrong:**
  1. `connect()` ([wallet.ts:114](../frontend/src/wallet.ts#L114)) does not check `if (!account)` or `isAddress(account)` (unlike `authorized()` at line 122). If a wallet resolves `eth_requestAccounts` with `[]`, `S.account` becomes `undefined` and crashes `f.short(a)`. Also, `main.ts:886` interpolates `S.account` raw (`<div class="wm-addr">${a}</div>`) without `f.esc(a)` (relevant for defense-in-depth with remote WalletConnect peers).
  2. `closeWalletModal(true)` resets `S.connecting = null` ([main.ts:600](../frontend/src/main.ts#L600)) without invalidating an in-flight `connectWith()` promise. Starting a second wallet connection lets the earlier prompt later overwrite `S.provider`/`S.account` or pop open an error modal over the active connection.
  3. `listen()` ([wallet.ts:131-143](../frontend/src/wallet.ts#L131)) does not listen to `"disconnect"`; if a user terminates a WalletConnect session from their phone wallet, the UI remains stuck showing `"Connected via WalletConnect"` until a send fails.
  4. In `loadWalletConnect()` ([wallet.ts:82-86](../frontend/src/wallet.ts#L82)), if `onload` fires without `mod?.EthereumProvider`, `wcScript` is not reset to `null`, permanently breaking retries until reload.
  5. When a disconnected user on the wrong chain clicks an action button, `connectWith()` ([main.ts:625](../frontend/src/main.ts#L625)) calls `switchChain` (swallowing rejection) and then immediately calls `carryOn()` ([main.ts:630, 679](../frontend/src/main.ts#L679)), triggering two back-to-back chain-switch popups if the first is rejected.
- **Concrete failure scenario:** User clicks MetaMask, closes the modal, connects Rabby, and rejects the lingering MetaMask popup -> the first `connectWith` catches the rejection and pops open the error modal over Rabby (or if approved, silently switches the active wallet back to MetaMask).
- **Suggested fix:** Validate `account && isAddress(account)` in `connect()`, `authorized()`, and `accountsChanged`; escape `${f.esc(a)}` at `main.ts:886`; guard `connectWith()` with an incrementing sequence counter; subscribe to `"disconnect"` for WalletConnect sessions; clear `wcScript = null` in the `onload` failure branch; skip `switchChain` in `connectWith()` when `S.after` is set so `carryOn()` asks once.
- **How verified:** Reasoned from `wallet.ts:75-143` and `main.ts:597-638, 886`.

---

#### 14. [LOW] Wall-clock vs chain-time checks, stale `txLink` on sped-up transactions, vanishing `finalize`/`void` receipts, cart edge cases, and hardcoded `BEACON_GENESIS`
- **Where:** [main.ts:306](../frontend/src/main.ts#L306), [main.ts:433-452](../frontend/src/main.ts#L433), [main.ts:1375](../frontend/src/main.ts#L1375), [main.ts:1786-1818](../frontend/src/main.ts#L1786), [config.ts:24-26](../frontend/src/config.ts#L24), [chain.ts:19-38](../frontend/src/chain.ts#L19)
- **What's wrong:**
  1. `renderResolve()` ([main.ts:1786, 1792, 1807](../frontend/src/main.ts#L1786)) and `tradable()` ([main.ts:1375](../frontend/src/main.ts#L1375)) use browser wall clock `now()` instead of `live.blockTime`. A fast client clock shows **Finalize** early (reverting `NotFinalizable`); a slow clock keeps `tradable()` true past `deadline` or hides **Finalize** when due.
  2. `run()` ([main.ts:306](../frontend/src/main.ts#L306)) uses `txLink(hash)` (the original submitted hash) instead of `txLink(receipt.transactionHash)`. When a user speeds up (`repriced`) a pending transaction, `"View transaction"` links to the dropped hash.
  3. `renderResolve()` renders `feedback("finalize")` only inside `if (!live.finalized)` ([main.ts:1808](../frontend/src/main.ts#L1808)) and `feedback("void")` only while `lateSlots.length >= 1000` ([main.ts:1804](../frontend/src/main.ts#L1804)), so success notes and tx links vanish immediately upon confirmation (the remaining half of BUG-6). Also, when finalized with `winnerCount === 0n` (no valid tickets), `#resolve` hides completely with no `"No winning tickets"` message and no `refundSeed(to)` UI for seeders.
  4. In `buyCart()`: [main.ts:437](../frontend/src/main.ts#L437) deletes `S.notes.get("cart")` immediately after `pruneCart()` set it on line 433; line 443 shares `slots[0]` even if `slots[0]` was front-run and skipped; and line 452 (`setCart([])`) clears any new slots added while the tx was confirming.
  5. `config.ts:24-26` derives `BEACON_GENESIS` and `SLOT_SECONDS` from `CHAIN_ID` instead of reading `genesisTime()` and `slotSeconds()` in `readStatics()` (breaks any rehearsal/fork whose `genesisTime` differs from mainnet's, e.g. Sepolia fork on chain 31337).
- **Concrete failure scenario:** User speeds up a stuck `buy` tx -> receipt lands -> `"View transaction"` opens a dropped-tx page on Etherscan. User with a 1-minute fast system clock clicks **Finalize** -> tx reverts `NotFinalizable`. User adds a new slot to cart while a prior `buyMany` is confirming -> confirmation wipes the newly added slot.
- **Suggested fix:** Compare on-chain deadlines against `live.blockTime`; pass `receipt.transactionHash` to `txLink`; render `feedback("finalize")` and `feedback("void")` outside their conditional blocks and show a `"No winning tickets"` / `refundSeed` section when `finalized && winnerCount === 0n`; preserve `pruneCart` notices, share the first actually bought log, and remove only the submitted `slots` from `S.cart`; read `genesisTime` and `slotSeconds` from the contract in `readStatics()`.
- **How verified:** Reasoned directly from `main.ts`, `chain.ts`, and `config.ts`.

---

#### 15. [INFO] Supply chain, CSP, IPFS hosting, and launch config hardening
- **Where:** [index.html:3-18](../frontend/index.html#L3), [wallet.ts:69-70](../frontend/src/wallet.ts#L69), [package.json:12-22](../frontend/package.json#L12), [vite.config.ts:12-28](../frontend/vite.config.ts#L12), [main.ts:403](../frontend/src/main.ts#L403), [config.ts:6, 15, 17](../frontend/src/config.ts#L6), [.env.example:6](../frontend/.env.example#L6)
- **What's wrong:**
  1. **No CSP / clickjacking protection:** `index.html` defines no `<meta http-equiv="Content-Security-Policy">` (important especially on IPFS where custom HTTP headers cannot be set), and deployment docs do not mention `frame-ancestors 'none'` / `X-Frame-Options: DENY` to prevent clickjacking over Buy/Approve/Claim buttons.
  2. **Aged WalletConnect CDN bundle ([wallet.ts:69-70](../frontend/src/wallet.ts#L69)):** Dynamically loads `@walletconnect/ethereum-provider@2.10.0` (from Sept 2023) from `cdn.jsdelivr.net`. SRI (`sha384-...` + `crossOrigin="anonymous"`) protects byte integrity, but a 3-year-old build risks WalletConnect/Reown relay or mobile-wallet compatibility issues and precludes `script-src 'self'`. Also remember `WALLETCONNECT_PROJECT_ID` defaults to the `gwei-names` project ([config.ts:15](../frontend/src/config.ts#L15)); ensure the live domain is allowlisted or overridden.
  3. **IPFS path-gateway breakage ([vite.config.ts](../frontend/vite.config.ts#L12), [index.html:15-17](../frontend/index.html#L15), [main.ts:403](../frontend/src/main.ts#L403)):** Both `frontend/README.md` and `docs/LAUNCH.md` describe deploying `dist/` to IPFS, yet Vite uses default `base: "/"`, favicons use root-absolute `/favicon*`, and `shareLink()` drops `location.pathname` (`${location.origin}/`). On IPFS path gateways (`/ipfs/<CID>/`), scripts/styles 404 and share links break.
  4. **Config & dependency hygiene:** `package.json` uses `^` ranges for `viem`/`vite`/etc. (though `package-lock.json` pins all transitive packages with integrity hashes — verified 0 missing); `.env.example` still lists `https://eth.drpc.org` which `e2e/README.md` warns 429s under load; `POOL` is not validated with `isAddress()` (`"0x..."` triggers RPC errors rather than the config notice); and the EIP-7702 delegation warning before `claim`/`buy` recommended in `docs/THREAT_MODEL.md` §8 is not yet implemented in `frontend/src/`.
- **Suggested fix:** Add a `<meta>` CSP (`object-src 'none'; base-uri 'self'; script-src 'self' https://cdn.jsdelivr.net` or bundle a current WalletConnect version and use `script-src 'self'`) plus `frame-ancestors 'none'` at the web host; test WalletConnect on mainnet before launch; set `base: "./"`, relative favicon paths, and preserve `location.pathname` in `shareLink()`; pin exact versions in `package.json`; validate `isAddress(POOL)`; and consider adding the `eth_getCode` `0xef0100` EIP-7702 warning before `claim` and `buy`.
- **How verified:** Inspected all config files, ran a local Node script checking `package-lock.json` integrity hashes, and ran `tsc --noEmit` + `vite build` (clean build, 0 TS errors).

---

### Checked and Found Correct

- **Contract ABI, addresses, and core math:** `SEAPORT` (`0x0000000000000068F116a894984e2DB1123eB395`), `WETH` (`0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2`), `MULTICALL3`, and `ETH_USD_FEED` match canonical mainnet deployments and `test/MomentPool.seaport.t.sol`. Primary buy headroom (`+1%`, covering ~2h 24m of exponential price rise) and `buyMany` totals match `MomentPool.sol`'s refund behavior. `closest()` (`main.ts:252-261`) matches `MomentPool.isWinner()` exactly, including `LATER_BASE` + `laterCounted` and tie handling.
- **Header RLP reconstruction (`chain.ts:284-347`):** All 23 header fields through Glamsterdam (`blockAccessListHash`, `slotNumber`) are in canonical RLP order, integer `0` encodes as empty bytes `"0x"`, `rawHeader()` checks `keccak256(rebuilt) === block.hash` locally before returning, and falls back to hash-verified `debug_getRawHeader`.
- **Seaport order construction by the frontend (`seaport.ts:82-121`):** Frontend-created listings and offers use `FULL_OPEN` (`orderType = 0`), `zone = 0`, `conduitKey = 0`, 256-bit `crypto.getRandomValues` salt, exact recipient (`seller`/`bidder`), `totalOriginalConsiderationItems = 1n`, and on-chain `validate()` with zero off-chain signature prompts. `fulfillOrder` in `fillListing()` sends `value = o.price` and `acceptOffer()` sends `value = 0`.
- **No XSS from on-chain / ENS / GNS / wallet strings:** Every `innerHTML`/`setHTML` sink was audited. Resolved names (`addr`, `nameAndAddr`, `renderWallet`, `renderWalletModal`, `tuner.ts:379`), EIP-6963 `info.name`/`info.icon`/`w.key`, error strings (`feedback`), and URLs (`shareLink` via `encodeURIComponent`) are properly escaped with `f.esc()` (`& < > " '`), `safeIcon` restricts icons to `data:image/` or `https://` inside `<img>`, and `tokenURI()` is never rendered.
- **Name verification and CCIP-Read disablement (`names.ts` + `@1001-digital/ethereum-names`):** Verified in `node_modules/@1001-digital/ethereum-names/dist/index.js` that both `lookup()` and `reverseAll()` forward-verify reverse records when `verify: true`, `names.ts` enforces ENSIP-15 `normalize(name) === name` before display, and verified in `node_modules/viem/_esm/actions/public/call.js` that `ccipRead: false` suppresses off-chain CCIP-Read gateways even with `batch: { multicall: true }`.
- **Chain enforcement on writes & replaced transactions:** Verified in `node_modules/viem/_esm/actions/wallet/sendTransaction.js` that `walletClient.writeContract` runs `assertCurrentChain` against the provider's live `eth_chainId` before sending. `confirmed()` properly catches `cancelled`, `replaced`, and reverted receipts via viem's `onReplaced` callback while allowing `repriced` speed-ups.
- **Token handling in dev proxy (`vite.config.ts`) & build health:** `MAINNET_RPC_TOKEN` is server-only (not `VITE_`-prefixed) and never bundled into `dist/`. `tsc --noEmit` and `vite build` pass cleanly, and every entry in `package-lock.json` carries an integrity hash.
