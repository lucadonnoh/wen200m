// Executable model of "wen 200M?" (MomentPool), written from README.md alone
// (sections Rules, Lifecycle, Trading tickets, Known limitations). It was written before
// src/MomentPool.sol was opened. Every place where the README leaves room is marked with an
// interpretation id [I#]; the list is in ../README.md.
//
// The model is a plain state machine. Each action takes a context (sender, value, block number,
// block timestamp, block gas limit) and either returns ok with the payments it makes, or the full
// list of rule violations (`errs`). When several rules are broken at once the README does not
// say which one a contract reports first, so the driver accepts any of them.

export type Addr = string; // lowercase 0x-hex

export interface Config {
  start: bigint; // price curve origin ("launch")
  basePrice: bigint; // wei at launch
  doublingPeriod: bigint; // seconds (7 days at launch)
  priceFlatAt: bigint; // price stops rising here (Jan 30, 2027)
  genesis: bigint; // timestamp of slot 0
  slotSeconds: bigint; // 12
  minHorizon: bigint; // a slot must be at least this far after the purchase (7 days)
  deadline: bigint; // Aug 31, 2027; off the slot grid
  threshold: bigint; // gas limit that counts as "200M"
  finalizeDelay: bigint; // 24h after the first proof
  noProofDelay: bigint; // NO_PROOF_DELAY = 30h
  laterBase: bigint; // LATER_BASE = 2^64
  historyWindow: bigint; // blocks a header can be proven back (EIP-2935: 8191)
}

export interface Ctx {
  sender: Addr;
  value: bigint;
  block: bigint; // number of the block the call executes in
  time: bigint; // its timestamp
  gasLimit: bigint; // its gas limit
}

export interface Header {
  number: bigint;
  timestamp: bigint;
  gasLimit: bigint;
  genuine: boolean; // keccak(rlp) equals the canonical hash of `number` (driver tampers otherwise)
}

export type Err =
  | "SalesClosed"
  | "SlotOutOfRange"
  | "SlotTaken"
  | "Underpaid"
  | "EmptyBatch"
  | "ZeroValue"
  | "AlreadyFinalized"
  | "NotFinalized"
  | "TooEarlyToFinalize"
  | "BadHeader"
  | "NotQualifying"
  | "HeaderAfterDeadline"
  | "BeforeStart"
  | "NotEarlier"
  | "FirstProofTooLate"
  | "NoCrossing"
  | "NotLate"
  | "AlreadyVoided"
  | "NotASlot"
  | "NoSuchToken"
  | "NotWinner"
  | "AlreadyClaimed"
  | "NotTicketOwner"
  | "NoSeed"
  | "ZeroAddress"
  | "HasWinners"
  | "TransferFrozen" // proof (or deadline) .. finalization
  | "TransferBlocked" // after finalization: not an unclaimed winner, or not moved by its owner
  | "NotAuthorized" // ERC-721: caller is neither owner nor approved
  | "WrongFrom" // ERC-721: from is not the owner
  | "ToZero"
  | "EthRefused" // ETH sent to approve/transfer, or plain ETH sent to the pool
  | "Overflow";

export interface Payment {
  to: Addr;
  amount: bigint;
}

export type Outcome =
  | { ok: true; pays: Payment[]; charged: bigint; minted: bigint[] }
  | { ok: false; errs: Err[] };

const ZERO = "0x0000000000000000000000000000000000000000";

const ok = (o: Partial<{ pays: Payment[]; charged: bigint; minted: bigint[] }> = {}): Outcome => ({
  ok: true,
  pays: o.pays ?? [],
  charged: o.charged ?? 0n,
  minted: o.minted ?? [],
});
const fail = (errs: Err[]): Outcome => ({ ok: false, errs });

/** README "Known limitations": "The constructor keeps configs sane: a minimum horizon of at least
 *  24h, a deadline off the slot grid (...), and at most 512 x 65,536 slots in the season".
 *  Returns the README rules a config breaks (the README lists no others). */
