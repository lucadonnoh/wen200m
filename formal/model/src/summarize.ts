// Merges summary-*.json files of one results directory: totals and discrepancy kinds.
//   tsx src/summarize.ts --out results/v1
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const argv = process.argv.slice(2);
const i = argv.indexOf("--out");
const dir = i >= 0 ? argv[i + 1] : "results";
const files = readdirSync(dir).filter((f) => /^summary-\d+\.json$/.test(f));
const tot: any = { games: 0, steps: 0, txs: 0, reverts: 0, clean: 0, seconds: 0, actions: {}, outcomes: {}, discrepancies: {} as Record<string, any> };
for (const f of files) {
  const s = JSON.parse(readFileSync(join(dir, f), "utf8"));
  for (const k of ["games", "steps", "txs", "reverts", "clean"]) tot[k] += s[k];
  tot.seconds = Math.max(tot.seconds, s.seconds);
  for (const [k, v] of Object.entries(s.actions)) tot.actions[k] = (tot.actions[k] ?? 0) + (v as number);
  for (const [k, v] of Object.entries(s.outcomes)) tot.outcomes[k] = (tot.outcomes[k] ?? 0) + (v as number);
  for (const d of s.discrepancies) {
    const e = (tot.discrepancies[d.kind] ??= { count: 0, games: [], example: d.example });
    e.count += d.count;
    e.games.push(...d.games);
  }
}
writeFileSync(join(dir, "summary.json"), JSON.stringify(tot, null, 1));
console.log(`${files.length} worker summaries in ${dir}: ${tot.games} games, ${tot.steps} steps, ${tot.txs} txs (${tot.reverts} reverted), ${tot.clean} clean, ${tot.seconds}s`);
console.log("actions:", JSON.stringify(tot.actions));
console.log("outcomes:", JSON.stringify(tot.outcomes));
for (const [k, e] of Object.entries(tot.discrepancies).sort((a: any, b: any) => b[1].count - a[1].count) as any)
  console.log(`  ${e.count}× ${k} (seeds ${e.games.slice(0, 6).join(",")}): ${e.example.detail}`);
