// The launch promo, 1080x1080, 10 s at 30 fps. The dial is the site's own (src/tuner.ts); everything
// else is drawn from the virtual time `t` (ms), so `window.__frame(i)` renders frame i exactly.
// Record with scripts/record-promo.mjs.
import "../src/style.css";
import "./promo.css";
import * as f from "../src/format";
import { type Mark, type Model, createTuner } from "../src/tuner";

const $ = (id: string) => document.getElementById(id)!;
const GENESIS = 1_606_824_023;
const SLOT = 12;
const DAY = 86_400;
const NOW = Date.UTC(2026, 11, 1, 14, 0, 0) / 1000;
const DEADLINE = 1_819_670_400;
const TARGET = Date.UTC(2027, 2, 4, 7, 42, 47) / 1000; // Mar 4, 2027 07:42:47 UTC, on the slot grid
const FAR = Date.UTC(2027, 5, 18, 12, 0, 11) / 1000; // the first sweep's stop
const SLOW = 0.42; // slow motion for the dial

// Other people's guesses: made-up addresses, bunched around spring 2027 like a real crowd.
let seed = 7;
const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
const hex = (n: number) => Array.from({ length: n }, () => "0123456789abcdef"[Math.floor(rnd() * 16)]).join("");
const marks: Mark[] = [];
for (let i = 0; i < 34; i++) {
  const u = (rnd() + rnd() + rnd()) / 3; // bell-ish
  let at = NOW + 20 * DAY + u * (DEADLINE - NOW - 40 * DAY);
  at = GENESIS + Math.round((at - GENESIS) / SLOT) * SLOT;
  if (Math.abs(at - TARGET) < 4 * DAY) continue; // leave room around the pick
  marks.push({ at, who: `0x${hex(4)}…${hex(4)}`, mine: false, n: 1 });
}
marks.push({ at: TARGET - 9 * DAY - 3 * 3600, who: `0x${hex(4)}…${hex(4)}`, mine: false, n: 1 });
marks.push({ at: TARGET + 6 * DAY + 5 * 3600, who: `0x${hex(4)}…${hex(4)}`, mine: false, n: 1 });
marks.sort((a, b) => a.at - b.at);
marks.push({ at: DEADLINE, who: "9 not before", mine: false, n: 9 });

const model: Model = {
  marks,
  from: NOW,
  earliest: NOW + 7 * DAY + 600,
  deadline: DEADLINE,
  chain: null,
  genesis: GENESIS,
  slotSeconds: SLOT,
  open: true,
  cart: [],
};

let picked = model.earliest;
const tuner = createTuner({ season: $("season"), link: $("zoomlink") as unknown as SVGSVGElement, dial: $("dial") }, () => model, (t) => {
  picked = t;
  $("date").textContent = f.day(t);
  $("time").textContent = `${f.clock(t)} UTC`;
  $("slot").textContent = `slot ${Math.round((t - GENESIS) / SLOT).toLocaleString("en-US")}`;
});

// ------------------------------------------------------------------ easing and helpers
const clamp = (x: number) => Math.max(0, Math.min(1, x));
const seg = (t: number, a: number, b: number) => clamp((t - a) / (b - a));
const outCubic = (x: number) => 1 - (1 - x) ** 3;
const inOut = (x: number) => (x < 0.5 ? 4 * x * x * x : 1 - (-2 * x + 2) ** 3 / 2);
const outBack = (x: number) => 1 + 2.2 * (x - 1) ** 3 + 1.2 * (x - 1) ** 2;
function show(el: HTMLElement, p: number, dy = 24) {
  el.style.opacity = String(p);
  el.style.transform = `translateY(${(1 - p) * dy}px)`;
}
/** Visible from a to b, fading in and out over `fade` ms. */
function window_(t: number, a: number, b: number, fade = 220) {
  return Math.min(outCubic(seg(t, a, a + fade)), 1 - seg(t, b - fade, b));
}

// ------------------------------------------------------------------ the timeline (ms)
const T = {
  start: 0,
  dialIn: 900,
  glide: 1500, // first sweep, out toward June
  glideBack: 2900, // second sweep, back to the pick
  slowFrom: 1400, // the dial's own clock runs at SLOW speed from here...
  slowTo: 4100, // ...to here
  ticketIn: 4250,
  ticketFly: 4850,
  ticketLand: 5350,
  others: 5400,
  priceIn: 6250,
  endIn: 7950,
  total: 10000,
};

// Pot: our ticket at 0.0005, then a stream of other buys (some at later, higher prices).
const POT_START = 0.0185;
const minis: { at: number; x: number; eth: number }[] = [];
for (let i = 0; i < 18; i++) minis.push({ at: T.others + i * 45 + rnd() * 30, x: 90 + rnd() * 860, eth: 0.0005 * 2 ** Math.floor(rnd() * 3) });
const minisEl = $("minis");
for (const m of minis) {
  const d = document.createElement("div");
  d.className = "mini";
  minisEl.append(d);
}

function potAt(t: number): number {
  let p = POT_START;
  if (t >= T.ticketLand) p += 0.0005;
  for (const m of minis) if (t >= m.at + 380) p += m.eth;
  return p;
}

