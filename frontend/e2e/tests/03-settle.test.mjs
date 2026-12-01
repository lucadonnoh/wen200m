// Settling through the page: the fork's gas limit is raised to 200M, a sniper buys right after the
// 200M block, the page stops selling, proves the crossing with a header it builds itself, finalizes
// a day later, and the winner claims from their ticket card. The chain must agree with the page at
// every step, and the winner must receive exactly pot / winners.
//
// Runs last: it ends the game on this fork.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { keccak256 } from "viem";
import {
  ACCOUNTS,
  LATER_BASE,
  POOL,
  allBought,
  balance,
  buyDirect,
  chainTime,
  client,
  decodeCall,
  decodeLogs,
  mine,
  ownerOf,
  poolAbi,
  read,
  rpc,
  slotAtOrAfter,
  txCost,
} from "../lib/chain.mjs";
import { closeBrowser, connect, openApp, readout, settle, shot, syncClock, waitFeedback } from "../lib/app.mjs";
import { eqWei, formatEther, until, utcClock } from "../lib/expect.mjs";

const THRESHOLD = 200_000_000n;
const S = {};
const apps = [];
async function open(who) {
  const app = await openApp(ACCOUNTS[who]);
  apps.push(app);
  await connect(app.page);
  await settle(app.page);
  return app;
}
const resolveText = (page) => page.evaluate(() => (document.getElementById("resolve").hidden ? "" : document.getElementById("resolve").textContent));

