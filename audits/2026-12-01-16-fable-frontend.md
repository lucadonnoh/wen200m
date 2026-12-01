# 16. Claude Fable 5.2, xhigh: frontend review, 2026-12-01

An AI review of the web frontend (`frontend/`), kept as the reviewer wrote it (local paths removed). Line numbers point at the code as it was at the time of the review, not the current code.

- **Result:** 1 high, 4 medium, 6 low
- **What changed:** Fixed before launch

---

# Frontend review of wen 200M?: 1 high, 4 medium, 6 low, no critical

I found no path where a transaction moves a different value, slot, token id or recipient than the page showed. The problems are in availability, behaviour around the 200M block, and dormant Seaport orders.

Nothing in the repo was changed; the build went to a scratch directory. The only network request was a GET of the pinned WalletConnect file from jsDelivr to check its hash.

## Findings

### 1. High: one junk Seaport offer breaks the page for everyone while sales are open
- **Where:** [seaport.ts:229](../frontend/src/seaport.ts#L229), [main.ts:1675](../frontend/src/main.ts#L1675), [main.ts:300](../frontend/src/main.ts#L300), [main.ts:1458](../frontend/src/main.ts#L1458)
- **What's wrong:**
  - `check()` keeps an offer live when nobody owns its token (`undefined !== maker`).
  - `renderMarket` then formats `slotTime(Number(tokenId))`, and `f.utc`/`f.clock` throw `RangeError` on an out-of-range date.
  - `run()` and `runSteps()` call `render()` before their `try`, after adding the key to `S.pending`.
- **Scenario:** anyone calls Seaport `validate` once with a WETH offer on pool token id 10^12, priced 0 or 1 wei. Then, for every visitor:
  - `render()` throws at the Market section, so the feed and footer never draw.
  - Every Buy, List, Offer or Accept press sticks on its spinner and sends nothing.
  - This lasts until the order expires or the crossing is proven, and it costs the attacker one cheap transaction.
- **Fix:**
  - Require an existing ticket for offers (`holder && holder !== maker`) and bound token ids in `classify`.
  - Move `render()` inside the `try`.
  - Wrap each section's render in its own try/catch.
- **Ran / reasoned:** ran a mock-client harness: the offer stays in `market.live`, and `f.utc`, `f.clock` and `f.day` throw. The stuck-spinner part is reasoned from the code.

### 2. Medium: sales don't stop promptly or reliably once a 200M block is on chain
- **Where:** [main.ts:163](../frontend/src/main.ts#L163), [main.ts:407](../frontend/src/main.ts#L407), [main.ts:432](../frontend/src/main.ts#L432)
- **What's wrong:**
  - The crossing scan runs at most once a minute.
  - If the scan throws, the `salesOpen = false` override is skipped for that refresh, so Buy reappears.
  - `buy()` and `buyCart()` check neither `S.live.salesOpen` nor the fresh `live.gasLimit` they just read.
  - A Buy queued behind the wallet modal or a chain switch runs later with no re-check.
- **Scenario:** block N reaches 200M 20 s after the last scan. For up to a minute the page still sells. A user buys a cart; the contract accepts it, every ticket is late, and the money stays in the pot (up to 100 × 0.19 ETH).
- **Fix:**
  - Close sales immediately when `live.gasLimit >= threshold`, without the throttle.
  - Apply the override before the scan.
  - Refuse in the send callback if the fresh block qualifies or `S.crossing` is set.
  - Consider stopping a few dozen blocks before the limit can reach 200M, since a buy has no expiry.
- **Ran / reasoned:** reasoned.

### 3. Medium: between the 200M block and its proof, the page still offers Buy and Accept
- **Where:** [main.ts:1371](../frontend/src/main.ts#L1371), [main.ts:275](../frontend/src/main.ts#L275)
- **What's wrong:**
  - `tradable()` ignores `S.crossing`.
  - Nothing tells users with open listings or offers to cancel.
  - "Prove it" sits in the last section of the page.
  - The dial's marker uses the latest block time, not the crossing time.
- **Scenario:** the crossing is on chain and unproven; the likely winner gains from waiting, since late buys join the pot. Two things can happen through the page:
  - A holder of a ticket that just lost lists it cheap, and a visitor buys it.
  - An owner accepts a standing offer on a ticket that just lost.
- **Fix:**
  - Once `S.crossing` is set, hide Buy, Accept, Sell and Offer.
  - Show a top banner with "Prove it" and "cancel your open orders".
  - Warn makers as the limit nears 200M.
- **Ran / reasoned:** reasoned.

### 4. Medium: dormant orders come back to life, and their maker can't see or cancel them
- **Where:** [seaport.ts:225](../frontend/src/seaport.ts#L225), [main.ts:1583](../frontend/src/main.ts#L1583), [main.ts:1562](../frontend/src/main.ts#L1562)
- **What's wrong:**
  - Only orders fillable right now are shown, and only those can be cancelled.
  - An order hidden for lack of ownership, approval or WETH stays valid in Seaport for 120 days.
  - Accepting an offer doesn't cancel the seller's own listing of that ticket.
- **Scenarios:**
  - Alice lists X for 1 ETH, then accepts Bob's 1.2 WETH offer instead. She later buys X back for 3 ETH. Her 1 ETH listing is live again in that block and gets taken.
  - A bidder's offer vanishes when their WETH drops. Their next offer tops up WETH and silently revives the old one.
- **Fix:**
  - Show "your orders" from `seen` (validated, not cancelled, filled or expired, counter matches) whatever their fillability, each with Cancel.
  - Add a cancel-all (`incrementCounter`).
  - Cancel or flag the listing when accepting an offer on the same ticket.
- **Ran / reasoned:** reasoned.

### 5. Medium: near and after 200M, every tab rescans up to 8,000 blocks a minute
- **Where:** [chain.ts:257](../frontend/src/chain.ts#L257), [main.ts:164](../frontend/src/main.ts#L164)
- **What's wrong:**
  - The walk-back only stops at a chunk more than 1% below the threshold, and repeats every minute until `finalize()`.
  - `refresh()` waits on it, and an error skips the rest of the refresh.
  - It also stops at a dip of more than 1%, so it can miss an earlier crossing still in the window.
- **Scenario:** a day after the crossing, with the limit pinned at 200M, each open tab makes about 8,000 `eth_getBlockByNumber` calls a minute until someone finalizes. The RPC rate-limits, and that triggers the sales flapping in finding 2.
- **Fix:**
  - Cache scanned blocks and extend only from the last scanned tip.
  - After a proof, look only below `crossingBlock`.
  - Run the scan outside `refresh()`.
- **Ran / reasoned:** ran with a mock client: 8,001 `getBlock` calls per scan when pinned. In a "crossed, dipped, came back" chain it reported block −3,800 where the earliest was −5,000.

### 6. Low: Buy can still take a slot the needle is passing
- **Where:** [tuner.ts:691](../frontend/src/tuner.ts#L691), [tuner.ts:655](../frontend/src/tuner.ts#L655), [wheel.ts:79](../frontend/src/wheel.ts#L79), [main.ts:2040](../frontend/src/main.ts#L2040)
- **What's wrong:**
  - `tuner.moving` is false while the thumbwheel coasts, because each detent calls `set()` and leaves the mode idle. A flick runs about 1.2 s over dozens of slots.
  - It is also false after a typed time, and after any jump under reduced motion.
  - `S.pick` only updates on the next animation frame.
- **Scenario:** on a phone with reduced motion, the user types a slot and taps Buy. The change and the click arrive in the same frame, so the previous slot is bought.
- **Fix:** refuse while `lastC !== c` or within about 300 ms of the last pick change, or call `onTune` synchronously in `set()`.
- **Ran / reasoned:** reasoned.

### 7. Low: the ticket and order indexes can silently drop or keep wrong events
- **Where:** [chain.ts:154](../frontend/src/chain.ts#L154), [seaport.ts:172](../frontend/src/seaport.ts#L172)
- **What's wrong:**
  - Logs are read up to `latest` and the cursor only moves forward.
  - A lagging node behind a public load balancer can return an empty tip block, and that block's events are lost until reload.
  - Reorged events stay.
- **Scenario:** a missed Transfer leaves the old owner seeing "Yours". Sell then sends a real approval and a real `validate` (Seaport doesn't check ownership), leaving a dormant listing as in finding 4. The real owner sees no Claim button until reload.
- **Fix:** re-read the last 30 or so blocks each sync, or trail the head by 2, and check `ownerOf` before listing or accepting.
- **Ran / reasoned:** reasoned.

### 8. Low: after a proof, the display ignores late tickets
- **Where:** [main.ts:1245](../frontend/src/main.ts#L1245), [main.ts:1896](../frontend/src/main.ts#L1896)
- **What's wrong:** windows are computed from every ticket, including late ones.
- **Scenario:** a sniper's late slot gets "The moment falls in X's window" and "it landed here", while the real winner appears to have lost until finalization.
- **Fix:** drop `S.late` from `stakes()` once proven, and label late cards.
- **Ran / reasoned:** reasoned.

### 9. Low: `classify` accepts orders that can never fill
- **Where:** [seaport.ts:124](../frontend/src/seaport.ts#L124), [seaport.ts:144](../frontend/src/seaport.ts#L144)
- **What's wrong:** these are not checked: `conduitKey`, ERC721 amounts equal to 1, zero token and identifier on the native or ERC20 side, and a non-zero price. `stillFillable` misses them too.
- **Scenario:** a bidder holding the WETH posts such an offer. It becomes the "best offer", hides the real one behind the main Accept button, and costs the owner an approval before the fill fails.
- **Fix:** add those checks to `classify`.
- **Ran / reasoned:** reasoned.

### 10. Low: names
- **Where:** [main.ts:1314](../frontend/src/main.ts#L1314), [names.ts:35](../frontend/src/names.ts#L35)
- **What's wrong:**
  - The "X sells it for…" line under the dial shows the name alone, unlike `nameAndAddr` elsewhere.
  - The library returns the raw reverse string and verifies it only inside its own registry. A `.gwei` or `.wei` registry record without its suffix (a bare label, or one ending `.eth`) would be shown as written.
- **Fix:** use `nameAndAddr` there, and require the suffix that matches `found.system`.
- **Ran / reasoned:** reasoned. I did not read the registry contracts, so whether such a record can be set is unknown.

### 11. Low: stale data and clock
- **Where:** [main.ts:284](../frontend/src/main.ts#L284), [main.ts:957](../frontend/src/main.ts#L957), [main.ts:686](../frontend/src/main.ts#L686)
- **What's wrong:**
  - The shown price comes from the local clock, while the paid value comes from the chain.
  - After the first load, RPC failures are silent, with no "stale" indicator.
  - Errors from a carried-on `fill`, `accept`, `list` or `offer` are stored under keys that are never rendered.
- **Scenario:** a user whose clock is a week slow sees half the real price until the wallet prompt. During an RPC outage the page shows old listings and an open sale with no warning.
- **Fix:** offset the meter by `blockTime − Date.now()`, show a "last updated" or connection-lost notice, and store carry-on errors under `trade`.
- **Ran / reasoned:** reasoned.

### Info
- **No CSP or `frame-ancestors`.** The wallet-supplied account string is put into HTML unescaped ([main.ts:886](../frontend/src/main.ts#L886)); validate it with `isAddress`.
- **Safe-style wallets** return a non-transaction hash, so the page spins for 30 minutes.
- **WalletConnect** is pinned to 2.10.0 (2023). `wcScript` isn't reset when the script loads without its global ([wallet.ts:82](../frontend/src/wallet.ts#L82)). The shared project ID needs this domain on its allow-list.
- **Missing actions:** there is no UI for `refundSeed`, no `proveCrossingNow` fallback, and no unwrap for WETH.
- **RPC load:** logs are rescanned from the deploy block on every load, and the default RPC is public with no fallback.
- **Cart:** 100 spread-out slots may exceed the transaction gas cap under Glamsterdam. A `#slots=` link pre-fills a cart that Buy then purchases.
- **`lateTickets()`:** a failed multicall chunk silently undercounts.

## Checked and found correct
- **Build:** `tsc --noEmit` and `vite build` pass.
- **Chain enforcement:** viem asserts the wallet's chain before every send; `action()` gates on it too.
- **Buy and cart:**
  - The slot is captured before the send and the price is read fresh; excess over the 1% headroom is refunded.
  - The cart note is built from the receipt, and double clicks are blocked.
- **Seaport orders:** shapes, the fixed-price check on both sides, fill value equal to the listed price, recipients, random salt, the counter at cancel, and no signature requests.
- **Approvals:** Seaport only for tickets; WETH allowance is an exact sum and is never lowered.
- **Transactions:** reverted, cancelled and replaced ones are reported as failures. Account switches stop a multi-step flow.
- **Winner, claimed, late and voided statuses** are read from the contract.
- **Header rebuild** is checked against the block hash.
- **Injection:** every HTML sink with name-, order- or RPC-derived text is escaped, and no token URI is read.
- **Names:** forward-verified per system, normalization enforced, no CCIP-Read, never used as a destination.
- **WalletConnect SRI:** the pinned hash matches the file jsDelivr serves, and the bundle loads no further scripts.
- **Dependencies:** the lockfile has integrity hashes for all 108 packages, all from the npm registry. The names package has no dependencies or install scripts.
- **Constants:** the Seaport, WETH, Multicall3, Chainlink and beacon genesis values match mainnet.

Harness scripts are in a scratch copy (`poison.mts`, `scan.mts`).
