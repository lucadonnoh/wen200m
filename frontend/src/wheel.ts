// A thumbwheel, like the volume roller on an old Walkman: a knurled cylinder seen edge-on through a
// slot in its housing, so only the front of it shows. Each ridge is one detent. Drag it, scroll it,
// flick it (it coasts and settles on a detent), or use the arrow keys.

import * as haptics from "./haptics";

const STEP = (4 * Math.PI) / 180; // angle between ridges: one detent (fine pitch)
const ARC = (82 * Math.PI) / 180; // ridges are drawn while within ±82° of the front
const FRICTION = 0.92; // per frame, while coasting
const POOL_SIZE = 48;

export type WheelOptions = {
  /** Called with the number of detents turned (+ is later, − is earlier). */
  onTurn: (detents: number) => void;
  label: string;
};

export function createWheel(host: HTMLElement, opts: WheelOptions) {
  host.classList.add("wheel-housing");
  host.innerHTML = `<div class="wheel" tabindex="0" role="slider" aria-label="${opts.label}"><div class="wheel-ridges"></div><span class="wheel-mark"></span></div>`;
  const wheel = host.querySelector<HTMLElement>(".wheel")!;
  const ridgesEl = host.querySelector<HTMLElement>(".wheel-ridges")!;
  const ridges = Array.from({ length: POOL_SIZE }, () => ridgesEl.appendChild(document.createElement("i")));
  const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;

  let angle = 0; // radians, continuous
  let detent = 0; // the detent the wheel last reported
  let velocity = 0; // radians per ms, while coasting
  let coasting = 0;
  let spinning = false; // coasting or settling onto a detent after a flick or a scroll

  const radius = () => wheel.clientWidth / (2 * Math.sin(ARC));

  /** Lays out the visible ridges: they bunch up and darken toward the edges, like a real cylinder. */
  function draw() {
    const r = radius();
    const cx = wheel.clientWidth / 2;
    const first = Math.ceil((angle - ARC) / STEP);
    for (let i = 0; i < POOL_SIZE; i++) {
      const theta = (first + i) * STEP - angle;
      const el = ridges[i];
      if (theta > ARC) {
        el.style.opacity = "0";
        continue;
      }
      const facing = Math.cos(theta);
      el.style.opacity = String(0.2 + 0.8 * facing);
      el.style.transform = `translateX(${(cx + r * Math.sin(theta)).toFixed(2)}px) scaleX(${(0.4 + 0.6 * facing).toFixed(3)})`;
    }
  }

  function settle() {
    const d = Math.round(angle / STEP);
    if (d !== detent) {
      opts.onTurn(d - detent);
      detent = d;
      haptics.click(); // the click you feel on phones
    }
  }

  function turn(by: number) {
    angle += by;
    settle();
    draw();
  }

  /** Eases the wheel onto the nearest detent once it stops. */
  function snap() {
    const target = Math.round(angle / STEP) * STEP;
    if (reduceMotion) {
      spinning = false;
      return turn(target - angle);
    }
    const step = () => {
      const diff = target - angle;
      if (Math.abs(diff) < 0.0005) {
        spinning = false;
        return turn(diff);
      }
      turn(diff * 0.3);
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }

  function coast(last: number) {
    const now = performance.now();
    const dt = Math.min(32, now - last);
    velocity *= FRICTION ** (dt / 16);
    if (Math.abs(velocity) < 0.00005) return snap();
    turn(velocity * dt);
    coasting = requestAnimationFrame(() => coast(now));
  }

  // Dragging: the thumb moves the front of the wheel one-to-one.
  let lastX = 0;
  let lastT = 0;
  wheel.addEventListener("pointerdown", (e) => {
    cancelAnimationFrame(coasting);
    velocity = 0;
    lastX = e.clientX;
    lastT = performance.now();
    wheel.setPointerCapture(e.pointerId);
    wheel.classList.add("grabbing");
  });
  wheel.addEventListener("pointermove", (e) => {
    if (!wheel.hasPointerCapture(e.pointerId)) return;
    const now = performance.now();
    const by = -(e.clientX - lastX) / radius(); // drag left = later, like rolling the wheel under your thumb
    velocity = 0.8 * velocity + 0.2 * (by / Math.max(1, now - lastT));
    lastX = e.clientX;
    lastT = now;
    turn(by);
  });
  const release = (e: PointerEvent) => {
    if (!wheel.hasPointerCapture(e.pointerId)) return;
    wheel.releasePointerCapture(e.pointerId);
    wheel.classList.remove("grabbing");
    spinning = true;
    if (reduceMotion || performance.now() - lastT > 80) return snap();
    coasting = requestAnimationFrame(() => coast(performance.now()));
  };
  wheel.addEventListener("pointerup", release);
  wheel.addEventListener("pointercancel", release);

  // Scrolling: a mouse notch is one detent; trackpads turn it smoothly.
  let idle = 0;
  wheel.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      cancelAnimationFrame(coasting);
      spinning = true;
      const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      turn(e.deltaMode === 1 || Math.abs(delta) >= 50 ? Math.sign(delta) * STEP : (delta / 40) * STEP);
      clearTimeout(idle);
      idle = window.setTimeout(snap, 120);
    },
    { passive: false },
  );

  // Keys: arrows for one slot, Page Up/Down for a minute (5 slots).
  wheel.addEventListener("keydown", (e) => {
    const by = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1, PageUp: 5, PageDown: -5 }[e.key];
    if (!by) return;
    e.preventDefault();
    turn(by * STEP);
  });

  new ResizeObserver(draw).observe(wheel);
  draw();

  return {
    /** Whether the wheel is still turning on its own (coasting after a flick, or settling). */
    get moving() {
      return spinning;
    },
    /** Keeps the slider's accessible value in step with the slot it controls. */
    describe(value: number, text: string) {
      wheel.setAttribute("aria-valuenow", String(value));
      wheel.setAttribute("aria-valuetext", text);
    },
  };
}
