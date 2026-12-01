# 13. Claude Opus 5.5: frontend review, 2026-11-30

An AI review of the web frontend (`frontend/`), kept as the reviewer wrote it (local paths removed). Line numbers point at the code as it was at the time of the review, not the current code.

- **Result:** 5 bugs
- **What changed:** All fixed, each with a browser test (`frontend/e2e/`)

---

I reviewed the money-moving flows, wrote the browser e2e suite under `frontend/e2e/`, and found five real bugs. Each one is reproduced by a test and has a suggested patch.

**Before anything else, an incident.** While stopping my own dev server, my `pkill -f "bash ./run.sh"` also matched and killed two other agents' jobs: `formal/model/run.sh --games 300 --seed 1` (pid 59801) and `formal/kontrol/run.sh build` (pid 63198). I didn't restart them; whoever owns them needs to re-run them. From then on I only stopped processes by exact PID.

## Test results
- **Current code (commit 1082611):** 18 passed, 0 failed, 5 todo. The 5 todo tests are the bug reproductions; all five fail as expected, so each bug reproduces.
- **With all patches applied** (served from a patched copy): the whole suite passes, including the five bug tests.
- A run takes about 6 minutes.

Run it with `frontend/e2e/run.sh`. It forks mainnet with anvil on :8552, deploys with the real deploy script, serves the page with Vite on :5181, runs the tests and stops everything. It writes nothing into the repo: forge output, Vite's cache and logs go to a temp folder, and `.env.local` isn't read.

**One change from your instructions:** drpc's public endpoint started returning HTTP 429 to the fork and the deploy hung, so the fork and the page's mainnet reads now default to publicnode. `E2E_FORK_URL` and `E2E_MAINNET_RPC_URL` switch back.

## Bugs found
Lines are in `frontend/src` at commit 1082611.

1. **Medium: Buy pressed while the dial is still moving buys the wrong slot.**
   - **Where:** `main.ts:376-394` (`buy()` reads `pickedSlot()`), `main.ts:333-344` (`onTune` changes the pick every animation frame), `main.ts:1987-1990` and `main.ts:1973-1979` (a typed slot or date makes the dial glide there).
   - **Repro:** type a slot, press Enter, then click Buy within about 0.75 s (or Tab + Enter). Grace typed slot 16,451,999 (Mar 5, 12:00:11 UTC) and got 16,433,976, 60 hours earlier; another run got a slot 6 days off.
   - **What the user sees:** the dial ends on the typed slot and still offers it as free. The "is yours" note is erased by the glide (`main.ts:342`), so they're never told which slot they bought.
   - **Fix:** a `tuner.moving` flag, and `buy()` refuses while the dial is moving.
