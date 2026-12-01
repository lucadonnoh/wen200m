// Minimal, hand-written sequences for every discrepancy class the random games found.
// Each runs twice: with the README-only reading of its point(s) (`readme`), where it must show the
// discrepancy, and with model v1, where it must not. Times are relative to a fresh node.
//   ./run.sh --repro all        |  ./run.sh --repro R5-buymany-pays-for-skipped

const DAY = 86_400n;
const HOUR = 3_600n;

type Mode = "mainnet" | "free";
export interface Repro {
  name: string;
  readme: string[]; // [D#] points evaluated the README-only way for the first run
  classification: string;
  expect: string; // what the first run shows
  rec: { mode: Mode; base: string; deployAt: string; cfg: Record<string, string>; ctor: Record<string, string>; steps: { t: string; a: any }[] };
}

function setup(base: bigint, o: { mode?: Mode; startOff?: bigint; H?: bigint; window?: bigint; deadlineMod?: bigint; startSlot?: bigint } = {}) {
  const ss = 12n;
  const deployAt = base + 12n;
  const start = deployAt + (o.startOff ?? 0n);
  const genesis = start - ss * (o.startSlot ?? 1_000_000n); // start on the slot grid
  const H = o.H ?? DAY;
  let deadline = start + H + (o.window ?? 4n * DAY);
  // off the slot grid: (deadline - genesis) % 12 == deadlineMod (default 5)
  deadline += ((o.deadlineMod ?? 5n) - ((deadline - genesis) % ss) + ss) % ss;
  const capTime = start + 2n * DAY;
  const S = (x: bigint) => x.toString();
  const cfg = {
    start: S(start), basePrice: S(10n ** 15n), doublingPeriod: S(DAY), priceFlatAt: S(capTime), genesis: S(genesis), slotSeconds: S(ss),
    minHorizon: S(H), deadline: S(deadline), threshold: "30000001", finalizeDelay: S(24n * HOUR), noProofDelay: S(30n * HOUR),
    laterBase: S(1n << 64n), historyWindow: "8191",
  };
  const ctor = {
    name: "Repro", symbol: "R", threshold: "30000001", startTime: S(start), deadline: S(deadline), minHorizon: S(H), doublingPeriod: S(DAY),
    basePrice: S(10n ** 15n), capTime: S(capTime), genesisTime: S(genesis), slotSeconds: S(ss),
  };
  const slotAt = (t: bigint) => (t - genesis + ss - 1n) / ss; // first slot at or after t
  const st = (s: bigint) => genesis + s * ss;
  const rec = (steps: { t: bigint | ""; a: any }[]) => ({
    mode: o.mode ?? "mainnet", base: S(base), deployAt: S(deployAt), cfg, ctor,
    steps: steps.map((x) => ({ t: x.t === "" ? "" : S(x.t), a: x.a })),
  });
  return { start, deployAt, genesis, H, deadline, slotAt, st, rec };
}

const over = { pay: "over", frac: 0.01 };
const up = { k: "gas", limit: "30000001" };
const down = { k: "gas", limit: "30000000" }; // back below the threshold

