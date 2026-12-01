# 19. Claude Fable 5.2, xhigh: frontend review, 2026-12-01

An AI review of the web frontend (`frontend/`), kept as the reviewer wrote it (local paths removed). Line numbers point at the code as it was at the time of the review, not the current code.

- **Result:** 4 medium, 3 low
- **What changed:** Fixed before launch

---

**Verdict:** nothing in `b87907e` needs to block today's launch. I found no critical or high issues, but four medium ones, two of which should be fixed before the gas limit gets near 200M. Before uploading, do the two manual checks under "Before launch" below.

I reviewed an export of commit `b87907e`. The `frontend/` working tree changed while I was reviewing (RPC fallback, `_headers`, `wrangler.jsonc`); those later edits are not reviewed. Line numbers below are for `b87907e`.

## Before launch
- **Smoke the built page by hand.** The e2e suite runs the Vite dev server, where the CSP plugin is off and WalletConnect is disabled, so the production build has no automated coverage. Connect a browser wallet and a phone via the WalletConnect QR code on the real build.
- **Check what the build baked in.** Search the built JS for the pool address and deploy block (finding 5).

## Medium

1. **A freshly loaded page can sell tickets that can't win** — [main.ts:156](../frontend/src/main.ts#L156), [main.ts:228](../frontend/src/main.ts#L228), [main.ts:503](../frontend/src/main.ts#L503)
   - **What's wrong:** `crossedUnproven` only knows about a crossing once the scan has finished or the latest block is itself at 200M. `quickCrossing` runs only in the second case.
   - **Scenario:** 200M was hit an hour ago, nobody has proven it, and the limit has dipped just under. A visitor loads the page; the first scan needs about 7,800 block reads, which I estimate takes minutes on a public RPC. Until it ends, Buy is shown, `stillSelling` passes, and the ticket is late.
   - **Fix:** don't sell until the first scan has completed, and have the buy re-check await the in-flight scan. Far from 200M the first scan is 13 reads, so this costs nothing today.
   - **Evidence:** read counts ran on a mock chain; the buy path is reasoned.

2. **Your own old orders on a slot survive when the slot changes hands** — [main.ts:1703](../frontend/src/main.ts#L1703), used at [1723](../frontend/src/main.ts#L1723), [1795](../frontend/src/main.ts#L1795), [1813](../frontend/src/main.ts#L1813)
   - **What's wrong:** the flows cancel only your old listings of the slot, never your old offers on it. `makeOffer` cancels neither.
   - **Scenario:** you offer 1 WETH for slot X, then buy X from its listing for 0.5 ETH. The offer stays open ("your own ticket"). You list X for 0.6; the buyer pays 0.6 and immediately accepts your 1 WETH offer. You are out 0.4 and hold X again.
   - **Mirror case:** an old cheap listing of X revives if you get X back through an accepted offer.
   - **Fix:** in list, fill, accept and offer, cancel every open order of yours on that slot, both kinds.
   - **Evidence:** reasoned.

3. **Heavy RPC load exactly when the crossing happens** — [chain.ts:337](../frontend/src/chain.ts#L337), [main.ts:254](../frontend/src/main.ts#L254), [chain.ts:287](../frontend/src/chain.ts#L287)
   - **What's wrong:** once the limit is within about 1.7% of 200M, every page load reads up to about 7,900 full blocks, and this continues for the 24 hours between proof and finalization.
   - **Also:** `lateTickets` re-reads two calls per ticket on every block after a proof, and `runStart` re-walks the whole 200M run on every poll if the limit is at 200M after the deadline.
   - **Scenario:** traffic peaks at the crossing, the RPC rate-limits, and pool reads fail for everyone.
   - **Fix:** after a proof, scan only blocks before `crossingBlock`; derive lateness from `ticket.block >= crossingBlock`; skip `quickCrossing` after the deadline.
   - **Evidence:** read counts ran on a mock chain; the rate-limit effect is reasoned.

4. **The dormant-order guards switch off silently when the market read fails** — [main.ts:236](../frontend/src/main.ts#L236), [main.ts:1674](../frontend/src/main.ts#L1674), [main.ts:1747](../frontend/src/main.ts#L1747)
   - **What's wrong:** the catch leaves `S.myOrders` empty or stale, and the guards read it as "no dormant orders".
   - **Scenario:** the RPC rejects the Seaport log query at load. You press Sell: no old listing is cancelled, and `approveSeaport` revives listings it should have refused.
   - **Fix:** track whether the last market read succeeded, and refuse list, offer, fill and accept (not cancel) while it hasn't.
   - **Evidence:** reasoned.

## Low

5. **The build guard checks presence only** — [vite.config.ts:41](../frontend/vite.config.ts#L41)
   - **Scenario:** with the anvil `.env.local` present and only the chain id and RPC URLs overridden, the build passed with the anvil pool address and deploy block inside.
   - **Also:** `VITE_POOL_ADDRESS=0x...` with `VITE_DEPLOY_BLOCK=0` passed too.
   - **Fix:** require `isAddress` and a non-zero block, and print the values being baked in.
   - **Evidence:** ran both builds.

6. **The CSP allows any script on jsdelivr** — [vite.config.ts:20](../frontend/vite.config.ts#L20)
   - **Fix:** use the exact file URL as the source.
   - **CSP status:** it does not break the build. In headless Chromium the page booted with zero violations, and the WalletConnect script loaded and initialised. The SRI hash matches, and the script has no `eval`.
   - **Not exercised:** the QR modal and verify iframe, which need the live relay.
   - **Evidence:** ran, except the QR modal and iframe.

7. **`prove` falls back to `proveCrossingNow` on any error** — [main.ts:624](../frontend/src/main.ts#L624)
   - **Scenario:** a network blip while fetching the header records a later block as the crossing, and the note still says "200M block proven".
   - **Fix:** fall back only on the "couldn't rebuild" error, and say which block was recorded.
   - **Evidence:** reasoned.

## Your other questions
- **Can the scan miss or wrongly report a block on mainnet?** No. Against a brute-force answer on a mock chain obeying the real rule, 7,219 incremental scans (including sleeping-tab jumps) gave 0 mismatches.
- **Can a stale scan reopen sales?** I found no path. A scan result never overwrites a quick answer with null, and `salesOpen` is only ever forced to false between pool reads.
- **Can a user sign something other than what's shown?** I found none. `classify` rejects every shape I tried by reading, and the order hash is re-derived from the parameters before an order is shown.

`tsc --noEmit` is clean. I changed nothing tracked in the repo; builds went to a scratch directory, though Vite may have written ignored temp files under `frontend/node_modules` through a symlink.