export function readmeConfigErrors(c: { startTime: bigint; deadline: bigint; minHorizon: bigint; genesisTime: bigint; slotSeconds: bigint }): string[] {
  const errs: string[] = [];
  if (c.minHorizon < 24n * 3600n) errs.push("horizon<24h");
  if (c.slotSeconds === 0n) return [...errs, "slotSeconds=0"];
  if ((c.deadline - c.genesisTime) % c.slotSeconds === 0n) errs.push("deadline-on-grid");
  // season = slots from the start to the last one before the deadline
  const first = (c.startTime - c.genesisTime + c.slotSeconds - 1n) / c.slotSeconds;
  const last = (c.deadline - c.genesisTime - 1n) / c.slotSeconds;
  if (last - first + 1n > 512n * 65_536n) errs.push("season>512*65536");
  return errs;
}

export class Model {
  cfg: Config;
  // ERC-721
  owner = new Map<bigint, Addr>();
  approved = new Map<bigint, Addr>();
  operators = new Map<Addr, Set<Addr>>();
  mintBlock = new Map<bigint, bigint>();
  mintTime = new Map<bigint, bigint>();
  laterCount = 0n; // "not before" tickets issued so far
  // settlement
  crossing: { block: bigint; time: bigint } | null = null;
  firstProofTime: bigint | null = null;
  finalized = false;
  moment: bigint | null = null; // set at finalize
  winners = new Set<bigint>();
  claimed = new Set<bigint>();
  voided = new Set<bigint>();
  potSnapshot: bigint | null = null; // pool balance at the first claim [I12]
  // money
  balance = 0n; // ETH the pool holds
  seeds = new Map<Addr, bigint>();

  /** v0 = the README-only interpretations as first written. v1 (default) adopts, for each point
   *  where the README is silent or ambiguous, the reading the differential test showed the
   *  contract takes ([D#] in ../README.md). Model bugs ([M#]) are fixed in both. */
  readonly readme: Set<string>;

  /** opts.readme: the [D#] points to evaluate the README-only (v0) way; "all" = model v0. */
  constructor(cfg: Config, opts: { readme?: string[] | "all" } = {}) {
    this.cfg = cfg;
    const all = ["D1", "D3", "D4", "D5", "D6", "D7", "D8", "D9", "D10", "D11", "D12", "D13"];
    this.readme = new Set(opts.readme === "all" ? all : (opts.readme ?? []));
  }

  private rd(id: string): boolean {
    return this.readme.has(id);
  }

  // ---------------------------------------------------------------- views

  /** Price at time t: doubles every period, continuously ("rising a little every block"),
   *  flat from priceFlatAt [I1]. Float on the fractional exponent; the driver compares within 1e-9. */
  price(t: bigint): bigint {
    const c = this.cfg;
    const tt = t < c.priceFlatAt ? t : c.priceFlatAt;
    const dt = tt > c.start ? tt - c.start : 0n;
    const whole = dt / c.doublingPeriod;
    const frac = Number(dt % c.doublingPeriod) / Number(c.doublingPeriod);
    return BigInt(Math.round(Number(c.basePrice) * Math.pow(2, frac))) << whole;
  }

  slotTime(slot: bigint): bigint {
    return this.cfg.genesis + slot * this.cfg.slotSeconds;
  }

  /** [I2] sales are open while nothing is proven and some slot is still in range:
   *  now + minHorizon < deadline. v1 [D1]: and not before the configured start (launch) time,
   *  which the README never mentions. */
  salesOpen(t: bigint): boolean {
    // [D9] inclusive: at now + minHorizon == deadline a "not before" ticket still fits (its guess
    // is the deadline, exactly minHorizon ahead), though no slot does
    const fits = this.rd("D9") ? t + this.cfg.minHorizon < this.cfg.deadline : t + this.cfg.minHorizon <= this.cfg.deadline;
    return this.crossing === null && !this.finalized && (this.rd("D1") || t >= this.cfg.start) && fits;
  }

  isTaken(slot: bigint): boolean {
    return this.owner.has(slot);
  }

