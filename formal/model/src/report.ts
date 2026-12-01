// Prints the README's coverage and results tables from the summary files in results/.
//   tsx src/report.ts
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const R = join(import.meta.dirname, "..", "results");
const load = (dir: string) => {
  const f = join(R, dir, "summary.json");
  if (existsSync(f)) return JSON.parse(readFileSync(f, "utf8"));
  const parts = existsSync(join(R, dir)) ? readdirSync(join(R, dir)).filter((x) => /^summary-\d+\.json$/.test(x)) : [];
  if (parts.length === 1) {
    const s = JSON.parse(readFileSync(join(R, dir, parts[0]), "utf8"));
    s.discrepancies = Object.fromEntries(s.discrepancies.map((d: any) => [d.kind, d]));
    return s;
  }
  return null;
};

const runs: [string, string, string][] = [
  ["v0b", "model v0 (README only)", "random, normal"],
  ["v1", "model v1 (first revision)", "random, normal"],
  ["v2", "final model", "random, normal"],
  ["dense", "final model", "random, dense"],
];
const n = (x: number) => x.toLocaleString("en-US");
console.log("| run | model | games | steps | transactions (reverted) | games without discrepancy |");
console.log("|---|---|---|---|---|---|");
// the first v0 run (seeds 1-280) died with its node before writing a summary: counted from its saved games
const v0files = existsSync(join(R, "v0")) ? readdirSync(join(R, "v0")).filter((f) => f.startsWith("game-")) : [];
if (v0files.length) {
  let steps = 0;
  for (const f of v0files) steps += JSON.parse(readFileSync(join(R, "v0", f), "utf8")).steps.length;
  console.log(`| v0 | model v0 (README only) | 280 | ≥ ${n(steps)} | — | ${280 - v0files.length} |`);
}
const tot = { games: 0, steps: 0, txs: 0 };
for (const [dir, model, gen] of runs) {
  const s = load(dir);
  if (!s) continue;
  tot.games += s.games;
  tot.steps += s.steps;
  tot.txs += s.txs;
  console.log(`| ${dir} (${gen}) | ${model} | ${n(s.games)} | ${n(s.steps)} | ${n(s.txs)} (${n(s.reverts)}) | ${n(s.clean)} |`);
}
console.log(`\nTotal (summaries): ${n(tot.games)} games, ${n(tot.steps)} steps, ${n(tot.txs)} transactions.\n`);

for (const dir of ["v2", "dense"]) {
  const s = load(dir);
  if (!s) continue;
  const a = s.actions as Record<string, number>;
  const ok = Object.entries(a).filter(([k]) => k.startsWith("ok:")).sort((x, y) => y[1] - x[1]).map(([k, v]) => `${k.slice(3)} ${n(v)}`).join(", ");
  const rev = Object.entries(a).filter(([k]) => k.startsWith("rev:")).sort((x, y) => y[1] - x[1]).map(([k, v]) => `${k.slice(4)} ${n(v)}`).join(", ");
  console.log(`**${dir}** outcomes: ${Object.entries(s.outcomes).map(([k, v]) => `${k} ${n(v as number)}`).join(", ")}\n`);
  console.log(`successful calls: ${ok}\n`);
  console.log(`reverts (action:error): ${rev}\n`);
  const d = Object.entries(s.discrepancies ?? {}) as [string, any][];
  console.log(d.length ? d.map(([k, e]) => `- ${e.count}× ${k} (seeds ${e.games.slice(0, 5).join(", ")}): ${e.example.detail}`).join("\n") : "no discrepancy");
  console.log();
}
for (const dir of ["v0b", "v1"]) {
  const s = load(dir);
  if (!s) continue;
  console.log(`**${dir}** discrepancies:`);
  for (const [k, e] of Object.entries(s.discrepancies ?? {}) as [string, any][]) console.log(`- ${e.count}× ${k} (e.g. seed ${e.example.seed}): ${e.example.detail}`);
  console.log();
}

// Which of the contract's errors did the random games trigger?
{
  const abi = JSON.parse(readFileSync(join(import.meta.dirname, "..", ".build", "out", "MomentPool.sol", "MomentPool.json"), "utf8")).abi;
  const all = abi.filter((x: any) => x.type === "error").map((x: any) => x.name as string);
  const hit = new Map<string, number>();
  for (const dir of ["v1", "v2", "dense"]) {
    const s = load(dir);
    if (!s) continue;
    for (const [k, v] of Object.entries(s.actions as Record<string, number>)) {
      if (!k.startsWith("rev:")) continue;
      const e = k.split(":").pop()!;
      hit.set(e, (hit.get(e) ?? 0) + v);
    }
  }
  console.log(`errors triggered by random games: ${[...hit.entries()].sort((a, b) => b[1] - a[1]).map(([e, v]) => `${e} ${n(v)}`).join(", ")}\n`);
  console.log(`contract errors never triggered: ${all.filter((e: string) => !hit.has(e)).join(", ")}\n`);
}
