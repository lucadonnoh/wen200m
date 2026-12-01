// Renders promo/index.html frame by frame (virtual clock, 30 fps, 10 s) and encodes promo.mp4 with ffmpeg.
// Usage: npx vite --port 5199 & node scripts/record-promo.mjs [out.mp4]
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "../e2e/node_modules/playwright-core/index.mjs";

const CHROME = `${process.env.HOME}/Library/Caches/ms-playwright/chromium-1243/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`;
const out = process.argv[2] ?? "promo.mp4";
const FPS = 30;
const FRAMES = 10 * FPS;
const dir = mkdtempSync(join(tmpdir(), "wen200m-promo-"));
const browser = await chromium.launch({ executablePath: CHROME });
const page = await browser.newPage({ viewport: { width: 1080, height: 1080 }, deviceScaleFactor: 2 });
page.on("pageerror", (e) => console.error("page error:", e.message));
await page.goto(process.env.PROMO_URL ?? "http://127.0.0.1:5199/promo/index.html");
await page.waitForFunction(() => "__frame" in window);
await page.evaluate(() => window.__ready);
for (let i = 0; i < FRAMES; i++) {
  await page.evaluate((n) => window.__frame(n), i);
  await page.screenshot({ path: join(dir, `${String(i).padStart(4, "0")}.png`) });
}
await browser.close();
execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-framerate", String(FPS), "-i", join(dir, "%04d.png"),
  "-vf", "scale=1080:1080:flags=lanczos", "-c:v", "libx264", "-preset", "slow", "-crf", "16", "-pix_fmt", "yuv420p",
  "-movflags", "+faststart", out], { stdio: "inherit" });
rmSync(dir, { recursive: true });
console.log(`wrote ${out}`);