  /** "bought at or after the proven block". [D12] the contract compares purchase timestamp with
   *  the crossing timestamp; the same thing whenever block timestamps strictly increase (mainnet). */
  isLate(id: bigint): boolean {
    if (this.crossing === null || !this.owner.has(id)) return false;
    return this.rd("D12") ? this.mintBlock.get(id)! >= this.crossing.block : this.mintTime.get(id)! >= this.crossing.time;
  }

  isSlot(id: bigint): boolean {
    return id < this.cfg.laterBase;
  }

  /** [I9] the transfer rule, for a move made by the owner itself at time t. */
  transferable(id: bigint, t: bigint): boolean {
    if (!this.owner.has(id)) return false;
    if (this.freeToMove(t)) return true;
    return this.finalized && this.winners.has(id) && !this.claimed.has(id);
  }

  /** Phase A of the transfer rule: before the first proof and before the deadline [I8]. */
  freeToMove(t: bigint): boolean {
    return !this.finalized && this.crossing === null && t < this.cfg.deadline;
  }

  isWinner(id: bigint): boolean {
    return this.finalized && this.winners.has(id);
  }

  winnerCount(): bigint {
    return BigInt(this.winners.size);
  }

  /** [I10] finalization time: 24h after the FIRST proof (an earlier header doesn't move it),
   *  or deadline + NO_PROOF_DELAY without a proof. */
  finalizeAt(): bigint {
    return this.firstProofTime !== null
      ? this.firstProofTime + this.cfg.finalizeDelay
      : this.cfg.deadline + this.cfg.noProofDelay;
  }

  /** Per-winner payout: fixed at the first claim; before it, what a claim would pay now. */
  payout(): bigint {
    if (!this.finalized || this.winners.size === 0) return 0n;
    const pot = this.potSnapshot ?? this.balance;
    return pot / BigInt(this.winners.size);
  }

  balanceOf(a: Addr): bigint {
    let n = 0n;
    for (const o of this.owner.values()) if (o === a) n++;
    return n;
  }

  isApprovedForAll(owner: Addr, op: Addr): boolean {
    return this.operators.get(owner)?.has(op) ?? false;
  }

  // ---------------------------------------------------------------- buying

  private slotErrs(slot: bigint, t: bigint): Err[] {
    // slotTime overflows uint256 for absurd slots; the contract must revert either way
    if (slot > (2n ** 256n - 1n - this.cfg.genesis) / this.cfg.slotSeconds) return ["SlotOutOfRange", "Overflow"];
    const st = this.slotTime(slot);
    // [I3] "at least 7 days after you buy": slotTime >= now + minHorizon (inclusive);
    // "before the deadline": slotTime < deadline.
    if (st < t + this.cfg.minHorizon || st >= this.cfg.deadline) return ["SlotOutOfRange"];
    return [];
  }

  private mint(id: bigint, to: Addr, block: bigint, time: bigint) {
    this.owner.set(id, to);
    this.mintBlock.set(id, block);
    this.mintTime.set(id, time);
  }

  buy(c: Ctx, slot: bigint): Outcome {
    const errs: Err[] = [];
    if (!this.salesOpen(c.time)) errs.push("SalesClosed");
    errs.push(...this.slotErrs(slot, c.time));
    if (this.owner.has(slot)) errs.push("SlotTaken");
    const p = this.price(c.time);
    if (c.value < p) errs.push("Underpaid");
    if (errs.length) return fail(errs);
    this.mint(slot, c.sender, c.block, c.time);
    this.balance += p;
    return ok({ charged: p, minted: [slot], pays: c.value > p ? [{ to: c.sender, amount: c.value - p }] : [] });
  }

