// The tuner: the main way to pick a guess. A ruler of time slides under a fixed needle, like the dial of
// an old radio. Every guess is a mark on the ruler, and every mark owns the stretch of time closer to it
// than to its neighbours (closest guess wins), so the ruler is tiled with territories. Your would-be
// guess sits under the needle, and its window (the stretch of time it would win) is solid blue.
//
// - Drag or flick the ruler; it coasts and settles on a slot. Moving fast zooms out, slowing down zooms
//   back in, and at rest it frames your two nearest rivals.
// - The season strip above shows everything from now to the deadline; tap or drag it to jump.
// - Past the deadline is the shared "not before" ticket.
// - Passing over someone else's guess ticks the phone's haptics.
// - Slots in your cart are hollow blue pins; their stretches are blue too, so you see everything you'd cover.

import * as f from "./format";
import * as haptics from "./haptics";

const DAY = 86_400;
const MIN_SPAN = 30 * 60;
const MAX_SPAN = 420 * DAY;
const FRICTION = 0.94; // per frame while coasting

/** `sale`: the cheapest live listing's price, as shown on the dial (e.g. "$16"). */
export type Mark = { at: number; who: string; mine: boolean; n: number; sale?: string };
export type Model = {
  /** Every guess grouped by time, earliest first. The shared "not before" tickets sit at the deadline. */
  marks: Mark[];
  /** Now: the left end of the season. */
  from: number;
  /** The needle stops here: the first moment a new guess may name. */
  earliest: number;
  /** From here on, a guess is the shared "not before" ticket. */
  deadline: number;
  chain: { ts: number; kind: "moment" | "estimate" } | null;
  genesis: number;
  slotSeconds: number;
  open: boolean;
  /** Slot times in your cart (not bought yet), earliest first. */
  cart: number[];
};

type Els = { season: HTMLElement; link: SVGSVGElement; dial: HTMLElement };

