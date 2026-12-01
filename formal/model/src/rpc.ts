// Minimal JSON-RPC client with batching (one HTTP round trip for many reads).

export type RpcReq = [method: string, params: unknown[]];
export type RpcRes = { result?: any; error?: { code: number; message: string; data?: any } };

export class Rpc {
  private id = 0;
  constructor(readonly url: string) {}

  async batch(reqs: RpcReq[]): Promise<RpcRes[]> {
    if (reqs.length === 0) return [];
    const body = reqs.map(([method, params]) => ({ jsonrpc: "2.0", id: ++this.id, method, params }));
    const res = await fetch(this.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const json = (await res.json()) as any[];
    const byId = new Map<number, RpcRes>(json.map((r) => [r.id, r]));
    return body.map((b) => byId.get(b.id)!);
  }

  async call(method: string, ...params: unknown[]): Promise<any> {
    const [r] = await this.batch([[method, params]]);
    if (r.error) throw new Error(`${method}: ${r.error.message}`);
    return r.result;
  }
}

/** sfc32: small, fast, seedable PRNG. */
export class Rng {
  private a: number;
  private b: number;
  private c: number;
  private d: number;
  constructor(seed: number) {
    this.a = 0x9e3779b9;
    this.b = 0x243f6a88;
    this.c = 0xb7e15162;
    this.d = seed >>> 0;
    for (let i = 0; i < 16; i++) this.next();
  }
  next(): number {
    this.a >>>= 0; this.b >>>= 0; this.c >>>= 0; this.d >>>= 0;
    let t = (this.a + this.b) | 0;
    this.a = this.b ^ (this.b >>> 9);
    this.b = (this.c + (this.c << 3)) | 0;
    this.c = (this.c << 21) | (this.c >>> 11);
    this.d = (this.d + 1) | 0;
    t = (t + this.d) | 0;
    this.c = (this.c + t) | 0;
    return (t >>> 0) / 4294967296;
  }
  int(lo: number, hi: number): number {
    return lo + Math.floor(this.next() * (hi - lo + 1));
  }
  big(lo: bigint, hi: bigint): bigint {
    if (hi <= lo) return lo;
    const span = hi - lo + 1n;
    // 53 bits of randomness, enough for our ranges
    const r = BigInt(Math.floor(this.next() * 2 ** 26)) * 2n ** 27n + BigInt(Math.floor(this.next() * 2 ** 27));
    return lo + (r % span);
  }
  chance(p: number): boolean {
    return this.next() < p;
  }
  pick<T>(xs: readonly T[]): T {
    return xs[Math.floor(this.next() * xs.length)];
  }
  weighted<T extends string>(w: Partial<Record<T, number>>): T {
    const entries = Object.entries(w).filter(([, v]) => (v as number) > 0) as [T, number][];
    const total = entries.reduce((s, [, v]) => s + v, 0);
    let r = this.next() * total;
    for (const [k, v] of entries) {
      r -= v;
      if (r < 0) return k;
    }
    return entries[entries.length - 1][0];
  }
}