  /** [I4] buyMany: owned slots (including repeats inside the batch) are skipped and not charged;
   *  any other bad slot reverts the batch; it charges price x minted. [I5] A batch that mints
   *  nothing (all taken) or is empty succeeds and refunds everything (v0; see D7). */
  buyMany(c: Ctx, slots: bigint[]): Outcome {
    const errs: Err[] = [];
    if (!this.salesOpen(c.time)) errs.push("SalesClosed");
    const fresh: bigint[] = [];
    const seen = new Set<bigint>();
    for (const s of slots) {
      // v1 [M2]: an owned slot (or a repeat) is skipped before any other check: "skips slots
      // someone already owns", even one that is now too soon
      if (this.owner.has(s) || seen.has(s)) continue;
      const e = this.slotErrs(s, c.time);
      if (e.length) {
        errs.push(...e);
        continue;
      }
      seen.add(s);
      fresh.push(s);
    }
    // v1 [D7]: an empty batch reverts, and so does one where every slot is taken (nothing to buy)
    if (!this.rd("D7") && slots.length === 0) errs.push("EmptyBatch");
    else if (!this.rd("D7") && fresh.length === 0 && errs.length === 0) errs.push("SlotTaken");
    const p = this.price(c.time);
    const cost = p * BigInt(fresh.length);
    // v1 [D4]: the value must cover every listed slot; skipped ones are refunded ("skips (and refunds)")
    if (c.value < (this.rd("D4") ? cost : p * BigInt(slots.length))) errs.push("Underpaid");
    if (errs.length) return fail([...new Set(errs)]);
    for (const s of fresh) this.mint(s, c.sender, c.block, c.time);
    this.balance += cost;
    return ok({ charged: cost, minted: fresh, pays: c.value > cost ? [{ to: c.sender, amount: c.value - cost }] : [] });
  }

  /** [I6] "not before" tickets: same window as slots (salesOpen), ids LATER_BASE + n in order [I7]. */
  buyLater(c: Ctx): Outcome {
    const errs: Err[] = [];
    if (!this.salesOpen(c.time)) errs.push("SalesClosed");
    const p = this.price(c.time);
    if (c.value < p) errs.push("Underpaid");
    if (errs.length) return fail(errs);
    const id = this.cfg.laterBase + this.laterCount + (this.rd("D3") ? 0n : 1n); // v1 [D3]: the first is LATER_BASE + 1
    this.laterCount++;
    this.mint(id, c.sender, c.block, c.time);
    this.balance += p;
    return ok({ charged: p, minted: [id], pays: c.value > p ? [{ to: c.sender, amount: c.value - p }] : [] });
  }

  /** [I11] seed: any positive amount, any time before finalization. */
  seed(c: Ctx): Outcome {
    const errs: Err[] = [];
    // v1 [D5]: a zero seed is accepted (a no-op)
    if (this.rd("D5") && c.value === 0n) errs.push("ZeroValue");
    if (this.finalized) errs.push("AlreadyFinalized");
    if (errs.length) return fail(errs);
    this.seeds.set(c.sender, (this.seeds.get(c.sender) ?? 0n) + c.value);
    this.balance += c.value;
    return ok({ charged: c.value });
  }

  // ---------------------------------------------------------------- proofs

  private proofErrs(c: Ctx, h: Header, needsWindow: boolean): Err[] {
    const errs: Err[] = [];
    if (this.finalized) errs.push("AlreadyFinalized");
    if (needsWindow) {
      const inWindow = h.number < c.block && c.block - h.number <= this.cfg.historyWindow;
      if (!h.genuine || !inWindow) errs.push("BadHeader");
    }
    if (h.gasLimit < this.cfg.threshold) errs.push("NotQualifying");
    // v1 [D8]: only blocks at or after the start count
    if (!this.rd("D8") && h.timestamp < this.cfg.start) errs.push("BeforeStart");
    // [I13] both proof paths need a block before the deadline
    if (h.timestamp >= this.cfg.deadline) errs.push("HeaderAfterDeadline");
    if (this.crossing !== null) {
      // [I14] "earlier" = lower block number; a not-earlier proof reverts. [D13] the contract
      // compares timestamps (same thing when timestamps strictly increase, as on mainnet)
      if (this.rd("D13") ? h.number >= this.crossing.block : h.timestamp >= this.crossing.time) errs.push("NotEarlier");
    } else if (c.time >= this.cfg.deadline + this.cfg.noProofDelay) {
      errs.push("FirstProofTooLate"); // [I15] inclusive
    }
    return errs;
  }

  private applyProof(c: Ctx, h: Header) {
    if (this.crossing === null) this.firstProofTime = c.time;
    this.crossing = { block: h.number, time: h.timestamp };
  }