function render(t: number) {
  // Brand and headline.
  show($("brand"), outCubic(seg(t, 0, 450)), 12);
  show($("l1"), outCubic(seg(t, 80, 600)), 30);
  show($("l2"), outCubic(seg(t, 320, 840)), 30);

  // Captions, one at a time.
  show($("c1"), window_(t, 900, T.ticketIn), 10);
  show($("c2"), window_(t, T.ticketIn, T.priceIn), 10);
  show($("c3"), window_(t, T.priceIn, T.endIn + 200), 10);

  // The dial and the readout under it.
  show($("tunerbox"), outCubic(seg(t, T.dialIn, T.dialIn + 400)), 20);
  show($("pick"), outCubic(seg(t, T.dialIn + 200, T.dialIn + 600)), 16);
  show($("potbox"), outCubic(seg(t, T.dialIn + 300, T.dialIn + 700)), 16);
  show($("pricebox"), outCubic(seg(t, T.dialIn + 400, T.dialIn + 800)), 16);

  // Our ticket: printed from the readout, then into the pot.
  const tk = $("ticket");
  const appear = outBack(seg(t, T.ticketIn, T.ticketIn + 420));
  const fly = inOut(seg(t, T.ticketFly, T.ticketLand));
  if (t < T.ticketIn || t > T.ticketLand + 40) tk.style.opacity = "0";
  else {
    tk.style.opacity = String(Math.min(1, appear * 1.4) * (1 - seg(t, T.ticketLand - 80, T.ticketLand)));
    const x0 = 540, y0 = 470, x1 = 230, y1 = 880; // from the dial's window to the pot
    const x = x0 + (x1 - x0) * fly;
    const y = y0 + (y1 - y0) * fly - Math.sin(fly * Math.PI) * 120;
    const s = (0.55 + 0.45 * appear) * (1 - 0.8 * fly);
    tk.style.transform = `translate(${x}px, ${y}px) translate(-50%, -50%) rotate(${-4 + 10 * fly}deg) scale(${s})`;
  }
  $("tkdate").textContent = f.day(TARGET).replace(/, \d{4}$/, "");
  $("tktime").textContent = `2027, ${f.clock(TARGET)} UTC`;
  $("tkslot").textContent = `slot ${Math.round((TARGET - GENESIS) / SLOT).toLocaleString("en-US")}`;

  // Everyone else's tickets, raining into the pot.
  [...minisEl.children].forEach((el, i) => {
    const m = minis[i];
    const p = seg(t, m.at, m.at + 380);
    const e = el as HTMLElement;
    const q = inOut(p);
    e.style.opacity = p > 0 && p < 1 ? String(Math.min(1, p * 6) * (1 - q * 0.5)) : "0";
    e.style.transform = `translate(${m.x + (200 - m.x) * q}px, ${430 + q * 440 - Math.sin(q * Math.PI) * 60}px) translate(-50%, -50%) rotate(${(i % 2 ? 1 : -1) * 24 * q}deg) scale(${1 - 0.65 * q})`;
  });

  // The pot counts up; it pulses when something lands.
  const pot = potAt(t);
  $("pot").textContent = pot.toFixed(4);
  const bump = Math.max(0, 1 - (t - (t >= T.ticketLand ? T.ticketLand : -1e9)) / 260);
  $("potbox").style.setProperty("--bump", String(t >= T.ticketLand && t < T.ticketLand + 260 ? bump : 0));

  // The price, day by day: five weeks in 1.4 s, exactly doubling each week (as the contract does).
  const days = Math.round(seg(t, T.priceIn + 200, T.priceIn + 1600) * 35);
  const price = 0.0005 * 2 ** (days / 7);
  $("price").textContent = price < 0.01 ? price.toFixed(4) : price.toFixed(3);
  const day = new Date((NOW + days * DAY) * 1000).toLocaleString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
  $("pricewhen").textContent = `ticket, ${day}`;
  $("pricebox").classList.toggle("hot", t >= T.priceIn);

  // The end card.
  const end = seg(t, T.endIn, T.endIn + 300);
  $("end").style.opacity = String(end);
  show($("e1"), outBack(seg(t, T.endIn + 150, T.endIn + 500)), 40);
  show($("e2"), outBack(seg(t, T.endIn + 420, T.endIn + 770)), 40);
  show($("e3"), outBack(seg(t, T.endIn + 690, T.endIn + 1040)), 40);
  show($("e4"), outCubic(seg(t, T.endIn + 1100, T.endIn + 1450)), 14);
  show($("e5"), outCubic(seg(t, T.endIn + 1250, T.endIn + 1600)), 14);
}

// ------------------------------------------------------------------ driving it
let started = false;
let glided = false;
let back = false;
let last = 0;
(window as unknown as { __frame: (i: number) => void }).__frame = (i: number) => {
  const t = (i * 1000) / 30;
  const w = window as unknown as { __t: number; __advance: (ms: number) => void };
  if (!started && t >= T.dialIn - 100) {
    tuner.set(model.earliest);
    started = true;
  }
  if (!glided && t >= T.glide) {
    tuner.set(FAR, true);
    glided = true;
  }
  if (!back && t >= T.glideBack) {
    tuner.set(TARGET, true);
    back = true;
  }
  // The dial's clock: real speed, except slow motion while it sweeps.
  const dt = t - last;
  last = t;
  w.__advance(t > T.slowFrom && t <= T.slowTo ? dt * SLOW : dt);
  render(t);
};
(window as unknown as { __ready: Promise<void> }).__ready = document.fonts.ready.then(() => undefined);
void picked;