export function buildRepros(base: bigint): Repro[] {
  const out: Repro[] = [];
  {
    const c = setup(base);
    out.push({
      name: "R1-later-ids", readme: ["D3"], classification: "README ambiguity",
      expect: "the first \"not before\" ticket is LATER_BASE + 1, not LATER_BASE (README: \"token ids from LATER_BASE = 2^64\")",
      rec: c.rec([{ t: c.start + 12n, a: { k: "buyLater", from: 1, ...over } }]),
    });
  }
  {
    const c = setup(base);
    out.push({
      name: "R2-seed-zero", readme: ["D5"], classification: "README omission (harmless)",
      expect: "seed() with 0 ETH succeeds (emits Seeded(seeder, 0))",
      rec: c.rec([{ t: c.start + 12n, a: { k: "seed", from: 1, value: "0" } }]),
    });
  }
  {
    const c = setup(base, { startOff: 2n * HOUR });
    out.push({
      name: "R3-sales-wait-for-start", readme: ["D1"], classification: "README omission",
      expect: "before startTime nothing sells (salesOpen false, buy reverts SalesClosed); the README has no start time",
      rec: c.rec([{ t: c.deployAt + 12n, a: { k: "buyLater", from: 1, ...over } }]),
    });
  }
  {
    const c = setup(base, { startOff: 2n * HOUR });
    out.push({
      name: "R4-proof-before-start", readme: ["D8"], classification: "README omission",
      expect: "a qualifying block from before startTime can't be proven (BeforeStart); the next qualifying block at/after the start is the moment",
      rec: c.rec([
        { t: "", a: up },
        { t: c.deployAt + 24n, a: { k: "mine", n: 1, interval: 12 } }, // qualifying block before the start
        { t: c.start + 12n, a: { k: "prove", from: 2, block: "LAST_MINED", tamper: "none" } },
      ]),
    });
  }
  {
    const c = setup(base);
    const a = c.slotAt(c.start + c.H + 3n * HOUR);
    out.push({
      name: "R5-buymany-pays-for-skipped", readme: ["D4"], classification: "README ambiguity",
      expect: "buyMany must be paid for every listed slot, taken ones included, and refunds the taken ones; paying only for the free ones reverts Underpaid",
      rec: c.rec([
        { t: c.start + 12n, a: { k: "buy", from: 1, slot: String(a), ...over } },
        { t: c.start + 24n, a: { k: "buyMany", from: 2, slots: [String(a), String(a + 1n)], pay: "fresh", frac: 0 } },
      ]),
    });
  }
  {
    const c = setup(base);
    const a = c.slotAt(c.start + c.H + 3n * HOUR);
    out.push({
      name: "R6-buymany-nothing-to-buy", readme: ["D7"], classification: "README ambiguity",
      expect: "a buyMany where every slot is taken reverts SlotTaken (and an empty one EmptyBatch) instead of refunding",
      rec: c.rec([
        { t: c.start + 12n, a: { k: "buy", from: 1, slot: String(a), ...over } },
        { t: c.start + 24n, a: { k: "buyMany", from: 2, slots: [String(a)], ...over } },
      ]),
    });
  }
  {
    const c = setup(base);
    const late = c.slotAt(c.start + 2n * HOUR + c.H);
    out.push({
      name: "R7-voidlate-skips", readme: ["D6", "D10"], classification: "README omission",
      expect: "voidLate ignores \"not before\" ids (even ones that don't exist) and slots already voided, instead of reverting",
      rec: c.rec([
        { t: "", a: up },
        { t: c.start + HOUR, a: { k: "mine", n: 1, interval: 12 } }, // the crossing block
        { t: c.start + 2n * HOUR, a: { k: "buy", from: 3, slot: String(late), ...over } }, // late
        { t: c.start + 2n * HOUR + 12n, a: { k: "prove", from: 1, block: "FIRST_MINED", tamper: "none" } },
        { t: c.start + 2n * HOUR + 24n, a: { k: "void", from: 1, ids: [String(late)] } },
        { t: c.start + 2n * HOUR + 36n, a: { k: "void", from: 1, ids: [String(late), String((1n << 64n) + 5n)] } },
      ]),
    });
  }
  {
    const c = setup(base, { mode: "free" });
    out.push({
      name: "R8-sales-close-inclusive", readme: ["D9"], classification: "README ambiguity",
      expect: "at now + minHorizon == deadline sales are still open: a \"not before\" ticket (guess = deadline, exactly minHorizon ahead) still sells",
      rec: c.rec([{ t: c.deadline - c.H, a: { k: "buyLater", from: 1, ...over } }]),
    });
  }
  {
    const c = setup(base, { mode: "free" });
    const s = c.slotAt(c.start + 3n * HOUR + c.H);
    const T = c.start + 3n * HOUR;
    out.push({
      name: "R9-late-by-timestamp", readme: ["D12"], classification: "README wording vs implementation (non-mainnet only)",
      expect: "a ticket bought in the block BEFORE the crossing block, with the same timestamp, counts as late (the contract compares timestamps; the README says \"bought at or after the proven block\"). Equal timestamps can't happen on mainnet",
      rec: c.rec([
        { t: T, a: { k: "buy", from: 1, slot: String(s), ...over } },
        { t: T, a: { k: "proveNow", from: 2, raise: true } },
      ]),
    });
  }
  {
    const c = setup(base, { mode: "free" });
    const T = c.start + 3n * HOUR;
    out.push({
      name: "R10-earlier-by-timestamp", readme: ["D13"], classification: "README wording vs implementation (non-mainnet only)",
      expect: "an earlier block with the same timestamp can't replace the proof (NotEarlier: the contract compares timestamps). Can't happen on mainnet",
      rec: c.rec([
        { t: "", a: up },
        { t: T, a: { k: "mine", n: 1, interval: 1 } }, // qualifying block N-1 at T
        { t: T, a: { k: "proveNow", from: 2, raise: false } }, // block N at T
        { t: T + 12n, a: { k: "prove", from: 3, block: "FIRST_MINED", tamper: "none" } },
      ]),
    });
  }
  {
    // moment exactly halfway between a bought slot and the deadline (needs an off-grid timestamp)
    const c = setup(base, { mode: "free", window: 3n * DAY, deadlineMod: 6n }); // slotTime + deadline even
    const s2 = c.slotAt(c.start + c.H + DAY);
    const half = (c.st(s2) + c.deadline) / 2n; // = genesis + 6*(...) + 3: off the grid
    out.push({
      name: "R11-slot-ties-not-before", readme: ["D11"], classification: "README ambiguity (non-mainnet only)",
      expect: "with the moment equally far from a slot and from the deadline, the slot and every \"not before\" ticket share the pot (the README says the not-before tickets win only \"if they're closer\", and that such a tie can't happen, which holds only while block timestamps sit on the slot grid)",
      rec: c.rec([
        { t: c.start + 12n, a: { k: "buy", from: 1, slot: String(s2), ...over } },
        { t: c.start + 24n, a: { k: "buyLater", from: 2, ...over } },
        { t: half, a: { k: "proveNow", from: 3, raise: true } },
        { t: half + 24n * HOUR, a: { k: "finalize", from: 3 } },
        { t: half + 24n * HOUR + 12n, a: { k: "claim", from: 2, id: String((1n << 64n) + 1n), value: "0" } },
      ]),
    });
  }
  out.push(...directed(base));
  return out;
}

