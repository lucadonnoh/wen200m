// Driving the page like a user: open it with a mock wallet, connect, move the dial by typing a day,
// a time or a slot, read what it shows, press its buttons.
import { chromium } from "playwright-core";
import { MockWallet } from "./wallet.mjs";
import { chainTime } from "./chain.mjs";

export const BASE = process.env.E2E_BASE ?? "http://127.0.0.1:5181/";
const CHROME =
  process.env.E2E_CHROME ??
  `${process.env.HOME}/Library/Caches/ms-playwright/chromium-1243/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`;

let browser = null;
export async function getBrowser() {
  browser ??= await chromium.launch({ executablePath: CHROME, headless: !process.env.E2E_HEADED });
  return browser;
}
export async function closeBrowser() {
  await browser?.close();
  browser = null;
}

// The page reads the time from Date.now() (sales window, "too soon", the finalize button). The tests
// move anvil's clock forward, so the page's clock follows it: window.__e2eOffset ms are added.
const CLOCK_SHIM = () => {
  const RealDate = Date;
  const realNow = RealDate.now.bind(RealDate);
  window.__e2eOffset = 0;
  const now = () => realNow() + window.__e2eOffset;
  class ShiftedDate extends RealDate {
    constructor(...a) {
      if (a.length === 0) super(now());
      else super(...a);
    }
    static now() {
      return now();
    }
  }
  // eslint-disable-next-line no-global-assign
  Date = ShiftedDate;
};

/**
 * Opens the app as `account`. Options: timezoneId (the page must work in UTC whatever the browser's
 * zone), chainId the wallet starts on, viewport, hash (e.g. "#slot=123").
 */
export async function openApp(account, { timezoneId = "UTC", chainId = 31337, viewport = { width: 1280, height: 900 }, hash = "" } = {}) {
  const b = await getBrowser();
  const context = await b.newContext({ viewport, timezoneId, locale: "en-US" });
  await context.addInitScript(CLOCK_SHIM);
  const wallet = new MockWallet(account, { chainId });
  await wallet.attach(context);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(BASE + hash);
  await syncClock(page);
  await page.waitForSelector("#tuner:not([hidden])", { timeout: 60_000 });
  await settle(page);
  return { context, page, wallet, errors, close: () => context.close() };
}

/** Makes the page's clock match the chain's (anvil's time can be ahead after evm_increaseTime). */
export async function syncClock(page) {
  const ct = await chainTime();
  await page.evaluate((chainMs) => {
    window.__e2eOffset = 0;
    window.__e2eOffset = chainMs - Date.now();
  }, ct * 1000 + 1500);
}

export async function connect(page) {
  await page.locator("#wallet .wallet-btn").click();
  await page.locator("#wallet-modal .wm-option", { hasText: "E2E Wallet" }).click();
  await page.waitForFunction(() => !document.getElementById("wallet-modal").open && document.querySelector("#wallet .wallet-btn")?.textContent !== "connect");
}

/** What the readout under the dial says. */
export async function readout(page) {
  return page.evaluate(() => {
    const t = (id) => document.getElementById(id)?.textContent?.trim() ?? "";
    const v = (id) => document.getElementById(id)?.value ?? "";
    const visible = (id) => !document.getElementById(id)?.hidden;
    return {
      date: t("ro-date-text"),
      time: visible("ro-time-wrap") ? t("ro-time-text") : "",
      slot: visible("ro-slot-wrap") ? v("ballot-slot") : "",
      dateInput: v("ro-date"),
      timeInput: v("ballot-time"),
      stake: t("stake"),
      buttons: [...document.querySelectorAll("#ballot-action button")].map((b) => b.textContent.trim()),
      feedback: t("ballot-feedback"),
    };
  });
}

/** Waits until the dial has come to rest: the readout unchanged for `quiet` ms. */
export async function settle(page, quiet = 900, timeout = 20_000) {
  const t0 = Date.now();
  let last = "";
  let since = Date.now();
  for (;;) {
    const r = await readout(page);
    const key = `${r.date}|${r.time}|${r.slot}`;
    if (key !== last) {
      last = key;
      since = Date.now();
    } else if (Date.now() - since >= quiet) return r;
    if (Date.now() - t0 > timeout) throw new Error(`dial never settled (last: ${last})`);
    await page.waitForTimeout(100);
  }
}

export async function typeSlot(page, slot) {
  if (!Number.isInteger(Number(slot))) throw new Error(`typeSlot: not a slot: ${slot}`);
  // On the "not before" ticket the slot field is hidden: step back onto the slots first (Home key).
  if (await page.evaluate(() => document.getElementById("ro-slot-wrap").hidden)) {
    await page.locator("#dial").press("Home");
    await settle(page);
  }
  const input = page.locator("#ballot-slot");
  try {
    await input.fill(String(slot), { timeout: 10_000 });
  } catch (e) {
    await shot(page, `typeSlot-${slot}`);
    throw new Error(`typeSlot(${slot}): ${e.message.split("\n")[0]}; readout ${JSON.stringify(await readout(page))}`);
  }
  await input.press("Enter"); // blurs, which fires "change": the dial glides there
}

/** A screenshot into the run's work dir (kept when a run fails). */
export async function shot(page, name) {
  const dir = process.env.E2E_WORK ?? ".";
  await page.screenshot({ path: `${dir}/${name.replace(/[^\w.-]+/g, "_")}.png`, fullPage: true }).catch(() => {});
}

/** Picks a day and a time of day in the readout's date and time inputs (both UTC per the labels). */
export async function typeDateTime(page, isoDate, hms) {
  await page.locator("#ro-date").fill(isoDate);
  await settle(page);
  await page.locator("#ballot-time").fill(hms);
  return settle(page);
}

export async function goToSlot(page, slot) {
  await typeSlot(page, slot);
  return settle(page);
}

export function actionButton(page, label) {
  return page.locator("#ballot-action button", { hasText: label });
}

export async function waitFeedback(page, re, timeout = 30_000, id = "ballot-feedback") {
  try {
    await page.waitForFunction(
      ([src, flags, el]) => new RegExp(src, flags).test(document.getElementById(el)?.textContent ?? ""),
      [re.source, re.flags, id],
      { timeout },
    );
  } catch (e) {
    const got = await page.locator(`#${id}`).textContent().catch(() => "?");
    await shot(page, `feedback-${re.source.slice(0, 30)}`);
    throw new Error(`waited ${timeout} ms for #${id} to match ${re}; it says: "${got?.trim()}"`);
  }
  return (await page.locator(`#${id}`).textContent()).trim();
}

/** Holds back the page's own RPC requests that match `pred` (on the JSON-RPC method) until released.
 *  (viem's HTTP transport gives up on a request after 10 s, so keep holds shorter than that.) */
export async function holdRpc(page, pred) {
  let release;
  const gate = new Promise((r) => (release = r));
  let held = 0;
  let open = true;
  await page.route("**/rpc", async (route) => {
    let body = null;
    try {
      body = JSON.parse(route.request().postData() ?? "null");
    } catch {}
    const methods = (Array.isArray(body) ? body : [body]).map((x) => x?.method);
    if (open && methods.some(pred)) {
      held++;
      await gate;
    }
    // The page may have given up on (aborted) a held request meanwhile.
    await route.continue().catch(() => {});
  });
  return {
    get held() {
      return held;
    },
    release: async () => {
      open = false; // the handler stays installed and lets everything through
      release();
    },
  };
}