describe("settling through the page", () => {
  before(async () => {
    S.prover = await open("grace");
  });
  after(async () => {
    for (const a of apps) {
      assert.deepEqual(a.errors, [], "no uncaught errors in the page");
      await a.close();
    }
    await closeBrowser();
  });

  it("stops selling as soon as a 200M block is on chain, before anyone proves it", async () => {
    const { page } = S.prover;
    assert.ok((await readout(page)).buttons.some((b) => /^Buy/.test(b)), "selling before the 200M block");
    await rpc("evm_setBlockGasLimit", [`0x${THRESHOLD.toString(16)}`]);
    await mine();
    const blk = await client.getBlock();
    assert.equal(blk.gasLimit, THRESHOLD);
    S.crossBlock = blk.number;
    S.crossTs = Number(blk.timestamp);
    // A sniper buys straight from the contract right after it (the contract still sells; the ticket is late).
    S.sniperSlot = slotAtOrAfter(S.crossTs + 7 * 86_400 + 3_600);
    await buyDirect(ACCOUNTS.frank, S.sniperSlot);
    await page.waitForFunction(() => /Prove it/.test(document.getElementById("resolve")?.textContent ?? ""), null, { timeout: 30_000 });
    const text = await resolveText(page);
    assert.match(text, new RegExp(`Block ${S.crossBlock} hit 200M`), `the page names the first 200M block: ${text}`);
    const r = await readout(page);
    assert.ok(!r.buttons.some((b) => /^Buy|Add/.test(b)), `no Buy button once 200M is on chain (got ${r.buttons})`);
    assert.match(await page.locator("#news").textContent(), /Waiting for someone to prove it/);
  });

  it("proves the crossing with a header the page rebuilt, and lists the sniper's ticket as late", async () => {
    const { page, wallet } = S.prover;
    const n0 = wallet.sent().length;
    await page.locator("#resolve button", { hasText: "Prove it" }).click();
    // (No "200M block proven" note to wait for: the page drops the section that holds it as soon as
    // the proof lands, see README BUG-6. Wait for the chain instead.)
    await until(async () => (await read("crossingTime")) !== 0n, { what: "the proof to land" });
    const sends = wallet.sent().slice(n0).filter((e) => e.result);
    assert.equal(sends.length, 1);
    const call = decodeCall(sends[0].params[0]);
    assert.equal(call.functionName, "proveCrossing");
    const header = call.args[0];
    const blk = await client.getBlock({ blockNumber: S.crossBlock });
    assert.equal(keccak256(header), blk.hash, "the header the page built hashes to the 200M block's hash");
    assert.equal(await read("crossingBlock"), S.crossBlock);
    assert.equal(Number(await read("crossingTime")), S.crossTs);
    assert.equal(await read("isLate", [BigInt(S.sniperSlot)]), true);
    await page.waitForFunction(() => /bought after the 200M block/.test(document.getElementById("resolve")?.textContent ?? ""), null, { timeout: 15_000 });
    assert.match(await resolveText(page), /1 ticket was bought after the 200M block/);
    assert.doesNotMatch(await resolveText(page), /Prove it/, "nothing earlier left to prove");
    assert.match(await page.locator("#news").textContent(), /Hit 200M at .*Final in/);
  });

  it("finalizes 24 hours later through the page; the winner is the closest guess bought in time", async () => {
    const { page, wallet } = S.prover;
    const finalizeAt = Number(await read("finalizeAt"));
    await rpc("evm_increaseTime", [finalizeAt - (await chainTime()) + 30]);
    await mine();
    await syncClock(page); // the page's clock follows anvil's
    await page.waitForFunction(() => [...document.querySelectorAll("#resolve button")].some((b) => b.textContent === "Finalize"), null, { timeout: 30_000 }).catch(async (e) => {
      await shot(page, "no-finalize");
      throw e;
    });
    S.pot = await balance(POOL);
    const n0 = wallet.sent().length;
    await page.locator("#resolve button", { hasText: "Finalize" }).click();
    await page.waitForFunction(() => /winner/.test(document.getElementById("resolve")?.textContent ?? ""), null, { timeout: 30_000 });
    assert.equal(decodeCall(wallet.sent().slice(n0).find((e) => e.result).params[0]).functionName, "finalize");
    assert.equal(await read("finalized"), true);
    assert.equal(Number(await read("target")), S.crossTs);

    // The winners, worked out here from the Bought events: closest guess to the moment, bought before it.
    const all = await allBought();
    const inTime = all.filter((t) => t.block < S.crossBlock);
    const dist = (t) => Math.abs(t.guess - S.crossTs);
    const best = Math.min(...inTime.map(dist));
    const winners = inTime.filter((t) => dist(t) === best).map((t) => t.id);
    assert.ok(winners.length >= 1);
    assert.equal(await read("winnerCount"), BigInt(winners.length));
    for (const id of winners) assert.equal(await read("isWinner", [id]), true, `ticket ${id} wins`);
    assert.equal(await read("isWinner", [BigInt(S.sniperSlot)]), false, "the late sniper can't win, though closer");
    assert.ok(Math.abs(S.sniperSlot * 12 + 1_606_824_023 - S.crossTs) < best, "the sniper was indeed closer");
    S.winners = winners;
    S.share = S.pot / BigInt(winners.length);

    // What the page says each winner gets.
    const text = await resolveText(page);
    const m = /(\d+) winners?, .*?: ([\d.,]+) ETH/.exec(text);
    assert.ok(m, `settle section: ${text}`);
    assert.equal(Number(m[1]), winners.length);
    const shown = Number(m[2].replace(/,/g, ""));
    const actual = Number(formatEther(S.share));
    assert.ok(Math.abs(shown - actual) <= actual * 0.001 + 1e-6, `page shows ${shown} ETH each, the share is ${actual}`);
  });

  it("the winner claims from their ticket card and receives exactly pot / winners", async () => {
    const id = S.winners[0];
    const owner = await ownerOf(id);
    const who = Object.entries(ACCOUNTS).find(([, a]) => a === owner)?.[0];
    assert.ok(who, `winner ${id} is held by one of the test accounts (${owner})`);
    const { page, wallet } = await open(who);
    await syncClock(page);
    const card = page.locator("#mine .tk-wrap", { has: page.locator(".tk-badge", { hasText: "winner" }) });
    await card.locator("button", { hasText: "Claim" }).waitFor({ timeout: 30_000 });
    const [o0, p0] = await Promise.all([balance(owner), balance(POOL)]);
    const n0 = wallet.sent().length;
    await card.locator("button", { hasText: "Claim" }).click();
    await waitFeedback(page, /Claimed/, 30_000, "mine");
    const sends = wallet.sent().slice(n0).filter((e) => e.result);
    assert.equal(sends.length, 1);
    const call = decodeCall(sends[0].params[0]);
    assert.equal(call.functionName, "claim");
    assert.equal(call.args[0], id);
    const { receipt, gas } = await txCost(sends[0].result);
    const ev = decodeLogs(receipt, poolAbi, POOL).find((e) => e.eventName === "Claimed");
    eqWei(ev.args.amount, S.share, "claimed pot / winners");
    assert.equal(ev.args.to, owner);
    const [o1, p1] = await Promise.all([balance(owner), balance(POOL)]);
    eqWei(o1 - o0, S.share - gas, "the owner received the share (minus gas)");
    eqWei(p0 - p1, S.share, "the pool paid out exactly the share");
    assert.equal(await read("claimed", [id]), true);
    await page.waitForFunction(() => /claimed/.test(document.getElementById("mine")?.textContent ?? ""), null, { timeout: 15_000 });
    void until;
    void utcClock;
    void LATER_BASE;
  });
});
