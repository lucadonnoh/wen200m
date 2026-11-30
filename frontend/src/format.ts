import { formatEther } from "viem";

/** An ETH amount with sensible precision, without the unit: 0.00052, 0.0123, 1.234. */
export function ethNum(wei: bigint): string {
  const n = Number(formatEther(wei));
  if (n === 0) return "0";
  const digits = n >= 1 ? 3 : n >= 0.01 ? 4 : 6;
  return n.toLocaleString("en-US", { maximumFractionDigits: digits });
}

export function eth(wei: bigint): string {
  return `${ethNum(wei)} ETH`;
}

/** "$1,234" for an ETH amount, or "" if the price is unknown. */
export function dollars(wei: bigint, usdPerEth: number | null): string {
  return dollarsOf(Number(formatEther(wei)), usdPerEth);
}

/** "$1,234" for an amount already in ETH, or "" if the price is unknown. Cents only under $10. */
export function dollarsOf(ethAmount: number, usdPerEth: number | null): string {
  if (usdPerEth === null) return "";
  const v = ethAmount * usdPerEth;
  return v.toLocaleString("en-US", { style: "currency", currency: "USD", minimumFractionDigits: v < 10 ? 2 : 0, maximumFractionDigits: v < 10 ? 2 : 0 });
}

/** " (~$1,234.56)" context next to every ETH amount, or "" if the price is unknown. */
export function usd(wei: bigint, usdPerEth: number | null): string {
  const d = dollars(wei, usdPerEth);
  return d ? ` (~${d})` : "";
}

const DATE = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC", month: "short", day: "numeric", year: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

const DATE_S = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC", month: "short", day: "numeric", year: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});

/** "Feb 11, 2027, 14:00 UTC", with seconds when the moment isn't on a whole minute. */
export function utc(ts: bigint | number): string {
  const d = new Date(Number(ts) * 1000);
  return `${(Number(ts) % 60 ? DATE_S : DATE).format(d)} UTC`;
}

/** "14:00:11" for a time input. */
export function clock(ts: number): string {
  return new Date(ts * 1000).toISOString().slice(11, 19);
}

const DAY = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" });

/** "Aug 31, 2027" (UTC date only). */
export function day(ts: bigint | number): string {
  return DAY.format(new Date(Number(ts) * 1000));
}

export function duration(seconds: bigint | number): string {
  let s = Math.max(0, Math.round(Number(seconds)));
  const d = Math.floor(s / 86400);
  s -= d * 86400;
  const h = Math.floor(s / 3600);
  s -= h * 3600;
  const m = Math.floor(s / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

/** "just now", "4m ago", "3h ago", "2d ago". */
export function ago(seconds: number): string {
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

export function gas(limit: bigint): string {
  return `${(Number(limit) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 1 })}M`;
}

export function short(addr: string): string {
  return `${addr.slice(0, 6)}…${addr.slice(-4)}`;
}

export function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}