/** Index of the first mark at or after t. */
function lowerBound(marks: Mark[], t: number): number {
  let lo = 0;
  let hi = marks.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (marks[mid].at < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

const HM = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const MD = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric" });
const MON = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short" });
const esc = f.esc;

// Ruler steps, finest first. Weeks start on Monday; months are calendar months.
const STEPS: { step: number; minor: number }[] = [
  { step: 60, minor: 12 },
  { step: 5 * 60, minor: 60 },
  { step: 15 * 60, minor: 5 * 60 },
  { step: 3600, minor: 15 * 60 },
  { step: 3 * 3600, minor: 3600 },
  { step: 6 * 3600, minor: 3600 },
  { step: 12 * 3600, minor: 3 * 3600 },
  { step: DAY, minor: 6 * 3600 },
  { step: 2 * DAY, minor: DAY },
  { step: 7 * DAY, minor: DAY },
  { step: 14 * DAY, minor: 7 * DAY },
  { step: 30 * DAY, minor: 7 * DAY }, // calendar months
];

export function createTuner(els: Els, model: () => Model | null, onTune: (t: number) => void) {
  const { season, link, dial } = els;
  const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;

  let c = 0; // the needle's time
  let span = 14 * DAY; // seconds across the dial
  let zoom = 1; // pinch / ctrl-scroll bias on top of the automatic zoom
  let v = 0; // px per ms; + means the ruler moves right (toward earlier)
  let mode: "idle" | "drag" | "coast" | "glide" | "scrub" = "idle";
  let glideTo = 0;
  let raf = 0;
  let lastFrame = 0;
  let lastC = NaN;
  let lastMove = 0;
  let ready = false;

  const slotOf = (m: Model, t: number) => Math.round((t - m.genesis) / m.slotSeconds);
  const snap = (m: Model, t: number) => m.genesis + slotOf(m, t) * m.slotSeconds;
  const lastSlotTime = (m: Model) => m.genesis + (Math.ceil((m.deadline - m.genesis) / m.slotSeconds) - 1) * m.slotSeconds;
  const firstSlotTime = (m: Model) => m.genesis + Math.ceil((m.earliest - m.genesis) / m.slotSeconds) * m.slotSeconds;
  const laterSpot = (m: Model) => m.deadline + Math.max(span * 0.14, 120);
  /** Snaps a resting needle onto a slot, or keeps it in the "not before" zone. */
  const rest = (m: Model, t: number) => (t >= m.deadline || snap(m, t) >= m.deadline ? laterSpot(m) : snap(m, t));

  function clampC(m: Model, t: number): number {
    const lo = m.open ? firstSlotTime(m) : m.from;
    const hi = m.deadline + span * 0.32;
    return Math.min(hi, Math.max(lo, t));
  }

  /** Zoom so both nearest rivals are in frame (your own slots aren't rivals). */
  function autoSpan(m: Model, t: number): number {
    const later = t >= m.deadline;
    const at = later ? m.deadline : snap(m, t);
    const i = lowerBound(m.marks, at);
    let p = i - 1;
    while (p >= 0 && m.marks[p].mine) p--;
    const prev = p >= 0 ? m.marks[p].at : null;
    let j = i;
    while (j < m.marks.length && (m.marks[j].at === at || m.marks[j].mine)) j++;
    const next = later ? null : j < m.marks.length ? m.marks[j].at : null;
    const reach = Math.max(prev !== null ? at - prev : 0, next !== null ? next - at : 0) || 14 * DAY;
    return reach * 2.4;
  }
  const clampSpan = (s: number) => Math.min(MAX_SPAN, Math.max(MIN_SPAN, s));

  function kick() {
    if (!raf) raf = requestAnimationFrame(frame);
  }

  function frame(ts: number) {
    raf = 0;
    const m = model();
    if (!m || !dial.clientWidth) return;
    const W = dial.clientWidth;
    const dt = Math.min(48, lastFrame ? ts - lastFrame : 16);
    lastFrame = ts;

    if (mode === "drag" && ts - lastMove > 60) v *= 0.8 ** (dt / 16); // holding still: zoom back in
    if (mode === "coast") {
      c -= (v * dt * span) / W;
      v *= FRICTION ** (dt / 16);
      if (Math.abs(v) < 0.03) {
        mode = "glide";
        glideTo = rest(m, c);
      }
    }
    if (mode === "glide") {
      const d = glideTo - c;
      if ((Math.abs(d) * W) / span < 0.4) {
        c = glideTo;
        mode = "idle";
      } else c += d * (1 - 0.8 ** (dt / 16));
    }
    const clamped = clampC(m, c);
    if (clamped !== c) {
      c = clamped;
      if (mode === "coast") { mode = "glide"; glideTo = rest(m, c); v = 0; }
    }

    // Moving fast zooms out (a long glide flies over the season); at rest the view frames the rivals.
    const speed = mode === "drag" || mode === "coast" ? Math.abs(v) : mode === "glide" ? Math.min(5, (Math.abs(glideTo - c) * W) / span / 220) : 0;
    const target = clampSpan(autoSpan(m, c) * zoom * (1 + Math.min(14, speed * 2.4)));
    if (reduceMotion) span = target;
    else span += (target - span) * (1 - (target > span ? 0.72 : 0.86) ** (dt / 16));
    const spanSettled = Math.abs(target - span) / span < 0.003;
    if (spanSettled) span = target;

    if (!Number.isNaN(lastC) && lastC !== c) crossings(m, lastC, c);
    const moved = lastC !== c;
    lastC = c;
    draw();
    if (moved) onTune(c);
    if (mode !== "idle" || !spanSettled) kick();
    else lastFrame = 0;
  }

  /** A haptic click for every rival guess (or edge) the needle passes over. */
  function crossings(m: Model, a: number, b: number) {
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    const n = lowerBound(m.marks, hi) - lowerBound(m.marks, lo);
    if (n > 0 || (lo < m.deadline && hi >= m.deadline)) haptics.click();
  }

  // ---------------------------------------------------------------- drawing

  type Pt = { at: number; mark?: Mark; idx: number; you?: boolean; cart?: boolean };

  /** Marks plus your would-be guess, each with the stretch it owns. */
  function territories(m: Model): { pts: Pt[]; you: number | null; taken: number | null; later: boolean } {
    const later = c >= m.deadline;
    const p = snap(m, c);
    const i = lowerBound(m.marks, p);
    const takenIdx = !later && i < m.marks.length && m.marks[i].at === p ? i : null;
    const pts: Pt[] = m.marks.map((mark, idx) => ({ at: mark.at, mark, idx }));
    // Your cart: would-be guesses, yours like the one under the needle.
    for (const t of m.cart) {
      if (pts.some((q) => q.at === t)) continue;
      pts.push({ at: t, idx: -1, cart: true, you: true });
    }
    pts.sort((a, b) => a.at - b.at);
    let you: number | null = null;
    const k = pts.findIndex((q) => q.at === p);
    if (m.open && !later && k >= 0 && pts[k].cart) you = k; // the needle is on a slot in your cart
    else if (m.open && !later && takenIdx === null) {
      const at = pts.findIndex((q) => q.at > p);
      const j = at < 0 ? pts.length : at;
      pts.splice(j, 0, { at: p, idx: -1, you: true });
      you = j;
    }
    if (later) {
      const last = pts.at(-1);
      if (m.open && last && last.at === m.deadline) { you = pts.length - 1; last.you = true; }
      else if (m.open) { pts.push({ at: m.deadline, idx: -1, you: true }); you = pts.length - 1; }
    }
    return { pts, you, taken: takenIdx, later };
  }

  /** How much of now..deadline your pins (cart and needle) would win, together. */
  function covered(m: Model, pts: Pt[]): number {
    let sum = 0;
    for (let q = 0; q < pts.length; q++) {
      if (!pts[q].you) continue;
      const [a, b] = bandBounds(pts, q);
      sum += Math.max(0, Math.min(b, m.deadline) - Math.max(a, m.from));
    }
    return sum;
  }

  function bandBounds(pts: Pt[], k: number): [number, number] {
    const a = k > 0 ? (pts[k - 1].at + pts[k].at) / 2 : -Infinity;
    const b = k < pts.length - 1 ? (pts[k].at + pts[k + 1].at) / 2 : Infinity;
    return [a, b];
  }

  function bandClass(pt: Pt, takenIdx: number | null): string {
    if (pt.you) return "b-you";
    if (pt.mark?.mine) return "b-mine";
    if (takenIdx !== null && pt.idx === takenIdx) return pt.mark?.sale ? "b-sale" : "b-taken";
    return pt.idx % 2 ? "b1" : "b0";
  }

  function draw() {
    const m = model();
    if (!m || !dial.clientWidth) return;
    const terr = territories(m);
    drawDial(m, terr);
    drawSeason(m, terr);
  }

  function drawDial(m: Model, terr: ReturnType<typeof territories>) {
    const W = dial.clientWidth;
    const H = dial.clientHeight || 170;
    const top = 26;
    const ruler = H - 28;
    const x = (t: number) => W / 2 + ((t - c) * W) / span;
    const lo = c - span / 2;
    const hi = c + span / 2;
    const out: string[] = [];
    const clipX = (px: number) => Math.min(W + 2, Math.max(-2, px));

    // Territories. Nothing before now: the past can't be the moment.
    const { pts } = terr;
    const gain = m.cart.length && terr.you !== null && !pts[terr.you].cart ? covered(m, pts) - covered(m, pts.filter((_, q) => q !== terr.you)) : null;
    for (let k = 0; k < pts.length; k++) {
      // Your own slots never compete with each other: side by side, they are one window.
      if (pts[k].mark?.mine && !pts[k].you) {
        let e = k;
        while (e + 1 < pts.length && pts[e + 1].mark?.mine && !pts[e + 1].you) e++;
        const a = Math.max(bandBounds(pts, k)[0], m.from);
        const b = bandBounds(pts, e)[1];
        if (!(b < lo || a > hi || b <= a)) {
          const xa = clipX(x(a));
          const xb = clipX(x(b));
          const w = xb - xa;
          const len = Number.isFinite(b) ? f.duration(Math.min(b, m.deadline) - a) : null;
          out.push(`<rect class="band b-mine" x="${xa.toFixed(1)}" y="${top}" width="${Math.max(0, w).toFixed(1)}" height="${ruler - top}"/>`);
          const label = len ? (w > 120 ? `yours: ${len}` : w > 54 ? len : "") : w > 80 ? "yours" : "";
          if (label) {
            const lw = label.length * 7.2;
            const cx = W / 2;
            if (xa < cx && xb > cx) {
              // The needle is in this window: put the label on the roomier side of it.
              if (xb - cx - 12 >= lw) out.push(`<text class="band-label mine" x="${cx + 12}" y="${top + 20}">${label}</text>`);
              else if (cx - 12 - xa >= lw) out.push(`<text class="band-label mine" x="${cx - 12}" y="${top + 20}" text-anchor="end">${label}</text>`);
            } else out.push(`<text class="band-label mine" x="${Math.min(Math.max((xa + xb) / 2, xa + 44), xb - 44).toFixed(1)}" y="${top + 20}" text-anchor="middle">${label}</text>`);
          }
        }
        k = e;
        continue;
      }
      let [a, b] = bandBounds(pts, k);
      a = Math.max(a, m.from);
      if (b < lo || a > hi || b <= a) continue;
      const xa = clipX(x(a));
      const xb = clipX(x(b));
      const pt = pts[k];
      out.push(`<rect class="band ${bandClass(pt, terr.taken)}" x="${xa.toFixed(1)}" y="${top}" width="${Math.max(0, xb - xa).toFixed(1)}" height="${ruler - top}"/>`);
      const w = xb - xa;
      const len = Number.isFinite(b) ? f.duration(Math.min(b, m.deadline) - a) : null;
      let label = "";
      if (pt.cart && k !== terr.you) label = len && w > 58 ? len : "";
      else if (pt.cart) label = len && w > 54 ? len : ""; // the needle is on a slot in your cart
      else if (pt.you && m.cart.length && !terr.later) label = gain !== null && w > 70 ? `+${f.duration(gain)}` : "";
      else if (pt.you) label = terr.later ? (w > 120 ? "you'd share this" : "") : len ? (w > 160 ? `your window: ${len}` : w > 54 ? len : "") : w > 110 ? "your window" : "";
      else if (len && w > 58) label = len;
      if (label && pt.you && k === terr.you) {
        // Beside the needle, on whichever side has room.
        const w = label.length * 7.4;
        const right = xb - (W / 2 + 12);
        const left = W / 2 - 12 - xa;
        const short = len && !terr.later ? len : label;
        const ws = short.length * 7.4;
        if (right >= w + 6) out.push(`<text class="band-label you" x="${W / 2 + 12}" y="${top + 20}">${label}</text>`);
        else if (left >= w + 6) out.push(`<text class="band-label you" x="${W / 2 - 12}" y="${top + 20}" text-anchor="end">${label}</text>`);
        else if (Math.max(left, right) >= ws + 6) {
          // Too narrow for the sentence: just the length, on the roomier side.
          out.push(right >= left ? `<text class="band-label you" x="${W / 2 + 10}" y="${top + 20}">${short}</text>` : `<text class="band-label you" x="${W / 2 - 10}" y="${top + 20}" text-anchor="end">${short}</text>`);
        }
      } else if (label) {
        const cx = Math.min(Math.max((xa + xb) / 2, xa + 34), xb - 34);
        out.push(`<text class="band-label${pt.idx === terr.taken && !pt.mark?.mine ? (pt.mark?.sale ? " sale" : " taken") : ""}${pt.you ? " you" : ""}" x="${cx.toFixed(1)}" y="${top + 20}" text-anchor="middle">${label}</text>`);
      }
    }

    // Too soon: the 7 days after now. Not before: past the deadline.
    const xNow = x(m.from);
    const xSoon = x(m.earliest);
    if (m.open && xSoon > 0 && xNow < W) {
      const a = clipX(xNow);
      out.push(`<rect class="zone soon" x="${a.toFixed(1)}" y="${top}" width="${Math.max(0, clipX(xSoon) - a).toFixed(1)}" height="${ruler - top}"/>`);
      if (xSoon - Math.max(0, xNow) > 76) out.push(`<text class="zone-label" x="${(xSoon - 8).toFixed(1)}" y="${ruler - 10}" text-anchor="end">too soon</text>`);
    }
    if (xNow > 0 && xNow < W) out.push(`<line class="now" x1="${xNow.toFixed(1)}" x2="${xNow.toFixed(1)}" y1="${top - 6}" y2="${ruler}"/><text class="now-label" x="${(xNow + 4).toFixed(1)}" y="${top - 8}">now</text>`);
    const xEnd = x(m.deadline);
    if (xEnd < W) {
      const a = clipX(xEnd);
      out.push(`<rect class="zone late" x="${a.toFixed(1)}" y="${top}" width="${(W + 2 - a).toFixed(1)}" height="${ruler - top}"/>`);
      if (W - xEnd > 130) out.push(`<text class="zone-label late" x="${W - 8}" y="${ruler - 10}" text-anchor="end">not before ${MD.format(new Date(m.deadline * 1000))}</text>`);
    }

    // The ruler.
    const want = (span * 92) / W; // at least ~92px between labels
    const st = STEPS.find((s) => s.step >= want) ?? STEPS[STEPS.length - 1];
    const minorPx = (st.minor * W) / span;
    const ticks: string[] = [`<line class="ruler" x1="0" x2="${W}" y1="${ruler}" y2="${ruler}"/>`];
    if (minorPx >= 5 && st.step < 30 * DAY) {
      for (let t = Math.ceil(lo / st.minor) * st.minor; t <= hi; t += st.minor) {
        const px = x(t);
        ticks.push(`<line class="tick" x1="${px.toFixed(1)}" x2="${px.toFixed(1)}" y1="${ruler}" y2="${ruler + 4}"/>`);
      }
    }
    for (const t of majorTicks(lo, hi, st.step)) {
      const px = x(t);
      const label = st.step < DAY ? (t % DAY === 0 ? MD.format(new Date(t * 1000)) : HM.format(new Date(t * 1000))) : st.step >= 30 * DAY ? MON.format(new Date(t * 1000)) : MD.format(new Date(t * 1000));
      const strong = st.step < DAY && t % DAY === 0;
      ticks.push(`<line class="tick major" x1="${px.toFixed(1)}" x2="${px.toFixed(1)}" y1="${ruler}" y2="${ruler + 8}"/>`);
      const half = label.length * 3.4;
      if (Math.abs(px - W / 2) > half + 8 && px - half > 2 && px + half < W - 2) ticks.push(`<text class="tick-label${strong ? " strong" : ""}" x="${px.toFixed(1)}" y="${H - 6}" text-anchor="middle">${label}</text>`);
    }
    out.push(...ticks);

    // Guesses: a pin each, and a name where there's room (nearest the needle first).
    const i0 = lowerBound(m.marks, lo - span * 0.05);
    const i1 = lowerBound(m.marks, hi + span * 0.05);
    const placed: [number, number][] = [];
    const order = m.marks.slice(i0, i1).map((mark, k) => ({ mark, idx: i0 + k })).sort((p, q) => Math.abs(p.mark.at - c) - Math.abs(q.mark.at - c));
    const names: string[] = [];
    for (const { mark, idx } of order) {
      const px = x(mark.at);
      const hit = terr.taken === idx && !mark.mine && !mark.sale; // someone else's slot under the needle, not for sale
      const sale = mark.sale ? " sale" : "";
      out.push(`<line class="pin${mark.mine ? " mine" : ""}${hit ? " hit" : ""}${sale}" x1="${px.toFixed(1)}" x2="${px.toFixed(1)}" y1="${top - 4}" y2="${ruler}"/><circle class="pin-head${mark.mine ? " mine" : ""}${hit ? " hit" : ""}${sale}" cx="${px.toFixed(1)}" cy="${top - 4}" r="${sale ? 4.5 : 3.5}"/>`);
      // Listed slots show their price instead of the owner.
      const text = mark.sale ? `${mark.sale} for sale` : mark.who;
      const w = text.length * 6.3;
      const away = mark.at > c ? px - w - 6 : px + 6; // names lean away from the needle
      const toward = mark.at > c ? px + 6 : px - w - 6;
      const fits = (l: number) =>
        l >= 2 && l + w <= W - 2 && (l > W / 2 + 12 || l + w < W / 2 - 12) && !placed.some(([a, b]) => l < b + 8 && l + w > a - 8);
      const left = fits(away) ? away : fits(toward) ? toward : null;
      if (left === null) continue;
      placed.push([left, left + w]);
      names.push(`<text class="who${mark.mine ? " mine" : ""}${hit ? " hit" : ""}${sale}" x="${left.toFixed(1)}" y="${top - 10}">${esc(text)}</text>`);
    }
    out.push(...names);
    for (const t of m.cart) {
      const px = x(t);
      if (px < -4 || px > W + 4) continue;
      out.push(`<line class="pin cart" x1="${px.toFixed(1)}" x2="${px.toFixed(1)}" y1="${top - 4}" y2="${ruler}"/><circle class="pin-head cart" cx="${px.toFixed(1)}" cy="${top - 4}" r="4"/>`);
    }

    // The chain: where the current climb points, or the proven moment.
    if (m.chain) {
      const px = x(m.chain.ts);
      if (px > -2 && px < W + 2) {
        out.push(`<line class="chain" x1="${px.toFixed(1)}" x2="${px.toFixed(1)}" y1="${top - 14}" y2="${ruler}"/><text class="chain-label" x="${(px + 5).toFixed(1)}" y="${ruler - 10}">${m.chain.kind === "moment" ? "200M" : "on pace"}</text>`);
      }
    }

    // The needle: white inside your blue stretch, red on someone else's slot, green if it's for sale,
    // blue on your own, ink otherwise.
    const cx = W / 2;
    const takenMine = terr.taken !== null && m.marks[terr.taken].mine;
    const takenSale = terr.taken !== null && !!m.marks[terr.taken].sale;
    const tone = terr.you !== null ? "on-you" : terr.taken !== null ? (takenMine ? "on-mine" : takenSale ? "on-sale" : "on-taken") : "";
    out.push(
      (tone === "on-you" ? "" : `<line class="needle-halo" x1="${cx}" x2="${cx}" y1="${top}" y2="${ruler}"/>`) +
        `<line class="needle ${tone}" x1="${cx}" x2="${cx}" y1="0" y2="${H}"/>` +
        `<path class="needle-cap ${tone}" d="M${cx - 7} 0 H${cx + 7} L${cx} 9 Z"/>` +
        `<path class="needle-cap ${tone}" d="M${cx - 7} ${H} H${cx + 7} L${cx} ${H - 9} Z"/>`,
    );

    dial.innerHTML = `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" aria-hidden="true">
      <defs><pattern id="hatch-d" width="7" height="7" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="7" class="hatch"/></pattern></defs>
      ${out.join("")}
    </svg>`;
  }

  function majorTicks(lo: number, hi: number, step: number): number[] {
    const res: number[] = [];
    if (step >= 30 * DAY) {
      const d = new Date(lo * 1000);
      for (let k = 0; k < 24; k++) {
        const t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + k, 1) / 1000;
        if (t > hi) break;
        if (t >= lo) res.push(t);
      }
      return res;
    }
    const offset = step % (7 * DAY) === 0 ? 4 * DAY : 0; // weeks start on Monday (day 0 was a Thursday)
    for (let t = Math.ceil((lo - offset) / step) * step + offset; t <= hi; t += step) res.push(t);
    return res;
  }

  // The season: now to the deadline in one strip, with the dial's window on it.
  const CAP = 46; // the "not before" end of the strip
  let linkOffsets: { s: number; d: number; dw: number } | null = null;

  function seasonX(m: Model, t: number, Wm: number) {
    if (t >= m.deadline) return Wm - CAP + Math.min(CAP, ((t - m.deadline) / (30 * DAY)) * CAP);
    return Math.max(0, ((t - m.from) / (m.deadline - m.from)) * (Wm - CAP));
  }

  function seasonT(m: Model, px: number, Wm: number) {
    if (px >= Wm - CAP) return Infinity;
    return m.from + (Math.max(0, px) / (Wm - CAP)) * (m.deadline - m.from);
  }

  function drawSeason(m: Model, terr: ReturnType<typeof territories>) {
    const Wm = season.clientWidth;
    const Hm = season.clientHeight || 50;
    const y0 = 18;
    const y1 = Hm - 4;
    const X = (t: number) => seasonX(m, t, Wm);
    const out: string[] = [];
    const { pts } = terr;
    for (let k = 0; k < pts.length; k++) {
      let [a, b] = bandBounds(pts, k);
      a = Math.max(a, m.from);
      b = Math.min(b, m.deadline + 30 * DAY);
      if (b <= a) continue;
      const xa = X(a);
      const xb = X(b);
      out.push(`<rect class="band ${bandClass(pts[k], terr.taken)}" x="${xa.toFixed(1)}" y="${y0}" width="${Math.max(0.6, xb - xa).toFixed(1)}" height="${y1 - y0}"/>`);
    }
    for (const mark of m.marks) {
      const px = X(mark.at);
      out.push(`<line class="pin${mark.mine ? " mine" : ""}${mark.sale ? " sale" : ""}" x1="${px.toFixed(1)}" x2="${px.toFixed(1)}" y1="${y0}" y2="${y0 + (mark.sale ? 12 : 7)}"/>`);
    }
    for (const t of m.cart) {
      const px = X(t);
      out.push(`<line class="pin cart" x1="${px.toFixed(1)}" x2="${px.toFixed(1)}" y1="${y0}" y2="${y1}"/>`);
    }
    out.push(`<rect class="zone late" x="${Wm - CAP}" y="${y0}" width="${CAP}" height="${y1 - y0}"/><text class="cap-label" x="${Wm - CAP / 2}" y="${(y0 + y1) / 2 + 4}" text-anchor="middle">later</text>`);
    if (m.open) out.push(`<rect class="zone soon" x="0" y="${y0}" width="${X(m.earliest).toFixed(1)}" height="${y1 - y0}"/>`);

    // Month labels.
    const d = new Date(m.from * 1000);
    let lastX = -99;
    for (let k = 1; k < 24; k++) {
      const t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + k, 1) / 1000;
      if (t >= m.deadline) break;
      const px = X(t);
      out.push(`<line class="month-tick" x1="${px.toFixed(1)}" x2="${px.toFixed(1)}" y1="${y0 - 4}" y2="${y0}"/>`);
      if (px - lastX < 30) continue;
      lastX = px;
      out.push(`<text class="month" x="${(px + 3).toFixed(1)}" y="${y0 - 6}">${MON.format(new Date(t * 1000))}</text>`);
    }
    if (m.chain) {
      const px = X(m.chain.ts);
      out.push(`<line class="chain" x1="${px.toFixed(1)}" x2="${px.toFixed(1)}" y1="${y0 - 3}" y2="${y1 + 3}"/>`);
    }

    // The dial's window, and the needle.
    const xa = X(Math.max(m.from, c - span / 2));
    const xb = Math.max(xa + 3, X(c + span / 2));
    const xc = X(c);
    out.push(`<rect class="window" x="${xa.toFixed(1)}" y="${y0 - 2}" width="${(xb - xa).toFixed(1)}" height="${y1 - y0 + 4}" rx="2"/>`);
    out.push(`<line class="needle on-season" x1="${xc.toFixed(1)}" x2="${xc.toFixed(1)}" y1="${y0 - 4}" y2="${y1 + 4}"/>`);
    season.innerHTML = `<svg width="${Wm}" height="${Hm}" viewBox="0 0 ${Wm} ${Hm}" aria-hidden="true">
      <defs><pattern id="hatch-s" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="6" class="hatch"/></pattern></defs>
      ${out.join("")}
    </svg>`;

    // The zoom lines from the window down to the dial's edges.
    linkOffsets ??= (() => {
      const l = link.getBoundingClientRect();
      const s = season.getBoundingClientRect();
      const dr = dial.getBoundingClientRect();
      return { s: s.left - l.left, d: dr.left - l.left, dw: dr.width };
    })();
    const o = linkOffsets;
    const Hl = link.clientHeight || 14;
    link.innerHTML = `<path class="zoom-fill" d="M${o.s + xa} 0 L${o.s + xb} 0 L${o.d + o.dw} ${Hl} L${o.d} ${Hl} Z"/><path class="zoom-line" d="M${o.s + xa} 0 L${o.d} ${Hl} M${o.s + xb} 0 L${o.d + o.dw} ${Hl}"/>`;
  }

  // ---------------------------------------------------------------- input

  // Dragging the dial. Vertical swipes still scroll the page (touch-action: pan-y).
  let lastX = 0;
  let downX = 0;
  let downT = 0;
  dial.addEventListener("pointerdown", (e) => {
    if (!model()) return;
    mode = "drag";
    v = 0;
    lastX = downX = e.clientX;
    lastMove = downT = performance.now();
    dial.setPointerCapture(e.pointerId);
    dial.classList.add("grabbing");
    kick();
  });
  dial.addEventListener("pointermove", (e) => {
    if (mode !== "drag" || !dial.hasPointerCapture(e.pointerId)) return;
    const now = performance.now();
    const dx = e.clientX - lastX;
    const dt = Math.max(1, now - lastMove);
    c -= (dx * span) / dial.clientWidth; // drag left = later
    v = 0.7 * v + 0.3 * (dx / dt);
    lastX = e.clientX;
    lastMove = now;
    kick();
  });
  const release = (e: PointerEvent) => {
    if (!dial.hasPointerCapture(e.pointerId)) return;
    dial.releasePointerCapture(e.pointerId);
    dial.classList.remove("grabbing");
    const m = model();
    if (!m) return;
    const now = performance.now();
    const rect = dial.getBoundingClientRect();
    if (Math.abs(e.clientX - downX) < 5 && now - downT < 350) {
      // A tap: glide to what was tapped.
      const t = c + ((e.clientX - rect.left - rect.width / 2) * span) / rect.width;
      mode = "glide";
      glideTo = rest(m, clampC(m, t));
    } else if (!reduceMotion && now - lastMove < 80 && Math.abs(v) > 0.08) {
      mode = "coast";
    } else {
      mode = "glide";
      glideTo = rest(m, c);
    }
    kick();
  };
  dial.addEventListener("pointerup", release);
  dial.addEventListener("pointercancel", release);

  // Trackpads: a sideways swipe moves the ruler; a pinch (ctrl + scroll) zooms.
  let wheelIdle = 0;
  dial.addEventListener(
    "wheel",
    (e) => {
      const m = model();
      if (!m) return;
      if (e.ctrlKey) {
        e.preventDefault();
        zoom = Math.min(30, Math.max(0.05, zoom * Math.exp(e.deltaY * 0.01)));
        kick();
        return;
      }
      if (Math.abs(e.deltaX) <= Math.abs(e.deltaY)) return; // let the page scroll
      e.preventDefault();
      mode = "drag";
      v = 0;
      c += (e.deltaX * span) / dial.clientWidth;
      lastMove = performance.now();
      clearTimeout(wheelIdle);
      wheelIdle = window.setTimeout(() => {
        mode = "glide";
        glideTo = rest(m, c);
        kick();
      }, 140);
      kick();
    },
    { passive: false },
  );

  // Keys: arrows for a slot, Shift for an hour, Page Up/Down for a day, Home/End for the ends.
  dial.addEventListener("keydown", (e) => {
    const m = model();
    if (!m) return;
    const slots = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1, PageUp: DAY / m.slotSeconds, PageDown: -DAY / m.slotSeconds }[e.key];
    if (slots) {
      e.preventDefault();
      step(e.shiftKey && Math.abs(slots) === 1 ? (slots * 3600) / m.slotSeconds : slots);
    } else if (e.key === "Home") {
      e.preventDefault();
      set(firstSlotTime(m), true);
    } else if (e.key === "End") {
      e.preventDefault();
      set(laterSpot(m), true);
    }
  });

  // The season strip: tap or drag to jump there.
  const scrubTo = (e: PointerEvent) => {
    const m = model();
    if (!m) return;
    const r = season.getBoundingClientRect();
    const t = seasonT(m, e.clientX - r.left, r.width);
    c = clampC(m, Number.isFinite(t) ? t : laterSpot(m));
    kick();
  };
  season.addEventListener("pointerdown", (e) => {
    if (!model()) return;
    mode = "scrub";
    v = 0;
    season.setPointerCapture(e.pointerId);
    scrubTo(e);
  });
  season.addEventListener("pointermove", (e) => {
    if (mode === "scrub" && season.hasPointerCapture(e.pointerId)) scrubTo(e);
  });
  const endScrub = (e: PointerEvent) => {
    if (!season.hasPointerCapture(e.pointerId)) return;
    season.releasePointerCapture(e.pointerId);
    const m = model();
    if (!m) return;
    mode = "glide";
    glideTo = rest(m, c);
    kick();
  };
  season.addEventListener("pointerup", endScrub);
  season.addEventListener("pointercancel", endScrub);

  new ResizeObserver(() => {
    linkOffsets = null;
    draw();
  }).observe(dial);

  /** Moves the needle to t, gliding there or jumping. */
  function set(t: number, glide = false) {
    const m = model();
    if (!m) return;
    if (!ready) {
      ready = true;
      span = clampSpan(autoSpan(m, t));
    }
    if (glide && !reduceMotion) {
      mode = "glide";
      glideTo = clampC(m, t);
    } else {
      mode = "idle";
      v = 0;
      c = clampC(m, t);
    }
    kick();
  }

  /** Rolls the needle by whole slots (the thumbwheel, the arrow keys). */
  function step(slots: number) {
    const m = model();
    if (!m) return;
    const last = lastSlotTime(m);
    const cur = c >= m.deadline ? last + m.slotSeconds : snap(m, c);
    const t = cur + slots * m.slotSeconds;
    set(t > last ? laterSpot(m) : t);
  }

  return {
    set,
    step,
    later: () => { const m = model(); if (m) set(laterSpot(m), true); },
    redraw: () => {
      if (ready) {
        linkOffsets = null;
        kick();
      }
    },
    get ready() {
      return ready;
    },
    /** Whether the needle is still on its way somewhere (dragged, coasting, gliding, or a jump not
     *  yet drawn). While it moves, the slot under it changes every frame. */
    get moving() {
      return mode !== "idle" || c !== lastC; // a jump lands on the next frame
    },
  };
}
