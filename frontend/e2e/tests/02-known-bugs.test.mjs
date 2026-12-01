// Reproductions of bugs found in review (see ../README.md and ../patches/). Each test asserts the
// CORRECT behaviour, so it failed while the bug was there. All five are fixed (Dec 1, 2026), so these
// are regression tests now: a failure here means the bug came back.
//
// They use their own accounts and slots 60+ days out, so they don't disturb 01 or 03.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  ACCOUNTS,
  ITEM,
  POOL,
  SEAPORT,
  WETH,
  boughtBy,
  chainTime,
  client,
  decodeCall,
  encode,
  mine,
  ownerOf,
  read,
  seaportAbi,
  send,
  slotAtOrAfter,
  wethAbi,
  zeroAddress,
} from "../lib/chain.mjs";
import { actionButton, closeBrowser, connect, goToSlot, holdRpc, openApp, readout, settle, typeSlot, waitFeedback } from "../lib/app.mjs";
import { isoDay, parseEther, until } from "../lib/expect.mjs";

const zeroHash = `0x${"0".repeat(64)}`;
const apps = [];
async function open(who, opts) {
  const app = await openApp(ACCOUNTS[who], opts);
  apps.push(app);
  await connect(app.page);
  await settle(app.page);
  return app;
}
let now;
const slotOnDay = (days, hms = "12:00:00") => slotAtOrAfter(Date.parse(`${isoDay(now + days * 86_400)}T${hms}Z`) / 1000);