  proveCrossing(c: Ctx, h: Header): Outcome {
    const errs = this.proofErrs(c, h, true);
    if (errs.length) return fail(errs);
    this.applyProof(c, h);
    return ok();
  }

  proveCrossingNow(c: Ctx): Outcome {
    const h: Header = { number: c.block, timestamp: c.time, gasLimit: c.gasLimit, genuine: true };
    const errs = this.proofErrs(c, h, false);
    if (errs.length) return fail(errs);
    this.applyProof(c, h);
    return ok();
  }

  /** [I16] voidLate: all-or-nothing over the given ids; each must be an existing late slot
   *  ticket not voided yet; only between a proof and finalization. */
  voidLate(c: Ctx, ids: bigint[]): Outcome {
    const errs: Err[] = [];
    if (this.crossing === null) errs.push("NoCrossing");
    if (this.finalized) errs.push("AlreadyFinalized");
    const seen = new Set<bigint>();
    for (const id of ids) {
      if (!this.rd("D6") && !this.isSlot(id)) continue; // v1 [D6]: "not before" ids are ignored, existing or not
      if (!this.owner.has(id)) errs.push("NoSuchToken");
      else if (!this.isSlot(id)) errs.push("NotASlot");
      else if (!this.isLate(id)) errs.push("NotLate");
      else if (this.rd("D10") && (this.voided.has(id) || seen.has(id))) errs.push("AlreadyVoided"); // v1 [D10]: skipped
      seen.add(id);
    }
    if (errs.length) return fail([...new Set(errs)]);
    for (const id of ids) if (this.isSlot(id)) this.voided.add(id);
    return ok();
  }

  // ---------------------------------------------------------------- settlement

  finalize(c: Ctx): Outcome {
    const errs: Err[] = [];
    if (this.finalized) errs.push("AlreadyFinalized");
    else if (c.time < this.finalizeAt()) errs.push("TooEarlyToFinalize"); // [I10] inclusive
    if (errs.length) return fail(errs);
    this.finalized = true;
    const moment = this.crossing ? (this.crossing.time < this.cfg.deadline ? this.crossing.time : this.cfg.deadline) : this.cfg.deadline;
    this.moment = moment;
    this.winners = this.computeWinners(moment);
    return ok();
  }

  /** Winner rule [I17]: the in-time slot(s) closest to the moment (two only when equally far, one
   *  on each side), unless the in-time "not before" tickets (guess = deadline) are strictly
   *  closer, in which case all of them win. A slot exactly at the moment has distance 0. */
  computeWinners(moment: bigint): Set<bigint> {
    let below: bigint | null = null;
    let above: bigint | null = null;
    const later: bigint[] = [];
    for (const id of this.owner.keys()) {
      if (this.isLate(id)) continue; // late tickets can't win (voided ones are late too)
      if (!this.isSlot(id)) {
        later.push(id);
        continue;
      }
      const st = this.slotTime(id);
      if (st <= moment) {
        if (below === null || st > this.slotTime(below)) below = id;
      } else if (above === null || st < this.slotTime(above)) above = id;
    }
    const dB = below === null ? null : moment - this.slotTime(below);
    const dA = above === null ? null : this.slotTime(above) - moment;
    let best: bigint | null = null;
    const slotWinners: bigint[] = [];
    if (dB !== null && (dA === null || dB <= dA)) {
      best = dB;
      slotWinners.push(below!);
    }
    if (dA !== null && (dB === null || dA <= dB)) {
      best = dA;
      slotWinners.push(above!);
    }
    const dL = this.cfg.deadline - moment;
    if (later.length > 0 && (best === null || dL < best)) return new Set(later);
    // [D11] equally close "not before" tickets and slot(s) all share. Unreachable on mainnet: block
    // timestamps sit on the slot grid and the deadline doesn't, so 2*moment != slotTime + deadline.
    if (!this.rd("D11") && later.length > 0 && dL === best) return new Set([...slotWinners, ...later]);
    return new Set(slotWinners);
  }

