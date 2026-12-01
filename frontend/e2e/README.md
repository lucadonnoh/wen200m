# Browser end-to-end tests

These tests drive the real page in Chrome (Playwright) with a mock wallet, on an anvil fork of mainnet that has the real Seaport 1.6 and WETH. After each money-moving flow they read the chain and check that what happened is exactly what the page showed and meant to do: which slot, how many wei, who paid whom.

```sh
frontend/e2e/run.sh                          # everything: fork, deploy, serve, test, tear down (~6 min)
frontend/e2e/run.sh tests/01-trade.test.mjs  # just some files (they share the chain: keep the order)
```

You need `anvil`/`forge`/`cast` (Foundry), `node` (≥ 20; nvm is loaded if `node` isn't on PATH), `jq`, `curl` and `lsof`. The first run installs `playwright-core` into `e2e/node_modules`. The browser is the Chrome for Testing already in `~/Library/Caches/ms-playwright/chromium-1243`; set `E2E_CHROME` to use another one.

**What `run.sh` does:**

1. Starts `anvil --fork-url $E2E_FORK_URL --chain-id 31337` on port **8552**.
2. Clears the EIP-7702 delegations that the well-known anvil accounts carry on mainnet.
3. Deploys with the real `script/DeployMomentPool.s.sol`, so the pool has the launch config.
4. Serves the frontend with Vite on **127.0.0.1:5181**:
   - `VITE_RPC_URL=/rpc` is proxied to the fork;
   - `VITE_CHAIN_ID=31337`;
   - the pool address and deploy block come from the deploy step.
5. Runs `tests/*.test.mjs` one file after another with `node --test`.
6. Stops everything it started: on success, on failure, and on Ctrl-C.

**Nothing in the repo is written.** forge's `out`/`cache`/`broadcast`, Vite's cache and every log go to a temp dir. Vite's `envDir` is pointed there too, so `frontend/.env.local` is never read. The temp dir is deleted after a green run. It's kept (and printed) after a failure, together with screenshots of the failing page.

**Settings (environment variables):**

| Variable | Default | Meaning |
|---|---|---|
| `E2E_FORK_URL` | `https://ethereum-rpc.publicnode.com` | What anvil forks. drpc's public endpoint answers a fork with HTTP 429 under load, which left the deploy hanging. |
| `E2E_MAINNET_RPC_URL` | same as above | The page's own mainnet reads: the live gas-limit strip, ETH/USD, names. |
| `E2E_ANVIL_PORT` | `8552` | anvil's port |
| `E2E_VITE_PORT` | `5181` | Vite's port |
| `E2E_HEADED=1` | | Watch the browser. |
| `E2E_SERVE=1` | | Bring everything up and wait, without running the tests. |
| `E2E_KEEP_WORK=1` | | Keep the temp dir after a green run. |
| `E2E_FRONTEND_DIR` | | Serve a patched copy of `frontend/` instead (see [Checking a fix](#checking-a-fix)). |

## How the tests work

### The mock wallet ([`lib/wallet.mjs`](lib/wallet.mjs))

It announces itself over EIP-6963 as "E2E Wallet". Every request goes through a Playwright binding to a Node object, which behaves like a real wallet:

- **Handled by the wallet itself:** accounts, the chain id and chain switching (which can be refused).
- **Forwarded to anvil:** everything else, including `eth_sendTransaction` (the dev accounts are unlocked there).
- **Logged:** every request, so a test can decode exactly what the page asked the user to sign.
- **Refused, as a real wallet would:**
  - a `from` that isn't the selected account;
  - a transaction while the wallet is on another chain;
  - any signature request (the site promises it never asks for one, and a test checks that).
- **Scriptable:**
  - reject the next transaction;
  - switch accounts (emits `accountsChanged`);
  - run a hook before each send;
  - make the user "cancel" a pending transaction: it is replaced with a 0-ETH transfer to self at the same nonce and a higher fee, as MetaMask's Cancel does.

### Everything else

- **Clock** ([`lib/app.mjs`](lib/app.mjs)): the page reads `Date.now()`, for the sales window and for when the Finalize button shows. A small shim keeps the page's clock in step with anvil's after `evm_increaseTime`.
- **Expected values** ([`lib/chain.mjs`](lib/chain.mjs), [`lib/expect.mjs`](lib/expect.mjs)) come from the tests' own ABIs and arithmetic, not from the app's modules, so a bug in the app can't hide itself in the check.
- **Time zones:** Alice's browser runs in `Pacific/Kiritimati` (UTC+14) and Bob's in `America/Los_Angeles` (UTC−8). A UTC/local-time mix-up would buy the wrong day for them.

## What each test asserts

### `tests/01-trade.test.mjs`: buying and trading

| Test | What it checks against the chain |
|---|---|
| Buy one slot, picked by typing a UTC day and time (browser in UTC+14) | The readout shows the first slot at or after the typed time, with its day and time in UTC. A **double click** sends exactly **one** `buy(slot)`, for that slot. `Bought.tokenId` is that slot. The value sent is between the price and price + 2%. The buyer's balance falls by exactly price + gas, so the headroom was refunded. The pot grows by exactly the price. The note names the slot. |
| Cart of 3 slots | The cart chips show the slots in UTC, and the URL carries `#slots=…`. One `buyMany` goes out, with exactly those slots. The buyer pays exactly 3 × price + gas and owns all 3. The note says "3 slots are yours", and the cart empties. |
| Cart slot taken by someone else before buying | The page drops it from the cart with a note. `buyMany` is sent with the other two only, and the buyer pays for 2. |
| Cart slot front-run in the same block (automine off; the other buyer pays a higher tip) | The page paid for 3. The buyer got 2 and paid exactly 2 × price + gas (the third came back). The note says "2 of 3 slots are yours. One was taken first, and refunded." |
| "Not before Aug 31" ticket (a day past the deadline typed) | The readout says "Not before Aug 31, 2027" with no time and no slot, and the button reads "Buy ticket". It sends `buyLater`. The buyer owns `LATER_BASE + n`, whose `Bought.guess` is the deadline. |
| Unreadable price (`0`, `-1`, `1e-19` ETH, `1e-3`) | The page shows "Enter a price in ETH." and sends nothing. |
| List at a typed price (`0.0123`) | The page sends `setApprovalForAll(Seaport, true)`, then `validate`. The order checks out against Seaport's `OrderValidated` event: see [The listing order](#the-listing-order) below. The order is validated and not cancelled. The page then shows "Listed for 0.0123 ETH" and a "Cancel listing" button. |
| Buy that listing (as Bob) | The page shows "sells it for 0.0123 ETH" and the buttons [Make offer, Buy]. It sends `fulfillOrder` with Alice's exact order and conduit key 0, with **value = 0.0123 ETH exactly**. Bob owns the ticket. **Alice's balance rises by exactly 0.0123 ETH.** Bob pays 0.0123 ETH + gas. The order is filled. |
| WETH offer (`0.02`) | The page sends `deposit` for exactly the WETH shortfall (only if needed), then `approve(Seaport, 0.02)` (only if needed), then `validate`. The order checks out: see [The offer order](#the-offer-order) below. The WETH balance and allowance cover it afterwards. |
| Accept the offer (as Bob) | The page shows "Best offer: 0.02 ETH from …". It sends `setApprovalForAll`, then `fulfillOrder` of Carol's exact order, with value 0. Carol owns the ticket. **Bob's WETH rises by exactly 0.02 and Carol's falls by exactly 0.02.** Bob's ETH only pays gas. |
| Cancel a listing, cancel an offer | Each sends one `cancel` with the maker's own order. Seaport reports both cancelled. The page goes back to "Sell" / "Make offer". Cancelling moves no WETH. |
| Fill a listing that was cancelled after the page last polled | The cancel is sent straight to the chain while the buyer's page is held from noticing new blocks. Clicking Buy shows "That order was cancelled." No transaction is sent and no ETH is spent. |
| Wallet on chain 1 | The wallet button says "wrong network". With the switch refused, Buy shows the rejection and nothing is sent. With the switch allowed, the same button switches, then buys the slot shown. |
| No signatures | No wallet was ever asked to sign anything. |

#### The listing order

Checked field by field against Seaport's `OrderValidated` event:

- offerer = the seller; zone 0; `FULL_OPEN`; conduit key 0; zone hash 0; salt ≠ 0; one consideration item;
- offer = `[ERC721, pool, slot, 1, 1]`;
- consideration = `[NATIVE, 0x0, 0, 0.0123e18, 0.0123e18, recipient = seller]`;
- `startTime` at or up to 10 minutes before the block that posted it;
- `endTime` 30–130 days later (about 120 days is expected).

#### The offer order

Checked the same way:

- offerer = the bidder; zone 0; `FULL_OPEN`; conduit key 0;
- offer = `[ERC20, WETH, 0, 0.02e18, 0.02e18]`;
- consideration = `[ERC721, pool, slot, 1, 1, recipient = bidder]`;
- times sane, as for the listing.

### `tests/03-settle.test.mjs`: settling (runs last; it ends the game on the fork)

| Test | What it checks |
|---|---|
| 200M block on chain, not proven yet | `evm_setBlockGasLimit(200M)`, then a block is mined, then a sniper buys straight from the contract. The page names that exact block ("Block N hit 200M") and offers "Prove it". It stops offering Buy, and says "Waiting for someone to prove it". |
| Prove | It sends `proveCrossing(header)`, where **`keccak256(header)` equals the 200M block's hash**. `crossingBlock` and `crossingTime` are that block's. The sniper's ticket `isLate`. The page says "1 ticket was bought after the 200M block". The Prove button is gone. |
| Finalize (24 h later) | After `evm_increaseTime`, the page shows Finalize and sends `finalize()`. `target` is the crossing time. The winners are worked out here from the `Bought` events: the closest guess bought before the block. `winnerCount` and `isWinner` match them. The late sniper, though closer, doesn't win. The page's "N winner(s) … X ETH each" matches pot / N. |
| Claim | The winner's own page shows a "winner" card with Claim. It sends `claim(id)`. **`Claimed.amount` is exactly pot / winners.** The owner's balance rises by that minus gas. The pool's balance falls by exactly that. The card then says "claimed". |

### `tests/02-known-bugs.test.mjs`: the bugs below, reproduced

Each test asserts the *correct* behaviour, so it fails while the bug is there. Each is marked `todo`, so the suite stays green. Node still runs them and prints `# BUG-n …` next to each. When a todo test starts passing, the fix works: drop its `todo` and keep it as a regression test.

#### Checking a fix

From the repo root:

```sh
R=$PWD; P=$(mktemp -d)
rsync -a --exclude node_modules --exclude e2e/node_modules frontend "$P/"
ln -s "$R/frontend/node_modules" "$P/frontend/node_modules"
ln -s "$R/frontend/e2e/node_modules" "$P/frontend/e2e/node_modules"
(cd "$P" && patch -p1 < "$R/frontend/e2e/patches/ALL-fixes-combined.diff")   # the paths are a/frontend/…
E2E_FRONTEND_DIR="$P/frontend" frontend/e2e/run.sh
```

## Results (Nov 30, 2026)

- **Unpatched frontend** (commit 1082611), full run: 18 passed, 0 failed, 5 todo. All five known-bug tests fail as expected, so each bug reproduces.
- **With `patches/ALL-fixes-combined.diff` applied** (through `E2E_FRONTEND_DIR`): the full suite passes, and all five bug tests now pass as well.
- About 6 minutes per run, most of it Seaport/WETH state fetched by the fork.

## Findings (Nov 30, 2026, at commit 1082611)

Severity means the harm to a user's money or their understanding of what they sign. The patches are in [`patches/`](patches/): one `.diff` per bug, plus `ALL-fixes-combined.diff`. Each applies with `git apply` and typechecks (`tsc --noEmit`).

### BUG-1 (Medium): Buy while the dial is still moving buys a slot the user didn't pick

**Where:**

- `main.ts:376-394` (`buy()` uses `pickedSlot()`);
- `main.ts:333-344` (`onTune` updates `S.pick` every animation frame);
- `main.ts:1987-1990` and `1973-1979` (a typed slot or day *glides* the dial there);
- `main.ts:1305` (the button deliberately carries no slot).

**What happens:** after a typed slot or day, the dial glides there for about 0.75 s, passing about a dozen other slots (measured). A Buy pressed in that window, by a quick click or by Tab + Enter, buys whatever slot is under the needle at that instant. Then the dial finishes on the typed slot and still offers it as free. `onTune` also deletes the "Slot N is yours" note on every frame of the move (`main.ts:342`), so the user doesn't see which slot they bought.

**Reproduced** (`02` BUG-1): Grace typed slot 16,451,999 (Mar 5, 2027 12:00:11 UTC).

- In one run she ended up owning **16,407,123 (Feb 27, 06:24:59)**, 6 days earlier.
- In another she ended up with 16,433,976, 60 hours earlier.

Either way, the dial ends on Mar 5 and offers it as free.

**Fix** (`BUG-1-buy-while-dial-moves.diff`): `tuner.moving`, and `buy()` refuses while it's true. Making typed values jump instead of glide would also help.

### BUG-2 (Low–Medium): A successful cart purchase can be reported as "0 of 3 slots are yours … taken first, and refunded"

**Where:**

- `main.ts:126`: `refresh()` returns at once while another refresh runs;
- `main.ts:410-416`: `buyCart` then counts the slots from a ticket index that hasn't caught up.

**What happens:** the note is wrong whenever a poll-triggered refresh is in flight when the receipt arrives. That is likely on mainnet with a public RPC, where a refresh takes a second or more against a 4 s poll. The cart is cleared, and the note persists. It also miscounts if the wallet switched accounts during the transaction.

**Reproduced** (`02` BUG-2): the page's log query is held, so the background refresh is guaranteed to be in flight.

**Reproduced** (`02` BUG-2): Frank got all 3 slots, and the page told him "0 of 3 slots are yours. 3 were taken first, and refunded."

**Fix** (`BUG-2-cart-note-from-receipt.diff`):

- `run()` can work out its note from the receipt, and `buyCart` counts the `Bought` events in it;
- `refresh()` queues one follow-up read instead of dropping the call.

### BUG-3 (Medium): A transaction the user cancels in their wallet is reported as done

**Where:** `main.ts:289-290` (`run`) and `1418-1419` (`runSteps`).

**What happens:** when a transaction is replaced, viem's `waitForTransactionReceipt` resolves with the *replacement's* receipt. Wallet "Cancel" is a 0-ETH self-send, so that receipt has status `success`. The page then says "Slot N is yours. Share your guess." though nothing was bought. In `runSteps`, a cancelled approval is taken as done, so the listing is posted anyway: it shows "Listed", but the order is dead.

**Reproduced** (`02` BUG-3): the page said "Slot 16,307,999 is yours." The slot has no owner.

**Fix** (`BUG-3-replaced-tx-is-not-success.diff`): `confirmed(hash)` passes `onReplaced` and fails on `cancelled` or `replaced`. A speed-up (`repriced`) still counts.

### BUG-4 (Low): Switching accounts in the wallet mid-flow sends the remaining steps from the other account

**Where:** `main.ts:1416`. `runSteps` re-reads `S.account` before every step.

**What happens:** an offer wraps WETH from account A, then approves and posts from account B. B's offer is unfunded and never shows, while the page says "Offer … posted". A's ETH sits as WETH.

**Reproduced** (`02` BUG-4): the steps were sent from Dave, then Grace, then Grace, and the page said "Offer of 0.0042 ETH posted".

**Fix** (`BUG-4-one-account-per-flow.diff`): the account is captured once, and the flow stops if the wallet switches. A switch also closes the open trade form.

### BUG-5 (Low–Medium): Orders that only start in the future are shown as live

**Where:** `seaport.ts:170` only filters on `endTime`.

**What happens:** anyone can `validate` an order with a far-future `startTime`. The page shows it as the best offer or the cheapest listing, on the dial and in the Market. Buy or Accept then fails with InvalidTime, which is shown as "That order has expired." A fake high offer also hides the real best offer behind the main Accept button. If the owner hasn't approved Seaport yet, pressing it first costs them a `setApprovalForAll` transaction (see BUG-7).

**Reproduced** (`02` BUG-5): the owner was offered "Accept $828" for an offer that starts in 30 days.

**Fix** (`BUG-5-hide-orders-not-started.diff`): filter on `startTime <= now`.

### BUG-6 (Low): The result of Prove is never shown

**Where:** `main.ts:1739-1743`.

**What happens:** `feedback("prove")` is rendered inside the block that only exists while a proof is still possible. On success, the block disappears with its "200M block proven" note. The same happens to the error when someone else's proof of the same block lands first.

**Fix:** not included as a patch. Render `feedback("prove")` (and `feedback("finalize")`) outside the conditional parts of `renderResolve`. Found by `03`, which waits on the chain instead.

### BUG-7 (Low): Accepting an offer approves Seaport before checking that the offer still stands

**Where:** `main.ts:1515-1528`.

**What happens:** a stale or fake offer costs the seller an approval transaction before the fill fails. Approving also revives any old listing of theirs that was dead only for lack of approval. The page hides such listings, so the user can't cancel them.

**Fix:** not included as a patch. Re-read `getOrderStatus`, the bidder's balance and allowance, and `startTime` before the approval step. List your own inactive orders with a Cancel button, or offer a "cancel all" (`incrementCounter`).

### Low and informational

- **The Accept button says ETH but pays WETH.** Without a dollar price, it reads "Accept 0.02 ETH" (`main.ts:1370`, `1853`) though the seller is paid WETH. The success note does say WETH. Label it "0.02 WETH".
- **Receipt timeout re-enables Buy.** viem's `waitForTransactionReceipt` gives up after 180 s, the error re-enables the button, and the original transaction can still land. A second press then costs a reverted purchase's gas, or posts a duplicate listing or offer. Pass `timeout: 0`, or keep the button pending with a "still waiting" note.
- **Names stand in for addresses.** "For sale by X" and "Best offer … from X" show a `.gwei`/`.wei`/`.eth` name instead of the address. They are display only and forward-verified, but GNS and WNS outrank ENS, so a seller picks which name shows (e.g. `vitalik.gwei`). Show the short address next to the name wherever money is involved.
- **Heavy reads after a proof.** `lateTickets()` makes 2 × (every ticket) calls on every 4 s poll until finalization. At thousands of tickets, that is hundreds of RPC calls per poll on a public endpoint.
- **Checked and fine:**
  - UTC conversions in UTC+14 and UTC−8, and slot rounding: ceil for typed times, nearest for the dial;
  - the 1% value headroom and the refund, and cart totals;
  - `buyMany`'s skip-and-refund, and the price parsing (`parseEther`; zero, negative and sub-wei values rejected);
  - ETH listings and WETH offers;
  - the order fields: offerer, recipient, amounts, item types, token id, times, salt, conduit key, and the counter at cancel;
  - the approval scope: `setApprovalForAll` on the pool only, to Seaport itself, not a conduit;
  - double clicks, the wrong-chain guard, and stale fills (caught in simulation, nothing sent);
  - no signature requests, and the claim amount.

## Not covered

- **WalletConnect.** The page only offers it on mainnet.
- **The void path ("Clear them").** It needs 1,000 or more late slots.
- **A cart of 100.**
- **The touch, drag and flick gestures.** The tests type into the readout instead. BUG-1 applies to a flick or tap too, since both glide.
- **Restoring the wallet after a reload.**
- **Mobile layouts.**
- **Header rebuilding for real post-Glamsterdam blocks.** The fork's blocks are anvil's own. `npm run smoke` covers real headers.