/** Directed scenarios for paths random games rarely reach. They must agree with model v1. */
function directed(base: bigint): Repro[] {
  const out: Repro[] = [];
  const L = (n: bigint) => String((1n << 64n) + n);
  {
    // first proof just before deadline + 30h; an earlier block still replaces it after that point
    const c = setup(base, { mode: "free" });
    out.push({
      name: "S1-replace-after-no-proof-delay", readme: [], classification: "directed (must agree)",
      expect: "first proof at deadline+30h-1 is accepted; an earlier block replaces it at deadline+30h+12; finalizeAt stays 24h after the first proof",
      rec: c.rec([
        { t: c.start + 12n, a: { k: "buy", from: 1, slot: String(c.slotAt(c.start + c.H + 2n * DAY)), ...over } },
        { t: "", a: up },
        { t: c.start + 2n * DAY, a: { k: "mine", n: 1, interval: 12 } }, // B1 (earlier)
        { t: "", a: down },
        { t: c.start + 2n * DAY + 12n, a: { k: "mine", n: 3, interval: 12 } },
        { t: "", a: up },
        { t: c.deadline - 12n * HOUR, a: { k: "mine", n: 1, interval: 12 } }, // B2 (later)
        { t: c.deadline + 30n * HOUR - 1n, a: { k: "prove", from: 2, block: "LAST_MINED", tamper: "none" } },
        { t: c.deadline + 30n * HOUR + 12n, a: { k: "prove", from: 3, block: "FIRST_MINED", tamper: "none" } },
        { t: c.deadline + 54n * HOUR - 2n, a: { k: "finalize", from: 3 } }, // 1s too early
        { t: c.deadline + 54n * HOUR - 1n, a: { k: "finalize", from: 3 } },
        { t: c.deadline + 54n * HOUR + 12n, a: { k: "claim", from: 1, id: String(c.slotAt(c.start + c.H + 2n * DAY)), value: "0" } },
      ]),
    });
  }
  {
    // no proof: a first proof at exactly deadline + 30h is refused, then the no-proof finalization
    const c = setup(base, { mode: "free" });
    out.push({
      name: "S2-first-proof-window-closes", readme: [], classification: "directed (must agree)",
      expect: "at deadline + 30h a first proof reverts ProofWindowClosed and finalize() settles on the deadline; the \"not before\" ticket wins",
      rec: c.rec([
        { t: c.start + 12n, a: { k: "buyLater", from: 1, ...over } },
        { t: c.start + 24n, a: { k: "buy", from: 2, slot: String(c.slotAt(c.deadline - HOUR)), ...over } },
        { t: "", a: up },
        { t: c.start + 3n * DAY, a: { k: "mine", n: 1, interval: 12 } },
        { t: c.deadline - 1n, a: { k: "transfer", from: 1, owner: 1, to: 3, id: L(1n), safe: false, value: "0" } }, // still free
        { t: c.deadline, a: { k: "transfer", from: 3, owner: 3, to: 1, id: L(1n), safe: false, value: "0" } }, // frozen
        { t: c.deadline + 30n * HOUR, a: { k: "prove", from: 2, block: "LAST_MINED", tamper: "none" } },
        { t: c.deadline + 30n * HOUR, a: { k: "finalize", from: 2 } },
        { t: c.deadline + 30n * HOUR + 12n, a: { k: "claim", from: 3, id: L(1n), value: "0" } },
      ]),
    });
  }
  {
    // two-slot tie; forced ETH before the first claim is shared, after it stays; transfer rule after finalization
    const c = setup(base);
    const a = c.slotAt(c.start + c.H + 6n * HOUR);
    const b = a + 2n;
    const mid = c.st(a + 1n);
    out.push({
      name: "S3-tie-forced-eth-transfers", readme: [], classification: "directed (must agree)",
      expect: "the two slots around the moment share; forced ETH before the first claim is in the payout, after it stays; only the owner moves an unclaimed winner",
      rec: c.rec([
        { t: c.start + 12n, a: { k: "buy", from: 1, slot: String(a), ...over } },
        { t: c.start + 24n, a: { k: "buy", from: 2, slot: String(b), ...over } },
        { t: c.start + 36n, a: { k: "buy", from: 4, slot: String(b + 5n), ...over } },
        { t: c.start + 48n, a: { k: "seed", from: 5, value: "1000000000000000" } },
        { t: c.start + 60n, a: { k: "setOp", from: 1, op: 6, on: true } },
        { t: mid, a: { k: "proveNow", from: 3, raise: true } },
        { t: mid + 12n, a: { k: "transfer", from: 1, owner: 1, to: 3, id: String(a), safe: false, value: "0" } }, // frozen
        { t: mid + 24n * HOUR, a: { k: "finalize", from: 3 } },
        { t: mid + 24n * HOUR + 12n, a: { k: "force", from: 4, value: "777", how: "selfdestruct" } },
        { t: mid + 24n * HOUR + 24n, a: { k: "transfer", from: 6, owner: 1, to: 6, id: String(a), safe: false, value: "0" } }, // operator: no
        { t: mid + 24n * HOUR + 36n, a: { k: "transfer", from: 1, owner: 1, to: 3, id: String(a), safe: true, value: "0" } }, // owner: yes
        { t: mid + 24n * HOUR + 48n, a: { k: "transfer", from: 4, owner: 4, to: 1, id: String(b + 5n), safe: false, value: "0" } }, // loser: no
        { t: mid + 24n * HOUR + 60n, a: { k: "claim", from: 3, id: String(a), value: "0" } },
        { t: mid + 24n * HOUR + 72n, a: { k: "force", from: 4, value: "999", how: "selfdestruct" } },
        { t: mid + 24n * HOUR + 84n, a: { k: "claim", from: 2, id: String(b), value: "0" } },
        { t: mid + 24n * HOUR + 96n, a: { k: "claim", from: 2, id: String(b), value: "0" } }, // again
        { t: mid + 24n * HOUR + 108n, a: { k: "transfer", from: 3, owner: 3, to: 1, id: String(a), safe: false, value: "0" } }, // claimed: no
        { t: mid + 24n * HOUR + 120n, a: { k: "refund", from: 5, to: 5 } }, // winners exist
      ]),
    });
  }
  {
    // early crossing, late pile above it, an in-time slot beyond the pile and a "not before" ticket
    const c = setup(base);
    const far = c.slotAt(c.start + 3n * DAY);
    const T = c.start + HOUR;
    out.push({
      name: "S4-late-pile-walk", readme: [], classification: "directed (must agree)",
      expect: "finalize() steps past the late slots (one voided) to the in-time slot beyond, which beats the \"not before\" ticket",
      rec: c.rec([
        { t: c.start + 12n, a: { k: "buy", from: 1, slot: String(far), ...over } },
        { t: c.start + 24n, a: { k: "buyLater", from: 2, ...over } },
        { t: "", a: up },
        { t: T, a: { k: "mine", n: 1, interval: 12 } }, // crossing block
        { t: T + 12n, a: { k: "buyMany", from: 3, slots: [String(c.slotAt(T + 12n + c.H)), String(c.slotAt(T + 12n + c.H) + 1n), String(c.slotAt(T + 12n + c.H) + 300n)], ...over } },
        { t: T + 24n, a: { k: "buyLater", from: 4, ...over } }, // late "not before"
        { t: T + 36n, a: { k: "buy", from: 4, slot: String(c.slotAt(T + 36n + c.H + 2n * HOUR)), ...over } },
        { t: T + 48n, a: { k: "prove", from: 5, block: "LAST_MINED", tamper: "none" } },
        { t: T + 60n, a: { k: "void", from: 5, ids: [String(c.slotAt(T + 12n + c.H) + 1n)] } },
        { t: T + 72n, a: { k: "void", from: 5, ids: [String(far)] } }, // in time: NotLate
        { t: T + 48n + 24n * HOUR, a: { k: "finalize", from: 5 } },
        { t: T + 60n + 24n * HOUR, a: { k: "claim", from: 1, id: String(far), value: "0" } },
        { t: T + 72n + 24n * HOUR, a: { k: "claim", from: 2, id: L(1n), value: "0" } }, // not a winner
      ]),
    });
  }
  {
    // winner search across an empty 65,536-slot group
    const G = 65_536n;
    const c = setup(base, { window: 20n * DAY, startSlot: 5n * G - 8000n });
    const A = 5n * G - 5n; // group 4
    const B = 6n * G + 10n; // group 6 (group 5 empty)
    const T = c.st(5n * G + 30_000n); // moment in the empty group
    out.push({
      name: "S5-search-across-empty-group", readme: [], classification: "directed (must agree)",
      expect: "with the moment inside an empty group, the search finds the slot below in group 4 and the one above in group 6",
      rec: c.rec([
        { t: c.start + 12n, a: { k: "buy", from: 1, slot: String(A), ...over } },
        { t: c.start + 24n, a: { k: "buy", from: 2, slot: String(B), ...over } },
        { t: c.start + 36n, a: { k: "buyMany", from: 3, slots: [String(5n * G - 257n), String(5n * G - 256n)], ...over } }, // a 256-slot word edge in group 4
        { t: T, a: { k: "proveNow", from: 3, raise: true } },
        { t: T + 24n * HOUR, a: { k: "finalize", from: 3 } },
        { t: T + 24n * HOUR + 12n, a: { k: "claim", from: 1, id: String(A), value: "0" } },
      ]),
    });
  }
  {
    // every ticket late: seeds come back, late money stays
    const c = setup(base);
    const T = c.start + 6n * HOUR;
    out.push({
      name: "S6-all-late-refund", readme: [], classification: "directed (must agree)",
      expect: "with every ticket bought late there's no winner; seeders get their seed back once (to any address), nothing else moves",
      rec: c.rec([
        { t: c.start + 12n, a: { k: "seed", from: 4, value: "1000000000000000" } },
        { t: "", a: up },
        { t: T, a: { k: "mine", n: 1, interval: 12 } },
        { t: T + 12n, a: { k: "buy", from: 1, slot: String(c.slotAt(T + 12n + c.H)), ...over } },
        { t: T + 24n, a: { k: "buyLater", from: 2, ...over } },
        { t: T + 36n, a: { k: "refund", from: 4, to: 5 } }, // not finalized
        { t: T + 48n, a: { k: "proveNow", from: 3, raise: false } }, // later than nothing proven yet: becomes the crossing
        { t: T + 60n, a: { k: "prove", from: 3, block: "LAST_MINED", tamper: "none" } }, // earlier: replaces it, both tickets late
        { t: T + 48n + 24n * HOUR, a: { k: "finalize", from: 3 } },
        { t: T + 60n + 24n * HOUR, a: { k: "refund", from: 4, to: 8 } }, // zero address
        { t: T + 72n + 24n * HOUR, a: { k: "refund", from: 4, to: 5 } },
        { t: T + 84n + 24n * HOUR, a: { k: "refund", from: 4, to: 5 } }, // again
        { t: T + 96n + 24n * HOUR, a: { k: "claim", from: 1, id: String(c.slotAt(T + 12n + c.H)), value: "0" } },
        { t: T + 108n + 24n * HOUR, a: { k: "void", from: 1, ids: [String(c.slotAt(T + 12n + c.H))] } },
      ]),
    });
  }
  {
    // a "not before" ticket whose purchase mines the crossing block is late; only the earlier one wins
    const c = setup(base);
    const T = c.start + 5n * HOUR;
    out.push({
      name: "S8-late-not-before-in-crossing-block", readme: [], classification: "directed (must agree)",
      expect: "a \"not before\" ticket bought in the crossing block (same timestamp as the proven block) is late and isn't counted among the winners",
      rec: c.rec([
        { t: c.start + 12n, a: { k: "buyLater", from: 1, ...over } },
        { t: "", a: up },
        { t: T, a: { k: "buyLater", from: 2, ...over } }, // this transaction mines the first qualifying block
        { t: "", a: down },
        { t: T + 12n, a: { k: "prove", from: 3, block: "PREV_TX_BLOCK", tamper: "none" } },
        { t: T + 12n + 24n * HOUR, a: { k: "finalize", from: 3 } },
        { t: T + 24n + 24n * HOUR, a: { k: "claim", from: 1, id: L(1n), value: "0" } },
        { t: T + 36n + 24n * HOUR, a: { k: "claim", from: 2, id: L(2n), value: "0" } },
      ]),
    });
  }
  return out;
}
