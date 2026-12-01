# 18. Gemini 4 Carbon, high: frontend review, 2026-12-01

An AI review of the web frontend (`frontend/`), kept as the reviewer wrote it (local paths removed). Line numbers point at the code as it was at the time of the review, not the current code.

- **Result:** rated 4 high, 5 medium
- **What changed:** Fixed before launch (overlaps 16)

---

Below are the findings from a security and correctness review of [`frontend/`](../frontend) against [`src/MomentPool.sol`](../src/MomentPool.sol) and [`README.md`](../README.md), ranked most severe first. No files in the repository were modified.

---

## Findings

### 1. [HIGH] Dormant ("zombie") Seaport orders remain live on-chain, vanish from the UI so makers cannot cancel them, and silently resurrect to drain NFTs or WETH
- **Where:** [frontend/src/seaport.ts:225-232](../frontend/src/seaport.ts#L225-L232), [frontend/src/main.ts:1548-1596](../frontend/src/main.ts#L1548-L1596), [frontend/src/main.ts:1413-1425](../frontend/src/main.ts#L1413-L1425)
- **What's wrong:**
  Orders are validated on Seaport with a 120-day expiry (`ORDER_LIFETIME`), backed by persistent `setApprovalForAll(SEAPORT, true)` for tickets and cumulative `WETH.approve(SEAPORT, ...)` for offers.
  1. Neither `acceptOffer()` (when a seller with an open ETH listing accepts a WETH offer instead) nor `fillListing()` (when a bidder with an open WETH offer buys the slot's ETH listing instead) cancels the maker's existing order on that `tokenId`.
  2. `MarketIndex.check()` filters `this.live` (`S.market`) strictly to *currently fillable* orders (`holder === maker && approved` for listings; `holder !== maker && balance >= price && allowance >= price` for offers), and `cancelOrder()` ([frontend/src/main.ts:1584](../frontend/src/main.ts#L1584)) looks up hashes only in `S.market`. Any validated order that is temporarily unbacked (NFT sold/transferred away, approval revoked, or WETH spent/unwrapped) disappears from the UI—so the user cannot see or cancel it—while staying `isValidated = true` on Seaport for up to 120 days.
- **Concrete failure scenarios:**
  - *Zombie offer self-drain:* Carol posts a `0.5 WETH` offer on Slot `S`. Instead of accepting, the owner lists Slot `S` for `0.45 ETH` and Carol clicks **Buy** (`fillListing`). Because `holder === Carol`, `MarketIndex.check()` (`holder !== o.maker`) hides Carol's `0.5 WETH` offer (`Cancel offer` disappears), while her `0.5 WETH` balance and Seaport allowance remain untouched. Weeks later, the gas-limit trajectory moves away from Slot `S`, making it nearly worthless; Carol sells Slot `S` for `0.05 ETH`. The moment Slot `S` leaves Carol's wallet (even atomically in the buyer's bundle), `holder !== Carol` becomes true again and the buyer immediately fills Carol's dormant `0.5 WETH` offer—selling the worthless slot right back to Carol and extracting **`0.45 ETH`** net from her wallet. (The same happens if Carol unwraps WETH so her offer disappears from the UI, then wraps WETH weeks later for another slot or dapp.)
  - *Zombie listing snipe:* Alice lists Slot `S` for `0.01 ETH` early on, then sells it by accepting a `0.02 WETH` offer (`acceptOffer` leaves the `0.01 ETH` listing uncancelled). Months later Slot `S` becomes the favourite for a `50 ETH` pot and Alice buys Slot `S` back for `5 ETH` (or moves it back from cold storage). Because `isApprovedForAll(Alice, SEAPORT)` is still `true` and her 120-day `0.01 ETH` listing was never cancelled, an MEV bot immediately snipes Slot `S` via `fulfillOrder` for `0.01 ETH`.
- **Suggested fix:**
  1. Track and expose the connected `account`'s own *validated, uncancelled, unfilled, unexpired* orders on `MarketIndex` even when currently unbacked (`holder !== maker`, missing approval, or low WETH), and render them in **Your tickets** / **Market** with **Cancel** (plus a "Cancel all orders" button calling `Seaport.incrementCounter()`).
  2. When running `acceptOffer(hash)`, if `account` has an uncancelled validated listing for `o.tokenId`, cancel it in `runSteps` (or warn/prompt); when running `fillListing(hash)`, if `account` has an uncancelled validated offer for `o.tokenId`, cancel it too.
- **How verified:** Reasoned out from `seaport.ts`, `main.ts`, and Seaport 1.6 `OrderValidator` / `OrderFulfiller` rules.

---

### 2. [HIGH] Sticky mobile `#buybar` displays the single-ticket pool mint price right next to a Seaport `Buy` button (or multi-slot cart button) that charges arbitrary ETH
- **Where:** [frontend/index.html:85-88](../frontend/index.html#L85-L88), [frontend/src/main.ts:1356-1363](../frontend/src/main.ts#L1356-L1363), [frontend/src/main.ts:2012-2025](../frontend/src/main.ts#L2012-L2025), [frontend/src/main.ts:2078](../frontend/src/main.ts#L2078)
- **What's wrong:**
  In the main tuner panel, `#ballot-price` is hidden when viewing an owned slot (`$("ballot-price").hidden = !live.salesOpen || (!!owner && !n)`), `#trade-price` renders the Seaport listing price, and `#pay-total` renders the cart total. In the sticky bottom `#buybar` (shown on mobile and short screens whenever `#dial` is in view and `#ballot-action` is scrolled off-screen), `.bb-price` is hardcoded with `data-meter-usd`, so `tickMeters()` unconditionally writes `meterUsd()`—the 1-ticket pool mint price—right next to `#bb-action` even when `#bb-action` holds Seaport's `Buy` button (`fill:<hash>`) or `Buy N slots`.
- **Concrete failure scenario:**
  The pool mint price is `0.0005 ETH` (`$1.50`). A seller lists a prime slot on Seaport for **`5 ETH` (`$15,000`)**. On a phone, a buyer scrolls the dial onto that green "for sale" pin while `#ballot-action` is below the fold. The sticky bottom bar reads:
  `Feb 11, 14:00:11 UTC   $1.50   [Make offer] [Buy]`
  The user taps **Buy** expecting to pay `$1.50`; `fillListing()` immediately requests a Seaport `fulfillOrder` transaction with `value = 5 ETH`. A user holding ≥ 5 ETH who confirms quickly loses `5 ETH` instead of `$1.50`. Likewise, with 50 slots in the cart, `#buybar` displays `50 slots   $1.50   [Buy 50 slots]` while sending `50 × price`.
- **Suggested fix:**
  Remove `data-meter-usd` from `.bb-price` (`id="bb-price"`) and update `#bb-price` explicitly in `renderPick()` / `tickMeters()`: show `usdOrEth(listing.price)` when `owner && !n && listing`, `""` when `owner && !n && !listing`, the `n`-slot cart total when `n > 0`, and the single-ticket pool price (falling back to ETH when `S.usd === null`) only for a single primary mint.
- **How verified:** Reasoned out from `index.html` and `main.ts` DOM updates.

---

### 3. [HIGH] Gaps in unproven-crossing detection allow users to buy guaranteed-late (`isLate`, non-refundable) tickets and fill losing Seaport listings after a 200M block is already on-chain
- **Where:** [frontend/src/main.ts:164-172](../frontend/src/main.ts#L164-L172), [frontend/src/main.ts:420-421](../frontend/src/main.ts#L420-L421), [frontend/src/main.ts:447-448](../frontend/src/main.ts#L447-L448), [frontend/src/main.ts:1371-1376](../frontend/src/main.ts#L1371-L1376), [frontend/src/chain.ts:265-279](../frontend/src/chain.ts#L265-L279)
- **What's wrong:**
  `MomentPool` cannot reject buys or transfers until a crossing block is proven; any ticket minted at or after the crossing block's timestamp has `isLate == true` (cannot win, ETH stays permanently in the pot). Four gaps defeat the frontend's attempt to close sales as soon as a 200M block appears:
  1. **60-second throttle blind spot at the crossing ([frontend/src/main.ts:165](../frontend/src/main.ts#L165)):** Once `gasLimit` enters `[198M, 200M)` (`near === true`), `readPool()` runs `findEarliestCrossing` (returning `null`) and sets `S.crossingCheckedAt = Date.now()`. When a block crosses `200M` seconds later, `Date.now() - S.crossingCheckedAt > 60_000` stays `false` for up to **60 seconds (5 blocks)**—even though `live.gasLimit >= st.threshold` is already true in `live`! During that window `S.crossing` stays `null`, `Prove it` is hidden, and `live.salesOpen` stays `true`.
  2. **No pre-send check in `buy()` or `buyCart()` ([frontend/src/main.ts:420](../frontend/src/main.ts#L420), [447](../frontend/src/main.ts#L447)):** Both fetch a fresh `live = await readLive(...)` right before simulating, yet neither checks `live.gasLimit >= st.threshold`!
  3. **`tradable()` ignores `S.crossing` ([frontend/src/main.ts:1371-1376](../frontend/src/main.ts#L1371-L1376)):** Even *after* `S.crossing` is detected (`live.salesOpen = false`, news banner says `"Hit 200M at ... Waiting for someone to prove it"`), `tradable()` only checks `live.crossingTime === 0n && now() < st.deadline`. The Seaport market stays fully active in the UI, offering **Buy** buttons on listed slots that have *already lost* and **Accept** buttons on losing holders' cards.
  4. **99% dip blind spot ([frontend/src/main.ts:164](../frontend/src/main.ts#L164), [frontend/src/chain.ts:278](../frontend/src/chain.ts#L278)):** Eleven blocks (~2.2 minutes) of down-votes after a 200M block can dip `gasLimit` below `99%` (`198M`). If unproven, fresh page loads see `near === false` (and `findEarliestCrossing` breaks early on any 64-block chunk `< 198M`), missing the unproven 200M block in the 27h EIP-2935 window and re-enabling primary sales of `isLate` tickets.
  5. **`proveCrossingNow()` unused ([frontend/src/main.ts:501-509](../frontend/src/main.ts#L501-L509)):** If a future hard fork before Aug 2027 appends unknown header fields and the configured RPC does not expose `debug_getRawHeader`, `rawHeader()` throws and the UI offers no fallback to `proveCrossingNow()`.
- **Concrete failure scenario:**
  Gas limit is `199.9M` at `12:00:00`; `readPool()` runs `findEarliestCrossing` (`null`) and stamps `S.crossingCheckedAt`. At `12:00:12`, block `B` hits `200,000,000`. At `12:00:30` (late-stage ticket price `0.19 ETH`), a user clicks **Buy 10 slots** (`1.9 ETH`). `buyCart()` calls `readLive()`—seeing `live.gasLimit >= 200M` at block `B+1`—ignores it, simulates `buyMany` (succeeds because `B` is not yet proven), and sends `1.919 ETH`. Block `B` is proven a minute later; all 10 tickets are `isLate` and the user permanently loses **`1.9 ETH`**. Meanwhile, another user sees `"Hit 200M..."` in the header, scrolls to Market, and buys a `0.5 ETH` listed ticket that is weeks off from block `B` and has already lost.
- **Suggested fix:**
  - In `readPool()`, if `!live.finalized && live.gasLimit >= st.threshold`, immediately set `live.salesOpen = false` and bypass the 60s throttle when `S.crossing === null`.
  - In `buy()` and `buyCart()`, right after `const live = await readLive(client, POOL!)`, throw before simulating if `!live.salesOpen || live.gasLimit >= st.threshold || S.crossing !== null`.
  - In `tradable()`, return `false` when `S.crossing !== null || live.gasLimit >= st.threshold`—while still keeping **Cancel** buttons available for a user's own open Seaport offers/listings until proven so bidders can cancel open offers.
  - In `prove()`, if `rawHeader()` fails while `live.gasLimit >= st.threshold` (and `live.crossingTime === 0n` or `live.blockTime < live.crossingTime`), fall back to `proveCrossingNow()`.
- **How verified:** Reasoned out from `main.ts`, `chain.ts`, and `MomentPool.sol`.

---

### 4. [HIGH] A single 1-wei Seaport WETH offer on an unminted large `tokenId` throws an uncaught `RangeError` in `renderMarket()` for every visitor for 120 days
- **Where:** [frontend/src/seaport.ts:229-231](../frontend/src/seaport.ts#L229-L231), [frontend/src/main.ts:1707](../frontend/src/main.ts#L1707), [frontend/src/main.ts:1614-1630](../frontend/src/main.ts#L1614-L1630), [frontend/src/main.ts:1675](../frontend/src/main.ts#L1675), [frontend/src/format.ts:42-50](../frontend/src/format.ts#L42-L50)
- **What's wrong:**
  In `MarketIndex.check()` ([frontend/src/seaport.ts:229-231](../frontend/src/seaport.ts#L229-L231)):
  ```ts
  const holder = owner(o.tokenId)?.toLowerCase();
  if (o.kind === "listing") return holder === o.maker.toLowerCase() && approved.get(o.maker) === true;
  return holder !== o.maker.toLowerCase() && balance.get(o.maker)! >= o.price && allowance.get(o.maker)! >= o.price;
  ```
  When `o.tokenId` has never been minted, `owner(o.tokenId)` returns `null`, so `holder` is `undefined` and `holder !== o.maker.toLowerCase()` evaluates to **`true`**. Any `tokenId < 1n << 64n` where `slotTime(Number(tokenId)) * 1000 > 8.64e15` (JS `Date` max, e.g. `1_000_000_000_000_000n`) passes `renderMarket()`'s `< 1n << 64n` check and causes `f.utc(g)` ([frontend/src/main.ts:1675](../frontend/src/main.ts#L1675)) and `f.clock(g)` ([frontend/src/main.ts:1630](../frontend/src/main.ts#L1630)) to throw an uncaught `RangeError: Invalid time value` inside `readPool()`'s `finally { render(); }` block.
  - *Three related `Date` / bounds bugs:*
    1. `announceOrders()` ([frontend/src/main.ts:1605](../frontend/src/main.ts#L1605)) computes `slotTime(Number(o.tokenId))` even for `"not before"` tickets (`tokenId >= 1n << 64n`), throwing `RangeError` inside `readPool()`.
    2. `#slots=` URL hash boot parsing ([frontend/src/main.ts:1998](../frontend/src/main.ts#L1998)) and `pruneCart()` ([frontend/src/main.ts:1770-1773](../frontend/src/main.ts#L1770-L1773)) never filter out `slotTime(s) >= Number(S.statics.deadline)`: `#slots=9007199254740991` crashes `cartChips()` with `RangeError`, and `#slots=<post-deadline-slot>` stays in the cart and reverts `buyMany` with `GuessAfterDeadline`.
    3. Typing a 5-digit year in `#ro-date` ([frontend/src/main.ts:2033](../frontend/src/main.ts#L2033), `<input type="date">` has no `max` in [frontend/index.html:47](../frontend/index.html#L47)) makes `Date.parse(...)` return `NaN`, setting `S.pick = NaN` and crashing `renderPick()` on every render until reload.
- **Concrete failure scenario:**
  Right as the 200M crossing approaches (or during settlement), an attacker wraps `1 wei` of WETH, approves Seaport for `1 wei`, and calls `Seaport.validate()` once (~70k gas) with an offer of `1 wei WETH` for `MomentPool` `tokenId = 1_000_000_000_000_000`. Every visitor's browser indexes the `OrderValidated` log, admits it to `S.market`, and throws an uncaught `RangeError` in `renderMarket()` (preventing `renderBoard()` and `renderFoot()` from running and crashing every subsequent `render()` call) for 120 days as long as the attacker holds 1 wei of WETH.
- **Suggested fix:**
  - In `MarketIndex.check()` ([frontend/src/seaport.ts:231](../frontend/src/seaport.ts#L231)), require `!!holder && holder !== o.maker.toLowerCase()` so offers are shown only for existing tickets.
  - In `announceOrders()`, map `o.tokenId >= 1n << 64n` to `S.statics.deadline` (or `index.tickets.get(o.tokenId)?.guess`).
  - In `pruneCart()` (and `#slots=` parsing), drop slots with `slotTime(s) >= Number(S.statics.deadline)`.
  - Guard `if (!Number.isFinite(t)) return;` in `tuneTo()` / `tuner.set()`, and set `min`/`max` on `#ro-date`.
- **How verified:** Ran a local Node reproduction confirming `1_000_000_000_000_000n < (1n << 64n)` throws `RangeError: Invalid time value` in `Intl.DateTimeFormat.prototype.format` and `Date.parse("20270-01-01T00:00:00Z")` returns `NaN`.

---

### 5. [MEDIUM] Unchecked Seaport order fields (`conduitKey`, ERC-721 amounts, unused identifiers) allow risk-free spoofed offers/listings that hide real orders and burn seller gas on `setApprovalForAll`
- **Where:** [frontend/src/seaport.ts:124-136](../frontend/src/seaport.ts#L124-L136), [frontend/src/seaport.ts:144-161](../frontend/src/seaport.ts#L144-L161), [frontend/src/main.ts:1567-1579](../frontend/src/main.ts#L1567-L1579)
- **What's wrong:**
  `classify()` checks `offer.length === 1`, `consideration.length === 1`, `orderType === 0`, and `zone === zeroAddress`, **but never checks**:
  - `p.conduitKey === zeroHash` (while `MarketIndex.check()` and `stillFillable()` only verify approvals/allowances to `SEAPORT` itself, never to a conduit);
  - `o.startAmount === 1n && o.endAmount === 1n` on ERC-721 listings and `c.startAmount === 1n && c.endAmount === 1n` on ERC-721 offers;
  - `c.token === zeroAddress && c.identifierOrCriteria === 0n` on NATIVE consideration, `o.identifierOrCriteria === 0n` on WETH offers, `p.totalOriginalConsiderationItems === 1n`, and `price > 0n`.
  Seaport 1.6's `validate()` does **not** validate `conduitKey`, ERC-721 transfer amounts, or non-zero unused identifiers—those revert only during `fulfillOrder` (`InvalidConduit`, `InvalidERC721TransferAmount`, `UnusedItemParameters`, `MissingItemAmount`).
- **Concrete failure scenario:**
  Bob owns a hot slot with a real `2 WETH` offer from Carol. An attacker holding `10 WETH` approves `SEAPORT` directly (keeping their `10 WETH` completely unspendable by any conduit) and calls `Seaport.validate()` with a `10 WETH` offer on Bob's slot setting `conduitKey = 0x0000...0001` (or `c.startAmount = 2n`).
  1. `classify()`, `MarketIndex.check()`, and `stillFillable()` all accept the order as live and backed.
  2. `bestOfferOf(slot)` selects the unfillable `10 WETH` offer, hiding Carol's real `2 WETH` offer on the dial and on Bob's card in **Your tickets**.
  3. Bob clicks **Accept**: `stillFillable()` returns `true`, so Step 1 (`approveSeaport`) **sends a real on-chain `setApprovalForAll(SEAPORT, true)` transaction** (costing Bob gas and potentially reviving dormant listings), after which Step 2 (`fulfillOrder`) reverts in simulation.
- **Suggested fix:**
  Enforce the exact `listingParams` / `offerParams` invariants inside `classify()` ([frontend/src/seaport.ts:124-136](../frontend/src/seaport.ts#L124-L136)):
  - `p.conduitKey === zeroHash && p.zoneHash === zeroHash && p.totalOriginalConsiderationItems === 1n`
  - Listing: `o.startAmount === 1n && o.endAmount === 1n && c.token === zeroAddress && c.identifierOrCriteria === 0n && c.startAmount > 0n && c.startAmount === c.endAmount`
  - Offer: `o.identifierOrCriteria === 0n && o.startAmount > 0n && o.startAmount === o.endAmount && c.startAmount === 1n && c.endAmount === 1n`
- **How verified:** Reasoned out from `seaport.ts` and Seaport 1.6 validation vs fulfillment checks.

---

### 6. [MEDIUM] Coasting thumbwheel (`wheel.ts`), `+ Add` during a glide, and async `rAF` in `tuner.set()` bypass the moving-dial guard and buy or cart the wrong slot
- **Where:** [frontend/src/wheel.ts:60-86](../frontend/src/wheel.ts#L60-L86), [frontend/src/tuner.ts:167](../frontend/src/tuner.ts#L167), [frontend/src/tuner.ts:648-694](../frontend/src/tuner.ts#L648-L694), [frontend/src/main.ts:411](../frontend/src/main.ts#L411), [frontend/src/main.ts:738-745](../frontend/src/main.ts#L738-L745)
- **What's wrong:**
  `buy()` checks `if (tuner.moving)` (`mode !== "idle"`), but three UI paths change the slot while `tuner.moving === false` or omit the check:
  1. **Coasting thumbwheel ([frontend/src/wheel.ts:79-86](../frontend/src/wheel.ts#L79-L86)):** Flicking `#wheel` runs `coast()` via `requestAnimationFrame` inside `wheel.ts`, calling `tuner.step(d)` -> `tuner.set(t, false)` -> `mode = "idle"`. `tuner.moving` is **`false` on every frame while the thumbwheel spins**, so clicking **Buy this slot** buys a transient slot as the wheel coasts past it and `onTune()` deletes the `"Slot N is yours"` note ([frontend/src/main.ts:373](../frontend/src/main.ts#L373)) on the next notch.
  2. **`+ Add` during a glide ([frontend/src/main.ts:738-745](../frontend/src/main.ts#L738-L745)):** Typing a slot into `#ballot-slot` and either pressing Enter + `+ Add` quickly, or clicking `+ Add` directly while `#ballot-slot` is focused (which blurs `#ballot-slot`, starting a 0.75s glide while `S.pick` is still on the *previous* slot!), runs `cart-add` without checking `tuner.moving`. `cart-add` calls `tuner.set(slotTime(slot))`—aborting the glide—and adds the old/intermediate slot into `S.cart`, which `buyCart()` then buys.
  3. **Async `onTune` on jump ([frontend/src/tuner.ts:659-663](../frontend/src/tuner.ts#L659-L663)):** `tuner.set(t, false)` (used by `#ballot-time`) sets `mode = "idle"` and updates `c`, but defers `onTune(c)` (`S.pick` update) until the next `requestAnimationFrame`.
- **Concrete failure scenario:**
  A user building a 3-slot cart focuses `#ballot-slot`, types `16451999` (without pressing Enter first), and clicks **`+ Add`** with the mouse. `mousedown` blurs `#ballot-slot` -> `change` starts a glide from the old slot `16300000` -> `click` on `+ Add` reads `pickedSlot() === 16300000`, cancels the glide to `16451999`, and adds `16300000` to the cart instead. Alternatively, a user flicks the thumbwheel and taps **Buy this slot** while it rolls: `tuner.moving` is `false`, `buy()` buys an intermediate slot, and the wheel settles several slots later with the purchase note wiped.
- **Suggested fix:**
  - Expose `wheel.moving` from `createWheel()` and check `tuner.moving || wheel.moving` in `buy()`, `cart-add`, and `onClick("ready")` (when `after === "buy"`).
  - Call `onTune(c)` synchronously inside `tuner.set(t, false)` whenever `c` changes.
  - Use `glide = false` when committing typed values in `#ballot-slot` and `#ro-date` (matching `#ballot-time`).
- **How verified:** Reasoned out from event and `requestAnimationFrame` ordering across `wheel.ts`, `tuner.ts`, and `main.ts`.

---

### 7. [MEDIUM] `makeOffer()` wraps ETH only up to `amount` while approving `committed + amount`, causing multiple offers by the same user to underfund each other
- **Where:** [frontend/src/main.ts:1517-1536](../frontend/src/main.ts#L1517-L1536), [frontend/src/seaport.ts:231](../frontend/src/seaport.ts#L231)
- **What's wrong:**
  In `makeOffer()`, Step 2 computes `committed` (sum of `S.market` offers by `S.account`) and approves `committed + amount` so all offers have allowance—**but Step 1 checks `if (have >= amount) return null` and wraps `amount - have` instead of `committed + amount - have`**. Additionally, if `market.check` suffered a transient RPC failure ([frontend/src/main.ts:158](../frontend/src/main.ts#L158)), `S.market` can be empty/stale so `committed` is `0n`, and Step 2's `approve(SEAPORT, amount)` can overwrite a previously higher allowance needed by earlier offers.
- **Concrete failure scenario:**
  Carol wants to buy two slots (Slot A and Slot B). Starting from `0 WETH`, she bids `0.10 ETH` on Slot A (wraps `0.10 WETH`, approves `0.10 WETH`). She then bids `0.08 ETH` on Slot B: Step 1 sees `have (0.10) >= 0.08` and wraps **0 ETH**, while Step 2 makes her pay gas to approve `0.18 WETH`. When Slot A's owner accepts `0.10 WETH`, Carol's WETH balance drops to `0`, immediately killing her `0.08 WETH` offer on Slot B and hiding it from the UI while leaving `0.08 WETH` of active allowance and a dormant Seaport offer behind.
- **Suggested fix:**
  Wrap to `committed + amount - have` when `have < committed + amount` (or explicitly inform the user that offers share their WETH balance so the first accepted cancels the rest), and never decrease existing allowance in Step 2.
- **How verified:** Reasoned out from `main.ts:1517-1536` and `seaport.ts:231`.

---

### 8. [MEDIUM] Connecting a wallet via an action button (`data-act="ready"` -> `carryOn()`) skips re-checking ownership for the newly connected account and swallows wrong-chain errors on trades
- **Where:** [frontend/src/main.ts:629-630](../frontend/src/main.ts#L629-L630), [frontend/src/main.ts:674-688](../frontend/src/main.ts#L674-L688), [frontend/src/main.ts:1408-1426](../frontend/src/main.ts#L1408-L1426)
- **What's wrong:**
  1. When `S.account === null`, `isMe(owner)` is `false`, so every owned slot displays buyer actions (**Make offer**, and **Buy** if listed). When the user clicks **Buy** (`fill:...`) or fills **Make offer** -> **Post offer** (`offer`), `connectWith()` sets `S.account`, calls `refresh()` without awaiting (and without clearing `S.form`, unlike `accountsChanged` at line 570), and immediately calls `carryOn()` -> `onClick(next)`. Neither `fillListing()` nor `makeOffer()` checks `slotOwner !== account`.
  2. In `carryOn()` ([frontend/src/main.ts:686](../frontend/src/main.ts#L686)), if `switchChain` fails for `fill:...`, `accept:...`, `list`, or `offer`, `fail()` writes to `S.errors.set(next, ...)` instead of `"trade"`—a key `feedback()` never renders anywhere, dropping the error silently.
  3. **Cancel listing / Cancel offer** buttons ([frontend/src/main.ts:1416](../frontend/src/main.ts#L1416), [1422](../frontend/src/main.ts#L1422), [1622](../frontend/src/main.ts#L1622)) bypass `action()`, so clicking Cancel while on the wrong network throws a chain mismatch error instead of prompting `switchChain()`, and shows no disabled/spinner state while pending.
- **Concrete failure scenario:**
  Alice opens the site unconnected, navigates to her own listed Slot `S`, and clicks **Buy** (or enters `0.1 ETH` in **Make offer** -> **Post offer**), then connects as `Alice`. Instead of switching the UI to `"Yours"` / `"Cancel listing"`, `carryOn()` immediately asks Alice's wallet to fulfill her own listing (wasting gas on a self-trade) or wrap ETH and post a WETH offer on her own ticket.
- **Suggested fix:**
  Guard `fillListing()` / `makeOffer()` against `slotOwner === account` (and `listForSale()` / `acceptOffer()` against `slotOwner !== account`), clear `S.form` in `adopt()`, map trade action keys (`fill`, `accept`, `list`, `offer`, `cancel`) to `"trade"` in `carryOn()`, and check/switch chain before `cancelOrder()`.
- **How verified:** Reasoned out from `main.ts`.

---

### 9. [MEDIUM] `TicketIndex` and `MarketIndex` advance `this.next` irreversibly to the unfinalized tip, permanently desyncing ownership and missing logs across 1–2 block mainnet reorgs
- **Where:** [frontend/src/chain.ts:154-177](../frontend/src/chain.ts#L154-L177), [frontend/src/seaport.ts:172-182](../frontend/src/seaport.ts#L172-L182)
- **What's wrong:**
  Both incremental indexers set `this.next = end + 1n` up to `live.blockNumber` (latest head) and never re-scan recent blocks or prune reorged-out entries. Shallow 1–2 block reorgs occur regularly on Ethereum mainnet.
- **Concrete failure scenario:**
  Poll 1 reads empty orphan block `100a` and sets `this.next = 101n`. Canonical block `100b` (containing Alice's `Bought` or `Transfer` event) replaces `100a`, and block `101` builds on `100b`. Poll 2 queries `fromBlock: 101n`, missing block `100b` for the rest of the session: Alice's ticket never appears in **Your tickets** (hiding her **Claim** button after finalization until she reloads), appears free on everyone else's dial, or retains a stale owner so `MarketIndex.check()` hides live listings.
- **Suggested fix:**
  Keep a small reorg window (e.g. `8n` blocks): read logs up to `toBlock` on each sync, evict/rebuild log state from `safeNext` onward, and advance `safeNext` only to `toBlock > 8n ? toBlock - 8n : fromBlock`.
- **How verified:** Reasoned out from `TicketIndex.sync` and `MarketIndex.sync`.

---

### 10. [LOW–MEDIUM] Unescaped `S.account` in `renderWalletModal()` and unvalidated `eth_requestAccounts` responses allow DOM XSS from a rogue WalletConnect peer
- **Where:** [frontend/src/main.ts:886](../frontend/src/main.ts#L886), [frontend/src/wallet.ts:113-124](../frontend/src/wallet.ts#L113-L124), [frontend/src/main.ts:567-571](../frontend/src/main.ts#L567-L571)
- **What's wrong:**
  Every dynamic string in `renderWalletModal()` is escaped with `f.esc(...)` except `<div class="wm-addr">${a}</div>` at line 886. Meanwhile `connect()`, `authorized()`, and `listen()` trust `provider.request` / `accountsChanged` values `as Address[]` without `isAddress`/`getAddress` validation (and `connect()` does not guard against an empty `[]` array, setting `S.account = undefined` while persisting `remember(key)`). Unlike injected extensions, WalletConnect receives session account strings over the network relay from an external peer.
  *(Minor related note: [frontend/src/main.ts:306](../frontend/src/main.ts#L306) passes the original `hash` to `txLink(hash)` instead of `receipt.transactionHash`, so if a user "Speeds Up" (`repriced`) a transaction in their wallet, "View transaction" links to the dropped hash.)*
- **Concrete failure scenario:**
  A user pairs with a malicious/compromised WalletConnect peer that returns HTML markup in its session account string (or via `accountsChanged`), then clicks the wallet button in the masthead to disconnect. `renderWalletModal()` writes `${a}` unescaped into `innerHTML`, executing script in the page origin.
- **Suggested fix:**
  Validate and normalize accounts in `wallet.ts` (`connect`, `authorized`, `listen`) with viem's `getAddress()` (rejecting empty/non-address values), escape `${f.esc(a)}` at [frontend/src/main.ts:886](../frontend/src/main.ts#L886) and `${f.esc(receipt.transactionHash)}` at [frontend/src/main.ts:306](../frontend/src/main.ts#L306) / [800](../frontend/src/main.ts#L800).
- **How verified:** Reasoned out by auditing every `innerHTML` / `setHTML` sink across `frontend/src/`.

---

### 11. [LOW–MEDIUM] `readTicketFlags()` queries `isWinner` and `claimed` without Multicall for every `closest()` ticket on every block after finalization
- **Where:** [frontend/src/main.ts:174-177](../frontend/src/main.ts#L174-L177), [frontend/src/chain.ts:122-134](../frontend/src/chain.ts#L122-L134)
- **What's wrong:**
  Once `live.finalized` is true, `readPool()` passes `[...closest(), ...mine()]` into `readTicketFlags()`, firing `2 × N` individual `readContract` calls (batched only 3 per HTTP POST, no `Multicall3`). Yet `S.flags` is only ever read in `canClaim()` and `renderMine()` (for `mine()`, never for other holders' `closest()` tickets), and `isWinner` is already known locally from `live`'s finalized fields.
- **Concrete failure scenario:**
  No 200M block occurs before the deadline and 1,000 `"not before"` tickets win (`laterWins = true`, `laterCounted = 1000`). Every block (every 12s), every visitor fires **2,000 `eth_call`s (~667 HTTP POSTs)**. Rate-limited RPCs fail with HTTP 429 inside `readPool()`, preventing `S.flags` from populating and hiding winners' **Claim** buttons.
- **Suggested fix:**
  Query `claimed(id)` via `Multicall3` only for `mine()` tickets that won (computing `winner` locally via the `closest()` predicate).
- **How verified:** Reasoned out from `main.ts` and `chain.ts`.

---

### 12. [LOW] Name resolution (`names.ts`) does not verify per-system TLD suffixes on reverse records, and listed slots under the dial omit the seller's short address
- **Where:** [frontend/src/names.ts:34-44](../frontend/src/names.ts#L34-L44), [frontend/node_modules/@1001-digital/ethereum-names/dist/index.js:86-91](../frontend/node_modules/@1001-digital/ethereum-names/dist/index.js#L86-L91), [frontend/node_modules/@1001-digital/ethereum-names/dist/index.js:421-428](../frontend/node_modules/@1001-digital/ethereum-names/dist/index.js#L421-L428), [frontend/src/main.ts:1314](../frontend/src/main.ts#L1314)
- **What's wrong:**
  1. `@1001-digital/ethereum-names@0.6.0`'s `reverseMatch()` canonicalizes bare labels (`"vitalik"` -> `"vitalik.gwei"`) and passes dotted strings (`value.includes(".")`) verbatim to that registry's forward resolver, then returns the **raw `reverseResolve` string** (`match.name`) rather than `canonical`, without enforcing that a `gns` result ends in `.gwei`, `wns` ends in `.wei`, or `ens` contains a `.`. And `viem/ens` `normalize("vitalik") === "vitalik"` returns `true` for bare labels and arbitrarily long strings.
  2. Under the dial on a listed slot ([frontend/src/main.ts:1314](../frontend/src/main.ts#L1314)), `${addr(owner)} sells it for ...` shows only the name without `(${f.short(owner)})`, unlike `nameAndAddr()` in `main.ts:1305` and `1625`.
- **Concrete failure scenario:**
  A seller registers `vitalik.gwei` (or a bare reverse string if a registry permits it) and lists a slot; under the dial, buyers see `"vitalik.gwei sells it for 0.5 ETH"` (or bare `"vitalik"`) with no short address visible without hovering the link. (Financial harm is bounded to social-proof spoofing because Seaport atomically delivers the exact slot NFT.)
- **Suggested fix:**
  In `names.ts`, verify the resolved name ends with `.gwei` (when `system === "gns"`), `.wei` (`"wns"`), or contains `.` (`"ens"`), cap length (e.g. `<= 64` chars), and include `f.short(owner)` alongside the linked name at [frontend/src/main.ts:1314](../frontend/src/main.ts#L1314).
- **How verified:** Inspected `@1001-digital/ethereum-names/dist/index.js` and ran Node checks on `viem/ens` `normalize()`.

---

### 13. [LOW] `isLate` tickets skew window/winner hints during the 24h settlement delay, off-screen `#ballot-feedback` hides `#market`/`#mine` trade errors, and `winnerCount === 0` / `refundSeed` has no UI
- **Where:** [frontend/src/main.ts:1108-1116](../frontend/src/main.ts#L1108-L1116), [frontend/src/main.ts:1245-1248](../frontend/src/main.ts#L1245-L1248), [frontend/src/main.ts:1360](../frontend/src/main.ts#L1360), [frontend/src/main.ts:1809-1817](../frontend/src/main.ts#L1809-L1817), [frontend/src/main.ts:1896](../frontend/src/main.ts#L1896), [frontend/src/main.ts:1961-1966](../frontend/src/main.ts#L1961-L1966)
- **What's wrong:**
  1. `stakes()` includes `S.late` tickets even after `crossingTime !== 0n`: during the 24h proof window before `finalize()`, `#tuner-hint` (`"The moment falls in X's window"`) and `#mine`'s `"it landed here"` badge credit disqualified late sniper tickets instead of the real winner, and `#all` ("All guesses") never badges late tickets even after finalization.
  2. `feedback("trade")` is rendered only inside `#ballot-feedback` under the dial; clicking **Buy**, **Accept**, or **Cancel** from `#market` or `#mine` while `#tuner` is scrolled off-screen shows no visible error or step progress near the button. (Also `acceptOffer` passes `now()`—browser wall clock—to `stillFillable` at line 1567 instead of `live.blockTime`, falsely rejecting fresh offers if the seller's clock is >60s slow.)
  3. When `live.finalized && live.winnerCount === 0n` (no tickets or all late), `renderResolve()` hides `#resolve` completely (`parts` is empty; `feedback("finalize")` also disappears on success), and there is no `seedOf` / `refundSeed(to)` UI for seeders.
- **Concrete failure scenario:**
  A sniper buys a late slot closer to the 200M block than Alice's winning slot before the proof lands; for the entire 24h delay, the page tells Alice the sniper won and omits `"it landed here"` from Alice's ticket. Separately, a seller scrolled down to **Your tickets** clicks **Accept** on a cancelled offer and sees nothing happen because the error rendered off-screen in `#ballot-feedback`.
- **Suggested fix:**
  Exclude `S.late` from `stakes()` and badge late tickets in `#mine`/`#all`; surface trade notes/errors via toast (or inline on cards) when triggered outside `#tuner` and pass `live.blockTime` to `stillFillable`; keep `feedback("finalize")` visible in `renderResolve()` and show a zero-winner message plus a `refundSeed` action when `seedOf(account) > 0n`.
- **How verified:** Reasoned out against `MomentPool.sol` and `main.ts`.

---

### 14. [LOW / INFO] Pre-launch config, build, CSP, and WalletConnect hygiene
- **Where:** [frontend/.env.local:1-5](../frontend/.env.local#L1-L5), [frontend/index.html:3-18](../frontend/index.html#L3-L18), [frontend/src/config.ts:6-26](../frontend/src/config.ts#L6-L26), [frontend/src/wallet.ts:69-70](../frontend/src/wallet.ts#L69-L70), [frontend/src/wallet.ts:131-143](../frontend/src/wallet.ts#L131-L143), [frontend/package.json:12-22](../frontend/package.json#L12-L22)
- **What's wrong & concrete scenarios:**
  1. **`.env.local` is loaded by `vite build` (`frontend/dist/` currently contains `CHAIN_ID=31337` and `/rpc`):** Vite loads `.env.local` in production builds unless overridden by `.env.production` or CLI env vars. Running `npm run build` in the current working tree bakes `VITE_CHAIN_ID=31337`, `VITE_POOL_ADDRESS=0x95b2...`, and `VITE_RPC_URL=/rpc` into `dist/`. Deploying `dist/` without `.env.production` or explicit env overrides would ship a broken anvil config to mainnet. Also validate `VITE_POOL_ADDRESS` with `isAddress()` in `config.ts`.
  2. **`BEACON_GENESIS` and `SLOT_SECONDS` derived from `CHAIN_ID` instead of contract immutables ([frontend/src/config.ts:24-26](../frontend/src/config.ts#L24-L26)):** `MomentPool` exposes `genesisTime()` and `slotSeconds()`, yet `readStatics()` doesn't read them. Mainnet (`CHAIN_ID=1`) matches `1_606_824_023` / `12`, but an anvil fork of Sepolia (`VITE_CHAIN_ID=31337`, `genesisTime = 1_655_733_600`) shifts every UI slot time by ~1.55 years relative to the contract.
  3. **No Content Security Policy (`index.html`):** Adding `<meta http-equiv="Content-Security-Policy" ...>` (restricting `script-src 'self' https://cdn.jsdelivr.net`, `object-src 'none'`, `base-uri 'none'`) provides strong defense-in-depth on static/IPFS hosts.
  4. **WalletConnect (`wallet.ts:69-70, 131-143`):** `@walletconnect/ethereum-provider@2.10.0` is pinned with SHA-384 SRI and `crossOrigin="anonymous"`, preventing CDN tampering of the UMD script, though `2.10.0` is from 2023; `listen()` does not attach `provider.on("disconnect", ...)` when a phone wallet terminates the session remotely; and the shared `WALLETCONNECT_PROJECT_ID` (`config.ts:15`) must have the live domain added to its Reown allowlist before launch or mobile wallets will show origin warnings / refuse pairing.
  5. **Dependencies & secrets:** `package-lock.json` pins exact versions with SHA-512 integrity hashes (use `npm ci` for release builds); no private keys or RPC tokens are exposed in `frontend/` or `.env.local`.
- **How verified:** Ran `tsc --noEmit` and `vite build --outDir /tmp/...`, and inspected `frontend/dist/assets/index-DuB-oQI5.js`, `.env.local`, `package.json`, and `package-lock.json`.

---

## Checked and Found Correct

- **Contract price curve, headroom, and refunds:** `priceAt()` matches `MomentPool.price()` (`basePrice * 2^(elapsed / doublingPeriod)`, capped at `capTime -> maxPrice`). `buy`, `buyLater`, and `buyMany` re-read `readLive()` fresh on click, add 1% value headroom (~2.4h of price climb), simulate via `simulateContract` before prompting the wallet, and rely on the contract's atomic excess refund.
- **No off-chain signatures:** Every Seaport listing and offer uses `signature = "0x"` and is posted on-chain by the maker via `Seaport.validate()`, with random 256-bit `salt`, `FULL_OPEN` (`orderType = 0`), `zone = 0x0`, `conduitKey = 0x0`, `recipient = maker`, and no protocol/frontend fees. `cancelOrder` fetches `getCounter(account)` fresh and cancels via `Seaport.cancel()`.
- **Approval scope:** Ticket approvals use `setApprovalForAll(SEAPORT, true)` directly to Seaport 1.6 (`0x0000000000000068F116a894984e2DB1123eB395`, no conduit), never `approve` with ETH value; WETH approvals go directly to Seaport 1.6 for bounded amounts (not `type(uint256).max`).
- **Replaced/cancelled/reverted transactions & mid-flow account switches:** `confirmed()` rejects `cancelled` and `replaced` transactions (while accepting `repriced` speed-ups) and checks `receipt.status === "success"`; `runSteps()` captures `account` up front and aborts if `S.account` changes between steps; `S.pending` prevents double-submission on double-clicks.
- **On-chain winner, claim, payout, and `voidLate` logic:** `closest()` mirrors `MomentPool.isWinner()` (`belowWins`/`winningSlotBelow`, `aboveWins`/`winningSlotAbove`, `laterWins`/`laterCounted`); `payout || pot / winnerCount` stays accurate both before and after the first claim; `voidLate` dynamically halves batch size via `estimateContractGas` to stay under the 16.78M per-tx gas cap.
- **Block header RLP reconstruction (`chain.ts`):** `buildHeaderRlp()` + `rawHeader()` cover all 23 execution header fields through Prague and Glamsterdam (`blockAccessListHash`, `slotNumber`), encode `0` quantities canonically as `"0x"`, and verify `keccak256(rebuilt) === block.hash` before submitting.
- **ENS / GNS / WNS forward verification & privacy:** `names.ts` sets `ccipRead: false` (preventing off-chain CCIP gateway leaks), enables `verify: true` forward verification, and enforces ENSIP-15 `normalize(name) === name` (verified in Node to reject mixed-script, whole-script Cyrillic/Latin confusables, and dotless `ı`). Names are display-only and never determine transaction recipients.
- **Chainlink ETH/USD:** `ethUsd()` checks `answer > 0` and 6-hour staleness (`updatedAt`), degrades gracefully to ETH-only formatting on `null`, and is never used to calculate transaction wei amounts.
- **Wallet discovery & silent restore:** EIP-6963 discovery deduplicates providers, restricts wallet icons to `https://` or `data:image/` (`<img>` tag, escaped attributes), restores silently via `eth_accounts` without popups, and gates WalletConnect to `CHAIN_ID === 1` with SHA-384 SRI.
