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
const SLOW = 0.3; // slow motion for the dial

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

// ------------------------------------------------------------------ helpers
// No fades and no slides: things are there or they aren't, and they arrive on the chain's beat. The
// only moving parts are the ones the site itself moves: the dial, rolling digits, a stamped ticket.
const clamp = (x: number) => Math.max(0, Math.min(1, x));
const seg = (t: number, a: number, b: number) => clamp((t - a) / (b - a));
const inOut = (x: number) => (x < 0.5 ? 4 * x * x * x : 1 - (-2 * x + 2) ** 3 / 2);
const on = (el: HTMLElement, v: boolean) => (el.style.visibility = v ? "visible" : "hidden");
const BEAT = 100; // ms: one block on the strip

/** Words typeset one per beat (no fade), from `at`. */
function typeset(el: HTMLElement, html: string[], t: number, at: number, every = 2 * BEAT) {
  const n = Math.max(0, Math.min(html.length, Math.floor((t - at) / every) + 1));
  const out = html.slice(0, n).join(" ");
  if (el.dataset.n !== String(n)) {
    el.innerHTML = out;
    el.dataset.n = String(n);
  }
}

/** A mechanical odometer: each digit wheel turns continuously; a wheel moves on only while the one
 *  below it rolls from 9 to 0 (the carry). */
function odometer(el: HTMLElement, v: number, decimals: number) {
  const text = v.toFixed(decimals);
  if (!el.dataset.built) {
    el.innerHTML = [...text]
      .map((c) => (c === "." ? `<span class="dot">.</span>` : `<span class="odo-wheel"><span>${"01234567890".split("").join("<br>")}</span></span>`))
      .join("");
    el.dataset.built = "1";
  }
  const wheels = [...el.querySelectorAll<HTMLElement>(".odo-wheel > span")];
  const scaled = v * 10 ** decimals; // the lowest wheel turns once per unit of this
  wheels.forEach((w, i) => {
    const p = wheels.length - 1 - i; // 0 = lowest wheel
    let pos: number;
    if (p === 0) pos = scaled % 10;
    else {
      const below = (scaled / 10 ** (p - 1)) % 10;
      pos = (Math.floor(scaled / 10 ** p) % 10) + Math.max(0, below - 9);
    }
    w.style.transform = `translateY(${-pos}em)`;
  });
}

// ------------------------------------------------------------------ the timeline (ms)
const T = {
  l1: 0,
  l2: 900,
  dialIn: 2300,
  glide: 2500,
  slowFrom: 2400,
  slowTo: 4700,
  stamp: 4900,
  fall: 5500,
  rest: 6700, // "the closest guess takes it all"
  end: 7700,
};
const L1 = ["Ethereum's", "gas", "limit", "is", "60M."];
const L2 = ["When", "will", "it", "hit", '<span class="goal">200M</span>?'];

// The pick drops into the pot.
const POT_START = 0.0185;
const G = 3000; // px/s², for things that fall
const POT_Y = 880;
const fallTime = (h: number) => Math.sqrt((2 * h) / G) * 1000;
const OUR_LAND = T.fall + fallTime(POT_Y - 470);
const potAt = (t: number) => POT_START + 0.0005 * inOut(seg(t, OUR_LAND, OUR_LAND + 420));

// The vote strip: one block per beat for the whole ten seconds, mostly up votes.
const votes = $("votes");
for (let i = 0; i < 100; i++) {
  const up = rnd() < 0.68;
  const b = document.createElement("i");
  b.className = up ? "up" : "down";
  b.style.setProperty("--s", String(0.35 + rnd() * 0.65));
  votes.append(b);
}

function render(t: number) {
  // The chain ticks under everything.
  const blocks = Math.floor(t / BEAT);
  [...votes.children].forEach((b, i) => ((b as HTMLElement).style.visibility = i <= blocks ? "visible" : "hidden"));

  // The question, typeset word by word.
  typeset($("l1"), L1, t, T.l1);
  typeset($("l2"), L2, t, T.l2);

  // Captions swap on a cut.
  on($("c1"), t >= T.dialIn && t < T.stamp);
  on($("c2"), t >= T.stamp && t < T.rest);
  on($("c3"), t >= T.rest && t < T.end);

  // The dial, the pick and the board: all at once, on a cut.
  for (const id of ["tunerbox", "pick", "potbox"]) on($(id), t >= T.dialIn);

  // Our ticket: stamped onto the dial's window, a beat to read it, then it falls into the pot.
  const tk = $("ticket");
  const x0 = 540, y0 = 470, x1 = 300;
  if (t < T.stamp || t >= OUR_LAND) on(tk, false);
  else {
    on(tk, true);
    let x = x0, y = y0, rot = -3, s = 1;
    const f = Math.floor((t - T.stamp) / (1000 / 30)); // stamp: frame by frame, like a rubber stamp
    if (f < 4) [s, rot] = [[1.24, -9], [1.08, -5], [0.97, -3], [1, -3]][f];
    if (t >= T.fall) {
      const tau = (t - T.fall) / 1000;
      const k = (t - T.fall) / (OUR_LAND - T.fall);
      y = y0 + 0.5 * G * tau * tau;
      x = x0 + (x1 - x0) * k;
      rot = -3 + 14 * k;
      s = 1 - 0.55 * k;
    }
    tk.style.transform = `translate(${x}px, ${y}px) translate(-50%, -50%) rotate(${rot}deg) scale(${s})`;
  }
  $("tkdate").textContent = f.day(TARGET).replace(/, \d{4}$/, "");
  $("tktime").textContent = `2027, ${f.clock(TARGET)} UTC`;
  $("tkslot").textContent = `slot ${Math.round((TARGET - GENESIS) / SLOT).toLocaleString("en-US")}`;

  // The numbers roll.
  odometer($("pot"), potAt(t), 4);

  // The end: a cut to paper, then one line per beat.
  on($("end"), t >= T.end);
  on($("e1"), t >= T.end + 2 * BEAT);
  on($("e2"), t >= T.end + 6 * BEAT);
  on($("e3"), t >= T.end + 10 * BEAT);
  on($("e4"), t >= T.end + 16 * BEAT);
  on($("e5"), t >= T.end + 16 * BEAT);
}

// ------------------------------------------------------------------ driving it
let started = false;
let glided = false;
let last = 0;
(window as unknown as { __frame: (i: number) => void }).__frame = (i: number) => {
  const t = (i * 1000) / 30;
  const w = window as unknown as { __t: number; __advance: (ms: number) => void };
  if (!started && t >= T.dialIn - 100) {
    tuner.set(model.earliest);
    started = true;
  }
  if (!glided && t >= T.glide) {
    tuner.set(TARGET, true);
    glided = true;
  }
  // The dial's clock: real speed, except slow motion while it sweeps.
  const dt = t - last;
  last = t;
  w.__advance(t > T.slowFrom && t <= T.slowTo ? dt * SLOW : dt);
  render(t);
};
(window as unknown as { __ready: Promise<void> }).__ready = document.fonts.ready.then(() => undefined);
void picked;