describe("fixed bugs (regression tests)", () => {
  before(async () => {
    now = await chainTime();
  });
  after(async () => {
    for (const a of apps) await a.close();
    await closeBrowser();
  });

  it("BUG-1: pressing Buy while the dial still glides to a typed slot never buys a slot it passes over", async () => {
    const { page, wallet } = await open("grace");
    const typed = slotOnDay(95);
    const n0 = wallet.sent().length;
    await typeSlot(page, typed); // Enter: the dial glides there for ~0.75 s
    await actionButton(page, "Buy this slot").click(); // a quick user, or Tab + Enter
    const shown = await settle(page);
    assert.equal(shown.slot, String(typed), "the dial ends on the typed slot");
    await page.waitForTimeout(1_000);
    // Fixed, the page may refuse while the dial moves (nothing sent) or buy the typed slot. Never another one.
    const sent = wallet.sent().slice(n0).filter((e) => e.result);
    if (!sent.length) return;
    await client.waitForTransactionReceipt({ hash: sent[0].result });
    const bought = decodeCall(sent[0].params[0]).args[0];
    const off = Number(bought) - typed;
    assert.equal(bought, BigInt(typed), `typed slot ${typed} (${shown.date} ${shown.time} UTC), but the transaction bought slot ${bought}: ${off} slots (${(off * 12 / 3600).toFixed(1)} h) away. The dial still offers ${typed} as free.`);
  });

  it("BUG-2: after a cart purchase, the note counts the slots bought even if a background refresh was running", async () => {
    const { page, wallet } = await open("frank");
    const slots = [slotOnDay(70), slotOnDay(70) + 5, slotOnDay(70) + 10];
    for (const s of slots) {
      await goToSlot(page, s);
      await actionButton(page, "+ Add").click();
      await settle(page);
    }
    // A background refresh is mid-flight when the purchase confirms (here: its log query is slow).
    const hold = await holdRpc(page, (m) => m === "eth_getLogs");
    try {
      await mine();
      await until(() => hold.held > 0, { what: "the page's background refresh to start" });
      await actionButton(page, "Buy 3 slots").click();
      const note = await waitFeedback(page, /yours/);
      for (const s of slots) assert.equal(await ownerOf(s), ACCOUNTS.frank, "Frank did get every slot");
      assert.match(note, /^3 slots are yours\./, `the page told Frank: "${note}"`);
    } finally {
      await hold.release();
    }
    void wallet;
  });

  it("BUG-3: a purchase the user cancels in their wallet is not reported as bought", async () => {
    const { page, wallet } = await open("erin");
    const slot = slotOnDay(75);
    await goToSlot(page, slot);
    wallet.cancelNext = true; // the wallet sends it, then the user hits "Cancel" (0 ETH to self, same nonce)
    await actionButton(page, "Buy this slot").click();
    const note = await waitFeedback(page, /is yours|cancel|replaced|rejected|fail/i, 60_000);
    assert.equal(await ownerOf(slot), null, "the slot was not bought");
    assert.doesNotMatch(note, /is yours/, `the page said: "${note}"`);
  });

  it("BUG-4: switching accounts in the wallet mid-way through a multi-step offer doesn't post the rest from the other account", async () => {
    const { page, wallet } = await open("dave");
    const target = (await boughtBy(ACCOUNTS.frank)).at(0)?.id ?? (await boughtBy(ACCOUNTS.bob)).at(0).id;
    await goToSlot(page, Number(target));
    await actionButton(page, "Make offer").click();
    await page.locator("#trade-amount").fill("0.0042");
    const n0 = wallet.sent().length;
    let first = true;
    wallet.onSend = async () => {
      if (!first) return;
      first = false;
      await wallet.switchAccount(ACCOUNTS.grace); // the user picks another account while the first step is out
    };
    await page.locator("#trade-form button", { hasText: "Post offer" }).click();
    // Wait for the whole flow to end (posted, stopped, or failed), not just its first note.
    await page.waitForFunction(() => !/Posting…/.test(document.getElementById("tuner")?.textContent ?? "") && /posted|switched|rror|reject|failed/i.test(document.getElementById("ballot-feedback")?.textContent ?? ""), null, { timeout: 60_000 });
    wallet.onSend = null;
    const note = (await readout(page)).feedback;
    const froms = wallet.sent().slice(n0).filter((e) => e.result).map((e) => e.params[0].from.toLowerCase());
    assert.ok(froms.length >= 1, `nothing was sent (${note})`);
    assert.deepEqual([...new Set(froms)], [ACCOUNTS.dave.toLowerCase()], `steps were sent from: ${froms.join(", ")}; the page said "${note}"`);
  });

  it("BUG-5: an order that only starts in the future isn't shown as live (a fake high offer hides the real one)", async () => {
    // Dave posts a 0.5 WETH offer on one of Frank's slots that only becomes fillable in 30 days.
    const target = (await boughtBy(ACCOUNTS.frank)).at(1)?.id ?? (await boughtBy(ACCOUNTS.bob)).at(1).id;
    const holder = await ownerOf(target);
    const amount = parseEther("0.5");
    await send(ACCOUNTS.dave, WETH, encode(wethAbi, "deposit"), amount);
    await send(ACCOUNTS.dave, WETH, encode(wethAbi, "approve", [SEAPORT, amount * 10n]));
    const t = BigInt(await chainTime());
    const params = {
      offerer: ACCOUNTS.dave,
      zone: zeroAddress,
      offer: [{ itemType: ITEM.ERC20, token: WETH, identifierOrCriteria: 0n, startAmount: amount, endAmount: amount }],
      consideration: [{ itemType: ITEM.ERC721, token: POOL, identifierOrCriteria: target, startAmount: 1n, endAmount: 1n, recipient: ACCOUNTS.dave }],
      orderType: 0,
      startTime: t + 30n * 86_400n,
      endTime: t + 60n * 86_400n,
      zoneHash: zeroHash,
      salt: 42n,
      conduitKey: zeroHash,
      totalOriginalConsiderationItems: 1n,
    };
    await send(ACCOUNTS.dave, SEAPORT, encode(seaportAbi, "validate", [[{ parameters: params, signature: "0x" }]]));
    const who = Object.entries(ACCOUNTS).find(([, a]) => a === holder)[0];
    const { page } = await open(who);
    await goToSlot(page, Number(target));
    await page.waitForTimeout(5_000); // a poll or two
    const r = await readout(page);
    assert.doesNotMatch(r.stake, /Best offer: 0\.5 ETH/, `the owner sees: ${r.stake} [${r.buttons.join(" | ")}]`);
    void client;
  });
});

export { read };
