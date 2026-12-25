// Bundles the injected engine (core/inject/entry.ts, the same entry the extension uses) into
// dist/node/page-engine.js, which `performance-engine <url>` puts into the page. Part of `npm run build`.
// Usage: node scripts/build-launch.mjs [outfile]
import { build } from "esbuild";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const coreDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
await build({
  entryPoints: [resolve(coreDir, "inject/entry.ts")],
  outfile: resolve(process.argv[2] ?? resolve(coreDir, "dist/node/page-engine.js")),
  bundle: true,
  minify: true,
  format: "iife",
  target: "chrome116",
  platform: "browser",
  charset: "utf8",
  legalComments: "none",
  logLevel: "warning",
});