  /** [I18] claim: by the winner's current owner (not an approved operator), once; pays pot/winners
   *  with the pot fixed at the first claim [I12]. */
  claim(c: Ctx, id: bigint): Outcome {
    const errs: Err[] = [];
    if (!this.finalized) errs.push("NotFinalized");
    if (!this.owner.has(id)) errs.push("NoSuchToken");
    else {
      if (!this.winners.has(id)) errs.push("NotWinner");
      if (this.claimed.has(id)) errs.push("AlreadyClaimed");
      if (this.owner.get(id) !== c.sender) errs.push("NotTicketOwner");
    }
    if (c.value !== 0n) errs.push("EthRefused");
    if (errs.length) return fail(errs);
    if (this.potSnapshot === null) this.potSnapshot = this.balance;
    const amount = this.potSnapshot / BigInt(this.winners.size);
    this.claimed.add(id);
    this.balance -= amount;
    return ok({ pays: [{ to: c.sender, amount }] });
  }

  /** [I19] refundSeed(to): after finalization with no winner, the seeder's whole seed to `to`. */
  refundSeed(c: Ctx, to: Addr): Outcome {
    const errs: Err[] = [];
    if (!this.finalized) errs.push("NotFinalized");
    else if (this.winners.size > 0) errs.push("HasWinners");
    const s = this.seeds.get(c.sender) ?? 0n;
    if (s === 0n) errs.push("NoSeed");
    if (to === ZERO) errs.push("ZeroAddress");
    if (c.value !== 0n) errs.push("EthRefused");
    if (errs.length) return fail(errs);
    this.seeds.set(c.sender, 0n);
    this.balance -= s;
    return ok({ pays: [{ to, amount: s }] });
  }

  // ---------------------------------------------------------------- ERC-721

  /** transferFrom / safeTransferFrom by `c.sender`. ERC-721 checks plus the pool's rule [I9]. */
  transfer(c: Ctx, from: Addr, to: Addr, id: bigint): Outcome {
    const errs: Err[] = [];
    if (c.value !== 0n) errs.push("EthRefused");
    const o = this.owner.get(id);
    if (o === undefined) return fail([...errs, "NoSuchToken", "TransferBlocked"]); // v1 [M1]: a missing ticket isn't transferable either
    if (o !== from) errs.push("WrongFrom");
    if (to === ZERO) errs.push("ToZero");
    const authorized = c.sender === o || this.approved.get(id) === c.sender || this.isApprovedForAll(o, c.sender);
    if (!authorized) errs.push("NotAuthorized");
    if (!this.freeToMove(c.time)) {
      if (!this.finalized) errs.push("TransferFrozen");
      else if (!(this.winners.has(id) && !this.claimed.has(id) && c.sender === o && from === o)) errs.push("TransferBlocked"); // [M3] from must be the owner too
    }
    if (errs.length) return fail(errs);
    this.owner.set(id, to);
    this.approved.delete(id);
    return ok();
  }

  /** [I20] approvals are not moves: allowed in every phase. */
  approve(c: Ctx, spender: Addr, id: bigint): Outcome {
    const errs: Err[] = [];
    if (c.value !== 0n) errs.push("EthRefused");
    const o = this.owner.get(id);
    if (o === undefined) return fail([...errs, "NoSuchToken"]);
    if (c.sender !== o && !this.isApprovedForAll(o, c.sender)) errs.push("NotAuthorized");
    if (errs.length) return fail(errs);
    this.approved.set(id, spender);
    return ok();
  }

  setApprovalForAll(c: Ctx, op: Addr, on: boolean): Outcome {
    if (c.value !== 0n) return fail(["EthRefused"]);
    const s = this.operators.get(c.sender) ?? new Set<Addr>();
    if (on) s.add(op);
    else s.delete(op);
    this.operators.set(c.sender, s);
    return ok();
  }

  // ---------------------------------------------------------------- ETH in by other routes

  /** A plain ETH transfer to the pool: refused ("money only comes in through tickets and seed()"). */
  plainSend(_c: Ctx): Outcome {
    return fail(["EthRefused"]); // no receive/fallback: refused with or without value
  }

  /** ETH forced in (SELFDESTRUCT or a balance override): joins the balance, no bookkeeping. */
  force(amount: bigint) {
    this.balance += amount;
  }
}
