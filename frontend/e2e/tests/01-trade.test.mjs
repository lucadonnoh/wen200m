// Buying and trading through the real page, with a mock wallet on an anvil mainnet fork (real Seaport
// 1.6 and WETH). Every test drives the UI like a user, then reads the chain and checks that what
// happened is exactly what the page showed and meant: the slot, the amounts, who paid whom.
//
// The tests run in order and share state (Alice's slot is sold to Bob, Carol's offer is accepted…).
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  ACCOUNTS,
  ITEM,
  LATER_BASE,
  POOL,
  SEAPORT,
  WETH,
  balance,
  boughtBy,
  buyDirect,
  chainTime,
  client,
  decodeCall,
  decodeLogs,
  encode,
  mine,
  ownerOf,
  poolAbi,
  read,
  rpc,
  seaport,
  seaportAbi,
  send,
  slotAtOrAfter,
  slotTime,
  txCost,
  weth,
  zeroAddress,
} from "../lib/chain.mjs";
import { actionButton, closeBrowser, connect, goToSlot, holdRpc, openApp, readout, settle, typeDateTime, waitFeedback } from "../lib/app.mjs";
import { eqWei, isoDay, parseEther, until, utcClock, utcDay } from "../lib/expect.mjs";

const zeroHash = `0x${"0".repeat(64)}`;
/** "0.02 ETH", optionally followed by " ($33.10)" once the page knows the dollar price. */
const ethRe = (amount) => `${amount.replace(".", "\\.")} ETH(?: \\(\\$[\\d,.]+\\))?`;
const S = {}; // state shared by the tests below
const apps = [];
async function open(who, opts) {
  const app = await openApp(ACCOUNTS[who], opts);
  apps.push(app);
  await connect(app.page);
  await settle(app.page);
  return app;
}
const lastSends = (wallet, from) => wallet.sent().slice(from).filter((e) => e.result);

/** The order a `validate` transaction posted, from its OrderValidated event. */
async function postedOrder(hash) {
  const r = await client.getTransactionReceipt({ hash });
  const ev = decodeLogs(r, seaportAbi, SEAPORT).find((e) => e.eventName === "OrderValidated");
  assert.ok(ev, "validate emitted OrderValidated");
  const block = await client.getBlock({ blockNumber: r.blockNumber });
  return { hash: ev.args.orderHash, p: ev.args.orderParameters, blockTime: Number(block.timestamp) };
}

function assertSaneTimes(p, blockTime) {
  assert.ok(Number(p.startTime) <= blockTime, `startTime ${p.startTime} is not after the block that posted it (${blockTime})`);
  assert.ok(blockTime - Number(p.startTime) <= 600, "startTime within 10 minutes before posting");
  const days = (Number(p.endTime) - blockTime) / 86_400;
  assert.ok(days > 30 && days <= 130, `endTime ${days.toFixed(1)} days after posting (expected about 120)`);
}

