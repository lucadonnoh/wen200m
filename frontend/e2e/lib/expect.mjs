// Expected values, computed on their own (not with the app's helpers).
import assert from "node:assert/strict";
import { formatEther, parseEther } from "viem";

const DAY_FMT = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" });
/** "Dec 30, 2026": the UTC day of a unix time. */
export const utcDay = (ts) => DAY_FMT.format(new Date(ts * 1000));
/** "14:00:11": the UTC time of day. */
export const utcClock = (ts) => new Date(ts * 1000).toISOString().slice(11, 19);
/** "2026-12-30" */
export const isoDay = (ts) => new Date(ts * 1000).toISOString().slice(0, 10);

/** Asserts two bigints are equal, printing them in ETH too. */
export function eqWei(actual, expected, what) {
  assert.equal(actual, expected, `${what}: got ${actual} wei (${formatEther(actual)} ETH), expected ${expected} wei (${formatEther(expected)} ETH)`);
}

export { parseEther, formatEther };

/** Polls `fn` until it returns a truthy value. */
export async function until(fn, { timeout = 30_000, every = 250, what = "condition" } = {}) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeout) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, every));
  }
}
