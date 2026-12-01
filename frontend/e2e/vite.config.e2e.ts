// The app's own Vite config, with two changes so an e2e run leaves the repo untouched and is
// configured only by the environment run.sh sets:
// - cacheDir in the run's temp dir (not frontend/node_modules/.vite);
// - envDir in that temp dir too, so frontend/.env.local (a developer's demo pool) is never read.
import { fileURLToPath } from "node:url";
import { defineConfig, mergeConfig } from "vite";
import base from "../vite.config";

const work = process.env.E2E_WORK;
if (!work) throw new Error("E2E_WORK is not set: start Vite through e2e/run.sh");

export default defineConfig((env) =>
  mergeConfig(base(env), {
    root: fileURLToPath(new URL("..", import.meta.url)),
    cacheDir: `${work}/vite-cache`,
    envDir: work,
    clearScreen: false,
  }),
);