describe("buying and trading through the page", () => {
  before(async () => {
    S.now = await chainTime();
    S.deadline = Number(await read("deadline"));
    // Alice's browser is in UTC+14, Bob's in UTC-8: the page must still mean UTC everywhere.
    S.alice = await open("alice", { timezoneId: "Pacific/Kiritimati" });
    S.bob = await open("bob", { timezoneId: "America/Los_Angeles" });
    S.carol = await open("carol");
  });
  after(async () => {
    for (const a of apps) {
      assert.deepEqual(a.errors, [], "no uncaught errors in the page");
      await a.close();
    }
    await closeBrowser();
  });

  it("buys exactly the slot of the typed UTC day and time (browser in UTC+14), once, at the contract's price", async () => {
    const { page, wallet } = S.alice;
    const day = isoDay(S.now + 30 * 86_400);
    const r = await typeDateTime(page, day, "14:00:00");
    const wanted = Date.parse(`${day}T14:00:00Z`) / 1000;
    const slot = slotAtOrAfter(wanted); // the first slot at or after 14:00:00 UTC
    assert.equal(r.slot, String(slot), "slot shown under the dial");
    assert.equal(r.date, utcDay(slotTime(slot)), "day shown");
    assert.equal(r.time, utcClock(slotTime(slot)), "time shown (UTC)");
    assert.ok(slotTime(slot) - wanted < 12 && slotTime(slot) >= wanted);
    assert.deepEqual(r.buttons, ["+ Add", "Buy this slot"]);

    const n0 = wallet.sent().length;
    const [a0, p0] = await Promise.all([balance(ACCOUNTS.alice), balance(POOL)]);
    await actionButton(page, "Buy this slot").dblclick(); // a double click must not buy twice
    const note = await waitFeedback(page, /is yours/);
    assert.match(note, new RegExp(`Slot ${slot.toLocaleString("en-US")} is yours`));

    const sends = lastSends(wallet, n0);
    assert.equal(sends.length, 1, "exactly one transaction for a double click");
    const call = decodeCall(sends[0].params[0]);
    assert.equal(call.to, POOL.toLowerCase());
    assert.equal(call.functionName, "buy");
    assert.equal(call.args[0], BigInt(slot), "the transaction buys the slot shown");
    const { receipt, gas, value } = await txCost(sends[0].result);
    const bought = decodeLogs(receipt, poolAbi, POOL).find((e) => e.eventName === "Bought");
    assert.equal(bought.args.tokenId, BigInt(slot));
    assert.equal(Number(bought.args.guess), slotTime(slot));
    const price = bought.args.price;
    assert.ok(value >= price && value <= (price * 102n) / 100n, `sent ${value} for a price of ${price}: 1% headroom expected`);
    assert.equal(await ownerOf(slot), ACCOUNTS.alice);
    const [a1, p1] = await Promise.all([balance(ACCOUNTS.alice), balance(POOL)]);
    eqWei(a0 - a1, price + gas, "Alice paid the price plus gas (the headroom came back)");
    eqWei(p1 - p0, price, "the pot grew by the price");
    S.slotA = slot;
  });

  it("buys a cart of slots in one transaction and charges exactly for them", async () => {
    const { page, wallet } = S.bob;
    const base = slotAtOrAfter(Date.parse(`${isoDay(S.now + 40 * 86_400)}T09:00:00Z`) / 1000);
    const slots = [base, base + 300, base + 7_200]; // 9:00, an hour later, a day later
    for (const s of slots) {
      const r = await goToSlot(page, s);
      assert.equal(r.slot, String(s));
      await actionButton(page, "+ Add").click();
      await settle(page);
    }
    let r = await readout(page);
    assert.ok(r.buttons.includes("Buy 3 slots"), `buttons: ${r.buttons}`);
    const chips = await page.locator("#cart .chip-t").allTextContents();
    assert.deepEqual(chips, slots.map((s) => `${utcDay(slotTime(s)).replace(/, \d{4}$/, "")}, ${utcClock(slotTime(s))}`), "cart chips show the slots in UTC");
    assert.match(page.url(), new RegExp(`#slots=${slots.join(",")}$`));

    const n0 = wallet.sent().length;
    const b0 = await balance(ACCOUNTS.bob);
    await actionButton(page, "Buy 3 slots").click();
    const note = await waitFeedback(page, /slots are yours/);
    assert.match(note, /^3 slots are yours\./, `the note: "${note}"`);
    const sends = lastSends(wallet, n0);
    assert.equal(sends.length, 1);
    const call = decodeCall(sends[0].params[0]);
    assert.equal(call.functionName, "buyMany");
    assert.deepEqual(call.args[0], slots.map(BigInt));
    const { receipt, gas, value } = await txCost(sends[0].result);
    const bought = decodeLogs(receipt, poolAbi, POOL).filter((e) => e.eventName === "Bought");
    assert.deepEqual(bought.map((e) => e.args.tokenId), slots.map(BigInt));
    const price = bought[0].args.price;
    assert.ok(value >= 3n * price && value <= (3n * price * 102n) / 100n);
    for (const s of slots) assert.equal(await ownerOf(s), ACCOUNTS.bob);
    eqWei(b0 - (await balance(ACCOUNTS.bob)), 3n * price + gas, "Bob paid 3 × price plus gas");
    r = await readout(page);
    assert.equal(await page.locator("#cart .chip").count(), 0, "the cart is emptied");
    S.bobSlots = slots;
  });

  it("drops a cart slot someone else bought from the cart before buying", async () => {
    const { page, wallet } = S.bob;
    const base = slotAtOrAfter(Date.parse(`${isoDay(S.now + 45 * 86_400)}T09:00:00Z`) / 1000);
    const slots = [base, base + 5, base + 10];
    for (const s of slots) {
      await goToSlot(page, s);
      await actionButton(page, "+ Add").click();
      await settle(page);
    }
    await buyDirect(ACCOUNTS.dave, slots[1]); // Dave takes the middle one first
    const note = await waitFeedback(page, /no longer available and left your cart/);
    assert.match(note, new RegExp(utcClock(slotTime(slots[1]))));
    assert.equal(await page.locator("#cart .chip").count(), 2);
    const n0 = wallet.sent().length;
    const b0 = await balance(ACCOUNTS.bob);
    await actionButton(page, "Buy 2 slots").click();
    const bought = await waitFeedback(page, /slots are yours/);
    // (The note about the dropped slot stays above it.)
    assert.match(bought, /(?<!of )2 slots are yours\./, `the note: "${bought}"`);
    const sends = lastSends(wallet, n0);
    assert.deepEqual(decodeCall(sends[0].params[0]).args[0], [slots[0], slots[2]].map(BigInt));
    const { receipt, gas } = await txCost(sends[0].result);
    const price = decodeLogs(receipt, poolAbi, POOL).find((e) => e.eventName === "Bought").args.price;
    eqWei(b0 - (await balance(ACCOUNTS.bob)), 2n * price + gas, "Bob paid for 2 slots");
    assert.equal(await ownerOf(slots[1]), ACCOUNTS.dave);
  });

  it("when a cart slot is front-run in the same block, buyMany skips it, refunds it, and the page says so", async () => {
    const { page, wallet } = S.bob;
    const base = slotAtOrAfter(Date.parse(`${isoDay(S.now + 50 * 86_400)}T09:00:00Z`) / 1000);
    const slots = [base, base + 5, base + 10];
    for (const s of slots) {
      await goToSlot(page, s);
      await actionButton(page, "+ Add").click();
      await settle(page);
    }
    const n0 = wallet.sent().length;
    const b0 = await balance(ACCOUNTS.bob);
    await rpc("evm_setAutomine", [false]);
    try {
      // Dave's purchase of the last slot goes in first, in the same block (higher tip).
      const price = await read("price");
      await rpc("eth_sendTransaction", [{ from: ACCOUNTS.dave, to: POOL, value: `0x${((price * 101n) / 100n).toString(16)}`, data: encode(poolAbi, "buy", [BigInt(slots[2])]), maxPriorityFeePerGas: "0x77359400", maxFeePerGas: "0x174876e800" }]);
      await actionButton(page, "Buy 3 slots").click();
      await until(() => lastSends(wallet, n0).length === 1, { what: "the page's buyMany" });
      await mine();
    } finally {
      await rpc("evm_setAutomine", [true]);
    }
    await waitFeedback(page, /slots are yours|is yours/);
    // Read the note once the purchase flow is over (the button no longer says "Buying…").
    await page.waitForFunction(() => !/Buying…/.test(document.getElementById("tuner")?.textContent ?? ""), null, { timeout: 30_000 });
    const note = (await readout(page)).feedback;
    const sends = lastSends(wallet, n0);
    const { receipt, gas, value } = await txCost(sends[0].result);
    const bought = decodeLogs(receipt, poolAbi, POOL).filter((e) => e.eventName === "Bought");
    assert.deepEqual(bought.map((e) => e.args.tokenId), slots.slice(0, 2).map(BigInt), "Bob got the two free slots");
    const price = bought[0].args.price;
    assert.ok(value >= 3n * price, "the page paid for all 3");
    eqWei(b0 - (await balance(ACCOUNTS.bob)), 2n * price + gas, "the third slot's price came back");
    assert.equal(await ownerOf(slots[2]), ACCOUNTS.dave);
    assert.match(note, /2 of 3 slots are yours\. One was taken first, and refunded\./, `the note matches the chain (got: "${note}")`);
  });

  it("buys a shared “not before Aug 31” ticket when a day past the deadline is typed", async () => {
    const { page, wallet } = S.carol;
    await page.locator("#ro-date").fill("2027-09-15");
    const r = await settle(page);
    assert.equal(r.date, `Not before ${utcDay(S.deadline)}`);
    assert.equal(r.time, "");
    assert.equal(r.slot, "", "no slot number for the shared ticket");
    assert.deepEqual(r.buttons, ["Buy ticket"]);
    const sold0 = await read("laterSold");
    const n0 = wallet.sent().length;
    await actionButton(page, "Buy ticket").click();
    await waitFeedback(page, /Ticket bought/);
    const sends = lastSends(wallet, n0);
    assert.equal(sends.length, 1);
    assert.equal(decodeCall(sends[0].params[0]).functionName, "buyLater");
    const id = LATER_BASE + sold0 + 1n;
    assert.equal(await ownerOf(id), ACCOUNTS.carol);
    const { receipt } = await txCost(sends[0].result);
    const ev = decodeLogs(receipt, poolAbi, POOL).find((e) => e.eventName === "Bought");
    assert.equal(ev.args.tokenId, id);
    assert.equal(Number(ev.args.guess), S.deadline, "its guess is the deadline");
    S.laterId = id;
  });

  it("rejects a price it can't read, without sending anything", async () => {
    const { page, wallet } = S.alice;
    await goToSlot(page, S.slotA);
    await actionButton(page, "Sell").click();
    const n0 = wallet.log.length;
    for (const bad of ["0", "-1", "0.0000000000000000001", "1e-3"]) {
      await page.locator("#trade-amount").fill(bad);
      await page.locator("#ballot-action button", { hasText: "Close" }).waitFor();
      await page.locator("#trade-form button", { hasText: "List for sale" }).click();
      await waitFeedback(page, /Enter a price in ETH/);
    }
    assert.equal(wallet.log.slice(n0).filter((e) => e.method === "eth_sendTransaction").length, 0);
  });

  it("lists a ticket at the typed price: Seaport order for exactly that many wei of ETH, to the seller, sane times", async () => {
    const { page, wallet } = S.alice;
    await page.locator("#trade-amount").fill("0.0123");
    const n0 = wallet.sent().length;
    await page.locator("#trade-form button", { hasText: "List for sale" }).click();
    const note = await waitFeedback(page, /Listed for 0\.0123 ETH/);
    assert.ok(note);
    const sends = lastSends(wallet, n0);
    assert.deepEqual(sends.map((s) => decodeCall(s.params[0]).functionName), ["setApprovalForAll", "validate"]);
    const approve = decodeCall(sends[0].params[0]);
    assert.equal(approve.to, POOL.toLowerCase());
    assert.deepEqual(approve.args, [SEAPORT, true]);
    assert.equal(await read("isApprovedForAll", [ACCOUNTS.alice, SEAPORT]), true);

    const { hash, p, blockTime } = await postedOrder(sends[1].result);
    const price = parseEther("0.0123");
    assert.equal(p.offerer, ACCOUNTS.alice);
    assert.equal(p.zone, zeroAddress);
    assert.equal(p.orderType, 0, "FULL_OPEN");
    assert.equal(p.conduitKey, zeroHash, "no conduit: the approval went to Seaport itself");
    assert.equal(p.zoneHash, zeroHash);
    assert.ok(p.salt > 0n);
    assert.equal(p.totalOriginalConsiderationItems, 1n);
    assert.deepEqual(p.offer, [{ itemType: ITEM.ERC721, token: POOL, identifierOrCriteria: BigInt(S.slotA), startAmount: 1n, endAmount: 1n }]);
    assert.deepEqual(p.consideration, [{ itemType: ITEM.NATIVE, token: zeroAddress, identifierOrCriteria: 0n, startAmount: price, endAmount: price, recipient: ACCOUNTS.alice }]);
    assertSaneTimes(p, blockTime);
    const [validated, cancelled, filled] = await seaport("getOrderStatus", [hash]);
    assert.deepEqual([validated, cancelled, filled], [true, false, 0n]);
    S.listingA = { hash, p };
    // The page shows it as listed after its next poll.
    await page.waitForFunction(() => /Listed for/.test(document.getElementById("stake")?.textContent ?? ""), null, { timeout: 15_000 });
    assert.match((await readout(page)).stake, /Listed for 0\.0123 ETH/);
    assert.ok((await readout(page)).buttons.includes("Cancel listing"));
  });

  it("buys the listing: the buyer gets the ticket, the seller exactly the price", async () => {
    const { page, wallet } = S.bob;
    await page.waitForTimeout(4_500); // Bob's page picks up the listing on its next poll
    let r = await goToSlot(page, S.slotA);
    await page.waitForFunction(() => /For sale/.test(document.getElementById("stake")?.textContent ?? ""), null, { timeout: 15_000 });
    r = await readout(page);
    assert.match(r.stake, /sells it for 0\.0123 ETH/);
    assert.deepEqual(r.buttons, ["Make offer", "Buy"]);
    const n0 = wallet.sent().length;
    const [a0, b0] = await Promise.all([balance(ACCOUNTS.alice), balance(ACCOUNTS.bob)]);
    await actionButton(page, "Buy").click();
    await waitFeedback(page, /Bought for 0\.0123 ETH/);
    const sends = lastSends(wallet, n0);
    assert.equal(sends.length, 1);
    const call = decodeCall(sends[0].params[0]);
    assert.equal(call.to, SEAPORT.toLowerCase());
    assert.equal(call.functionName, "fulfillOrder");
    assert.deepEqual(call.args[0].parameters, S.listingA.p, "it fills the very order Alice posted");
    assert.equal(call.args[1], zeroHash);
    eqWei(call.value, parseEther("0.0123"), "ETH sent = the listed price");
    const { gas } = await txCost(sends[0].result);
    assert.equal(await ownerOf(S.slotA), ACCOUNTS.bob);
    const [a1, b1] = await Promise.all([balance(ACCOUNTS.alice), balance(ACCOUNTS.bob)]);
    eqWei(a1 - a0, parseEther("0.0123"), "Alice received exactly the price");
    eqWei(b0 - b1, parseEther("0.0123") + gas, "Bob paid the price plus gas");
    assert.equal((await seaport("getOrderStatus", [S.listingA.hash]))[2], 1n, "the order is filled");
  });

  it("makes a WETH offer: wraps only what's missing, approves Seaport, posts an offer of exactly that amount to the bidder", async () => {
    const { page, wallet } = S.carol;
    const slot = S.bobSlots[0];
    await goToSlot(page, slot);
    let r = await readout(page);
    assert.match(r.stake, /Taken/);
    await actionButton(page, "Make offer").click();
    await page.locator("#trade-amount").fill("0.02");
    const amount = parseEther("0.02");
    const [w0, al0] = await Promise.all([weth("balanceOf", [ACCOUNTS.carol]), weth("allowance", [ACCOUNTS.carol, SEAPORT])]);
    const n0 = wallet.sent().length;
    await page.locator("#trade-form button", { hasText: "Post offer" }).click();
    await waitFeedback(page, new RegExp(`Offer of ${ethRe("0.02").replace("ETH", "WETH")} posted`));
    const sends = lastSends(wallet, n0);
    const names = sends.map((s) => decodeCall(s.params[0]).functionName);
    const expected = [...(w0 < amount ? ["deposit"] : []), ...(al0 < amount ? ["approve"] : []), "validate"];
    assert.deepEqual(names, expected);
    if (w0 < amount) eqWei(decodeCall(sends[0].params[0]).value, amount - w0, "wraps exactly the shortfall");
    const approve = sends.map((s) => decodeCall(s.params[0])).find((c) => c.functionName === "approve");
    if (approve) {
      assert.equal(approve.to, WETH.toLowerCase());
      assert.deepEqual(approve.args, [SEAPORT, amount]);
    }
    const { hash, p, blockTime } = await postedOrder(sends.at(-1).result);
    assert.equal(p.offerer, ACCOUNTS.carol);
    assert.deepEqual(p.offer, [{ itemType: ITEM.ERC20, token: WETH, identifierOrCriteria: 0n, startAmount: amount, endAmount: amount }]);
    assert.deepEqual(p.consideration, [{ itemType: ITEM.ERC721, token: POOL, identifierOrCriteria: BigInt(slot), startAmount: 1n, endAmount: 1n, recipient: ACCOUNTS.carol }]);
    assert.equal(p.orderType, 0);
    assert.equal(p.zone, zeroAddress);
    assert.equal(p.conduitKey, zeroHash);
    assertSaneTimes(p, blockTime);
    assert.ok((await weth("balanceOf", [ACCOUNTS.carol])) >= amount);
    assert.ok((await weth("allowance", [ACCOUNTS.carol, SEAPORT])) >= amount);
    S.offerC = { hash, p, slot, amount };
  });

  it("accepts the offer: the ticket goes to the bidder, the seller gets exactly the WETH", async () => {
    const { page, wallet } = S.bob;
    await page.waitForTimeout(4_500);
    await goToSlot(page, S.offerC.slot);
    await page.waitForFunction(() => [...document.querySelectorAll("#ballot-action button")].some((b) => /^Accept/.test(b.textContent)), null, { timeout: 15_000 });
    const r = await readout(page);
    assert.match(r.stake, new RegExp(`Best offer: ${ethRe("0.02").replace("ETH", "WETH")} from`));
    const label = r.buttons.find((b) => b.startsWith("Accept"));
    const n0 = wallet.sent().length;
    const [wb0, wc0, e0] = await Promise.all([weth("balanceOf", [ACCOUNTS.bob]), weth("balanceOf", [ACCOUNTS.carol]), balance(ACCOUNTS.bob)]);
    await actionButton(page, label).click();
    await waitFeedback(page, new RegExp(`Sold for ${ethRe("0.02").replace("ETH", "WETH")}\\.`));
    const sends = lastSends(wallet, n0);
    const calls = sends.map((s) => decodeCall(s.params[0]));
    assert.deepEqual(calls.map((c) => c.functionName), ["setApprovalForAll", "fulfillOrder"]);
    assert.deepEqual(calls[1].args[0].parameters, S.offerC.p);
    eqWei(calls[1].value, 0n, "no ETH sent to accept");
    let gas = 0n;
    for (const s of sends) gas += (await txCost(s.result)).gas;
    assert.equal(await ownerOf(S.offerC.slot), ACCOUNTS.carol);
    const [wb1, wc1, e1] = await Promise.all([weth("balanceOf", [ACCOUNTS.bob]), weth("balanceOf", [ACCOUNTS.carol]), balance(ACCOUNTS.bob)]);
    eqWei(wb1 - wb0, S.offerC.amount, "Bob got exactly the offered WETH");
    eqWei(wc0 - wc1, S.offerC.amount, "Carol paid exactly the offered WETH");
    eqWei(e0 - e1, gas, "Bob's ETH only paid gas");
  });

  it("cancels a listing and an offer through Seaport", async () => {
    // Bob lists one of his slots, then cancels it.
    const { page, wallet } = S.bob;
    const slot = S.bobSlots[2];
    await goToSlot(page, slot);
    await actionButton(page, "Sell").click();
    await page.locator("#trade-amount").fill("0.5");
    let n0 = wallet.sent().length;
    await page.locator("#trade-form button", { hasText: "List for sale" }).click();
    await waitFeedback(page, /Listed for 0\.5 ETH/);
    const listing = await postedOrder(lastSends(wallet, n0).at(-1).result);
    await page.waitForFunction(() => [...document.querySelectorAll("#ballot-action button")].some((b) => b.textContent === "Cancel listing"), null, { timeout: 15_000 });
    n0 = wallet.sent().length;
    await actionButton(page, "Cancel listing").click();
    await waitFeedback(page, /Listing cancelled/);
    let calls = lastSends(wallet, n0).map((s) => decodeCall(s.params[0]));
    assert.deepEqual(calls.map((c) => c.functionName), ["cancel"]);
    assert.equal(calls[0].args[0][0].offerer, ACCOUNTS.bob);
    assert.equal((await seaport("getOrderStatus", [listing.hash]))[1], true, "the listing is cancelled");
    await page.waitForFunction(() => [...document.querySelectorAll("#ballot-action button")].some((b) => b.textContent === "Sell"), null, { timeout: 15_000 });

    // Carol offers on Bob's slot, then cancels her offer. Her WETH stays WETH, in her wallet.
    const c = S.carol;
    await goToSlot(c.page, slot);
    await actionButton(c.page, "Make offer").click();
    await c.page.locator("#trade-amount").fill("0.001");
    n0 = c.wallet.sent().length;
    await c.page.locator("#trade-form button", { hasText: "Post offer" }).click();
    await waitFeedback(c.page, new RegExp(`Offer of ${ethRe("0.001").replace("ETH", "WETH")} posted`));
    const offer = await postedOrder(lastSends(c.wallet, n0).at(-1).result);
    await c.page.waitForFunction(() => [...document.querySelectorAll("#ballot-action button")].some((b) => b.textContent === "Cancel offer"), null, { timeout: 15_000 });
    const w0 = await weth("balanceOf", [ACCOUNTS.carol]);
    n0 = c.wallet.sent().length;
    await actionButton(c.page, "Cancel offer").click();
    await waitFeedback(c.page, /Offer cancelled/);
    calls = lastSends(c.wallet, n0).map((s) => decodeCall(s.params[0]));
    assert.deepEqual(calls.map((x) => x.functionName), ["cancel"]);
    assert.equal((await seaport("getOrderStatus", [offer.hash]))[1], true, "the offer is cancelled");
    eqWei(await weth("balanceOf", [ACCOUNTS.carol]), w0, "cancelling moves no WETH");
  });

  it("refuses to fill a listing cancelled since the page last looked, and sends nothing", async () => {
    // Bob lists, Carol's page shows it, Bob cancels straight on-chain while Carol's page isn't polling.
    const { page, wallet } = S.bob;
    const slot = S.bobSlots[1];
    await goToSlot(page, slot);
    await actionButton(page, "Sell").click();
    await page.locator("#trade-amount").fill("0.003");
    const n0 = wallet.sent().length;
    await page.locator("#trade-form button", { hasText: "List for sale" }).click();
    await waitFeedback(page, /Listed for 0\.003 ETH/);
    const listing = await postedOrder(lastSends(wallet, n0).at(-1).result);

    const c = S.carol;
    await goToSlot(c.page, slot);
    await c.page.waitForFunction(() => [...document.querySelectorAll("#ballot-action button")].some((b) => b.textContent === "Buy"), null, { timeout: 15_000 });
    const hold = await holdRpc(c.page, (m) => m === "eth_blockNumber"); // Carol's page stops noticing new blocks
    try {
      const counter = await seaport("getCounter", [ACCOUNTS.bob]);
      const { totalOriginalConsiderationItems: _, ...components } = listing.p;
      await send(ACCOUNTS.bob, SEAPORT, encode(seaportAbi, "cancel", [[{ ...components, counter }]]));
      const m0 = c.wallet.log.length;
      const e0 = await balance(ACCOUNTS.carol);
      await actionButton(c.page, "Buy").click();
      const note = await waitFeedback(c.page, /cancelled/);
      assert.match(note, /That order was cancelled/);
      assert.equal(c.wallet.log.slice(m0).filter((e) => e.method === "eth_sendTransaction").length, 0, "no transaction was sent");
      eqWei(await balance(ACCOUNTS.carol), e0, "Carol spent nothing");
    } finally {
      await hold.release();
    }
  });

  it("on the wrong chain, asks the wallet to switch, and sends nothing if the switch is refused", async () => {
    const app = await openApp(ACCOUNTS.erin, { chainId: 1 });
    apps.push(app);
    app.wallet.refuseSwitch = true;
    await app.page.locator("#wallet .wallet-btn").click();
    await app.page.locator("#wallet-modal .wm-option", { hasText: "E2E Wallet" }).click();
    await app.page.waitForFunction(() => document.querySelector("#wallet .wallet-btn")?.textContent === "wrong network");
    await settle(app.page);
    await actionButton(app.page, "Buy this slot").click();
    await waitFeedback(app.page, /rejected/i);
    assert.equal(app.wallet.sent().length, 0, "nothing sent while on chain 1");
    // Allowed to switch, the same button switches and then buys.
    app.wallet.refuseSwitch = false;
    const r = await settle(app.page);
    await actionButton(app.page, "Buy this slot").click();
    await waitFeedback(app.page, /is yours/);
    assert.equal(app.wallet.chainId, 31337);
    const sends = app.wallet.sent().filter((e) => e.result);
    assert.equal(sends.length, 1);
    assert.equal(decodeCall(sends[0].params[0]).args[0], BigInt(r.slot));
    assert.equal(await ownerOf(r.slot), ACCOUNTS.erin);
  });

  it("never asked any wallet for a signature", () => {
    for (const a of apps) {
      const signs = a.wallet.log.filter((e) => /sign/i.test(e.method));
      assert.deepEqual(signs, []);
    }
  });
});

export { boughtBy, mine };