2. **Low–Medium: a successful cart purchase is reported as failed.**
   - **Where:** `main.ts:126` (`refresh()` returns at once if a refresh is already running) and `main.ts:410-416` (`buyCart` counts the slots from a ticket index that hasn't caught up).
   - **Repro:** a background refresh is in flight when the receipt arrives. Frank got all 3 slots and the page said "0 of 3 slots are yours. 3 were taken first, and refunded."
   - **Fix:** count the slots from the receipt's `Bought` events, and have `refresh()` queue one more read instead of dropping the call.
3. **Medium: a transaction the user cancels in their wallet is reported as done.**
   - **Where:** `main.ts:289-290` (`run`) and `main.ts:1418-1419` (`runSteps`).
   - **Why:** when a transaction is replaced, viem returns the replacement's receipt, and a wallet "Cancel" (0 ETH to yourself, same nonce) succeeds.
   - **Repro:** the page said "Slot 16,307,999 is yours" and the slot has no owner. For a listing, a cancelled approval is treated as done and a dead order gets posted.
   - **Fix:** `confirmed(hash)` uses `onReplaced` and fails when the reason is `cancelled` or `replaced`. A speed-up still counts.
4. **Low: switching accounts mid-flow sends the remaining steps from the new account.**
   - **Where:** `main.ts:1416` (`runSteps` reads the current account again before each step).
   - **Repro:** making an offer, Dave's wallet wrapped WETH, then Grace's approved and posted, and the page said "Offer of 0.0042 ETH posted".
   - **Fix:** take the account once at the start and stop if it changes.
5. **Low–Medium: orders that only start in the future show as live.**
   - **Where:** `seaport.ts:170` (only `endTime` is checked).
   - **Repro:** a fake 0.5 WETH offer starting in 30 days showed as "Best offer … Accept $828" and hid the real best offer. Accepting it can first cost the owner a `setApprovalForAll`, and then fails as "That order has expired."
   - **Fix:** also require `startTime <= now`.
6. **Low: the result of Prove is never shown** (`main.ts:1739-1743`). The note sits inside a block that disappears once the proof lands, and the same happens to the error when someone else proves first. No patch; render the note outside that block.
7. **Low: accepting an offer approves Seaport before checking that the offer is still valid** (`main.ts:1515-1528`). A stale offer wastes the approval transaction, and approving can revive the user's old hidden listings, which they can't cancel from the page. No patch.

**Smaller notes:**
- Without a dollar price, the accept button says "Accept 0.02 ETH" but pays WETH.
- After 180 s viem stops waiting for a receipt and Buy becomes clickable again while the first transaction can still land.
- Names (.gwei/.wei/.eth) replace addresses in "For sale by…" and "Best offer … from …"; it's worth showing the short address next to them.
- After a proof, `lateTickets()` makes two calls per ticket on every 4-second poll.

**Checked and fine:** UTC conversions (browsers set to UTC+14 and UTC−8), slot rounding, the 1% headroom and refund, cart totals, buyMany's skip-and-refund, price parsing, ETH vs WETH, every Seaport order field, approval scope, double clicks, the wrong-chain guard, filling a stale listing (caught before anything is sent), no signature requests, and the claim amount.

## Flows the tests cover (all pass)
- **Buying:**
  - one slot picked by typing a UTC date and time (owned id = the slot shown, double click sends exactly one transaction, buyer pays price + gas, pot grows by the price);
  - a 3-slot cart;
  - a cart slot someone else takes first, both when the page sees it in time and when it's front-run in the same block (the third slot's price comes back);
  - a "not before" ticket.
- **Trading:**
  - listing at a typed price: the Seaport order asks exactly that many wei of ETH, paid to the seller, with sane start and end times;
  - buying that listing: the seller gets exactly the price;
  - a WETH offer: wraps only the shortfall, approves the exact amount, offer goes to the bidder;
  - accepting it: WETH moves by exactly the amount;
  - cancelling a listing and an offer;
  - trying to fill an order cancelled since the page last looked: an error, nothing sent.
- **Wallet:** wrong chain, with the switch refused and then allowed; no wallet ever asked to sign.
- **Settling:**
  - sales stop as soon as a 200M block exists;
  - Prove sends a header whose keccak equals the block hash;
  - a sniper's late ticket is listed as late and can't win;
  - Finalize after 24 hours: the winners match my own calculation from the `Bought` events;
  - Claim pays exactly pot / winners.

## Not tested
- WalletConnect (the page only offers it on mainnet).
- The "Clear them" void path (needs 1,000+ late slots).
- A 100-slot cart.
- Touch, drag and flick gestures on the dial (tests type into the readout).
- Restoring the wallet after a reload, and mobile layouts.
- Real post-Glamsterdam headers (`npm run smoke` covers those).

## Time and cleanup
About 1 hour 5 minutes of wall time. Every anvil and Vite process I started has stopped, ports 8552, 8562, 5181 and 5191 are free, and my temp folders are deleted. I didn't touch the other uncommitted changes in the repo; they come from other agents.

Everything is in `frontend/e2e/`:
- `README.md`: how to run it, what each test asserts, and the findings in more detail
- `run.sh`
- `tests/01-trade.test.mjs`
- `tests/02-known-bugs.test.mjs`
- `tests/03-settle.test.mjs`
- `patches/BUG-1…5-*.diff` and `patches/ALL-fixes-combined.diff`: each applies with `git apply` and typechecks with `tsc --noEmit`; none are applied
