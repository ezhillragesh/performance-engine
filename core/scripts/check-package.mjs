// Verifies the npm package like a consumer would (run after `npm run build`; `npm run check:package`
// does both). Fully offline: the package has no dependencies, so the tarball is extracted directly.
//   1. `npm pack` into a temp dir: expected files only, no tests / build scripts / side-effect entries,
//      every source map self-contained (sourcesContent), no declaration maps pointing at unshipped .ts.
//   2. Node ESM import of the installed tarball, without a DOM: exports exist, importing defines no
//      globals and schedules nothing, initPerfEngine / analysis / the a11y audit do not throw.
//   3. tsc on a consumer file (skipLibCheck: false) with moduleResolution bundler, node16 and nodenext.
//   4. esbuild browser bundles: tree-shaking keeps the a11y audit and the React hook out unless used,
//      `performance-engine/auto` is there in development and empty under the `production` condition,
//      and no bundle reaches Node code.
//   5. The CLI from the tarball: --version, --help, `report` without a page, both MCP eras. PACKAGE_NODE=<path>
//      runs this part with another Node (CI: the oldest supported one).
// Usage: cd core && npm run check:package   (KEEP_TMP=1 keeps the temp project for inspection)
import { build } from "esbuild";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const coreDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(coreDir, "package.json"), "utf8"));
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const failures = [];
const check = (ok, message) => {
  if (!ok) failures.push(message);
  console.log(`${ok ? "  ok  " : "  FAIL"} ${message}`);
};

if (!existsSync(join(coreDir, "dist", "index.js"))) {
  console.error("dist/ is missing: run `npm run build` first (or `npm run check:package`).");
  process.exit(1);
}

const work = mkdtempSync(join(tmpdir(), "perf-engine-pack-"));
try {
  // ── 1. tarball contents ──────────────────────────────────────────────
  console.log("\n[1] npm pack");
  const packed = JSON.parse(
    execFileSync(npm, ["pack", "--ignore-scripts", "--json", "--pack-destination", work], { cwd: coreDir, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }),
  )[0];
  const files = packed.files.map((f) => f.path);
  console.log(`       ${packed.filename}: ${files.length} files, ${(packed.size / 1024).toFixed(1)} kB packed, ${(packed.unpackedSize / 1024).toFixed(1)} kB unpacked`);
  for (const required of ["package.json", "README.md", "LICENSE", "dist/index.js", "dist/index.d.ts", "dist/THIRD_PARTY_NOTICES.md", "dist/auto.js", "dist/auto.noop.js", "dist/auto.d.ts", "dist/node/cli.js", "dist/node/page-engine.js", "llms.txt"]) {
    check(files.includes(required), `ships ${required}`);
  }
  const forbidden = files.filter((f) => /(^|\/)(tests?|bench|inject|scripts|__tests__)\//.test(f) || /\.(test|bench)\.|(^|\/)browser\.(js|d\.ts)$|\.ts$(?<!\.d\.ts)|\.d\.ts\.map$|\.tgz$/.test(f));
  check(forbidden.length === 0, `no tests, scripts, injected entries, TS sources or declaration maps${forbidden.length ? `: ${forbidden.slice(0, 5).join(", ")}` : ""}`);
  check(files.every((f) => ["package.json", "README.md", "LICENSE", "llms.txt"].includes(f) || f.startsWith("dist/")), "only dist/, README.md, LICENSE, llms.txt, package.json");
  check(pkg.dependencies === undefined && pkg.peerDependencies === undefined && pkg.optionalDependencies === undefined, "no runtime dependencies");

  const consumer = join(work, "consumer");
  const installDir = join(consumer, "node_modules", pkg.name);
  mkdirSync(join(consumer, "node_modules"), { recursive: true });
  execFileSync("tar", ["-xzf", join(work, packed.filename), "-C", join(consumer, "node_modules")]);
  renameSync(join(consumer, "node_modules", "package"), installDir);

  let dangling = 0;
  let maps = 0;
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (name.endsWith(".map")) {
        maps += 1;
        const map = JSON.parse(readFileSync(path, "utf8"));
        const inline = Array.isArray(map.sourcesContent) && map.sourcesContent.length === map.sources.length && map.sourcesContent.every((s) => typeof s === "string");
        if (!inline) dangling += 1;
      } else if (name.endsWith(".js")) {
        const js = readFileSync(path, "utf8");
        // Only the CLI may import, and only Node's own modules.
        const nodeOnly = path.startsWith(join(installDir, "dist", "node"));
        const bare = [...js.matchAll(/\bfrom\s+["']([^"']+)["']/g)].map((m) => m[1]).filter((spec) => !spec.startsWith(".") && !(nodeOnly && spec.startsWith("node:")));
        const extensionless = [...js.matchAll(/\bfrom\s+["'](\.[^"']*)["']/g)].map((m) => m[1]).filter((spec) => !spec.endsWith(".js"));
        if (bare.length || extensionless.length) failures.push(`${path}: bare or extensionless import ${[...bare, ...extensionless].join(", ")}`);
      }
    }
  };
  walk(join(installDir, "dist"));
  check(dangling === 0, `${maps} source maps embed their sources (no dangling references)`);
  check(!failures.some((f) => f.includes("bare or extensionless")), "dist imports are relative with explicit .js suffixes (Node ESM), plus node: modules in dist/node");

  // ── 2. Node ESM import without a DOM ────────────────────────────────
  console.log("\n[2] Node ESM import (no DOM)");
  writeFileSync(join(consumer, "package.json"), JSON.stringify({ name: "consumer", private: true, type: "module" }));
  writeFileSync(
    join(consumer, "node-smoke.mjs"),
    `const before = new Set(Object.getOwnPropertyNames(globalThis));
const pe = await import(${JSON.stringify(pkg.name)});
const added = Object.getOwnPropertyNames(globalThis).filter((k) => !before.has(k));
const expected = ["initPerfEngine", "instrumentReact", "analyzeEvents", "buildAnalysisContext", "computeSummary", "buildTraceSummaries",
  "evaluateBudgets", "DEFAULT_BUDGETS", "defaultRules", "explainInsight", "trackRender", "createProfilerOnRender", "runInTrace", "runDetached",
  "startAction", "trackAction", "startWebVitalsTracking", "rateWebVital", "WEB_VITAL_THRESHOLDS", "runA11yAudit", "mergeA11yReports",
  "UNIFIED_RULES", "ENGINE_VERSION", "PROTOCOL_VERSION", "createReport", "formatReport", "REPORT_VERSION"];
const missing = expected.filter((name) => !(name in pe));
const session = pe.initPerfEngine();
const snapshot = session.getSnapshot();
JSON.stringify(snapshot);
await import(${JSON.stringify(`${pkg.name}/auto`)}); // SSR: does nothing
const result = {
  report: pe.formatReport(session.getReport()),
  added, missing, version: pe.ENGINE_VERSION, sampled: session.sampled, vitalsLcp: snapshot.vitals.lcp,
  insights: pe.analyzeEvents([]).length, a11yError: pe.runA11yAudit().error ?? null,
  action: pe.trackAction("smoke", () => "ran"),
};
session.stop();
const leftovers = Object.getOwnPropertyNames(globalThis).filter((k) => !before.has(k));
result.leftovers = leftovers;
console.log(JSON.stringify(result));
`,
  );
  const started = Date.now();
  const smoke = JSON.parse(execFileSync(process.execPath, ["node-smoke.mjs"], { cwd: consumer, encoding: "utf8", timeout: 20_000 }).trim());
  check(smoke.missing.length === 0, `exports present${smoke.missing.length ? ` (missing: ${smoke.missing.join(", ")})` : ""}`);
  check(smoke.added.length === 0, `import defines no globals${smoke.added.length ? ` (added: ${smoke.added.join(", ")})` : ""}`);
  check(smoke.version === pkg.version, `ENGINE_VERSION ${smoke.version} = package version ${pkg.version}`);
  check(smoke.sampled === true && smoke.vitalsLcp === null && smoke.insights === 0 && smoke.action === "ran", "initPerfEngine / analyzeEvents / trackAction work in Node (SSR)");
  check(/NOTHING MEASURED YET/.test(smoke.report), "getReport() / formatReport() work in Node and do not call an idle session healthy");
  check(typeof smoke.a11yError === "string", `runA11yAudit() without a DOM reports instead of throwing ("${smoke.a11yError}")`);
  check(smoke.leftovers.length === 0, `stop() leaves no globals behind${smoke.leftovers.length ? ` (${smoke.leftovers.join(", ")})` : ""}`);
  check(Date.now() - started < 15_000, "the process exits on its own (no timers keep Node alive)");

  // ── 3. TypeScript consumers ─────────────────────────────────────────
  console.log("\n[3] TypeScript consumer (skipLibCheck: false)");
  writeFileSync(
    join(consumer, "consumer.ts"),
    `import {
  initPerfEngine, instrumentReact, analyzeEvents, trackAction, startAction, rateWebVital, runA11yAudit, DEFAULT_BUDGETS,
  type PerfEngineConfig, type PerfEngineSession, type Insight, type TrackedEvent, type WebVitals, type AnalysisRule,
  type PerfSnapshot, type A11yReport, type ActionHandle, type TraceSummary, formatReport, type PerfReport, type PerfFinding,
} from ${JSON.stringify(pkg.name)};
import ${JSON.stringify(`${pkg.name}/auto`)};

const rule: AnalysisRule = { name: "custom", run: () => [] };
const config: PerfEngineConfig = { sampleRate: 0.5, budgets: { interactionLatencyMs: 150 }, customRules: [rule], agent: { url: "http://127.0.0.1:4777" }, onInsights: (list: Insight[]) => void list };
const stopReact: () => void = instrumentReact({ ignore: [/^Styled/] });
const session: PerfEngineSession = initPerfEngine(config);
const vitals: WebVitals = session.getWebVitals();
const rating: "good" | "needs-improvement" | "poor" | null = rateWebVital("inp", vitals.inp);
const snapshot: PerfSnapshot = session.getSnapshot({ maxEvents: 100 });
const traces: TraceSummary[] = snapshot.traces;
const events: TrackedEvent[] = snapshot.events;
const insights: Insight[] = analyzeEvents(events, { budgets: DEFAULT_BUDGETS });
const handle: ActionHandle = startAction("checkout");
const answer: Promise<number> = trackAction("save", async () => 42);
const report: A11yReport = runA11yAudit(null, { include: "errors" });
const perfReport: PerfReport = session.getReport({ limit: 5, minSeverity: "medium" });
const findings: PerfFinding[] = perfReport.findings;
const markdown: string = formatReport(perfReport);
handle.end();
stopReact();
session.stop();
export { rating, traces, insights, answer, report, findings, markdown };
`,
  );
  const tsc = join(coreDir, "node_modules", "typescript", "bin", "tsc");
  const base = { strict: true, noEmit: true, skipLibCheck: false, target: "ES2020", lib: ["ES2021", "DOM", "DOM.Iterable"], types: [] };
  for (const [label, options] of [
    ["bundler", { module: "ESNext", moduleResolution: "Bundler" }],
    ["node16", { module: "Node16", moduleResolution: "Node16" }],
    ["nodenext", { module: "NodeNext", moduleResolution: "NodeNext" }],
  ]) {
    writeFileSync(join(consumer, `tsconfig.${label}.json`), JSON.stringify({ compilerOptions: { ...base, ...options }, files: ["consumer.ts"] }));
    let output = "";
    try {
      execFileSync(process.execPath, [tsc, "-p", `tsconfig.${label}.json`], { cwd: consumer, encoding: "utf8", stdio: "pipe" });
    } catch (error) {
      output = `${error.stdout ?? ""}${error.stderr ?? ""}`.trim();
    }
    check(output === "", `typechecks with moduleResolution ${label}${output ? `\n${output.split("\n").slice(0, 8).join("\n")}` : ""}`);
  }

  // ── 4. tree-shaking ─────────────────────────────────────────────────
  console.log("\n[4] esbuild browser bundles (minified)");
  const bundle = async (name, source, conditions = []) => {
    const entry = join(consumer, `${name}.entry.js`);
    writeFileSync(entry, source);
    const result = await build({ entryPoints: [entry], bundle: true, minify: true, format: "esm", platform: "browser", target: "es2020", conditions, write: false, metafile: true, logLevel: "silent" });
    const nodeCode = Object.keys(result.metafile.inputs).filter((path) => path.includes("dist/node/"));
    check(!result.outputFiles[0].text.includes("node:") && nodeCode.length === 0, `${name}: no Node code`);
    const code = result.outputFiles[0].text;
    console.log(`       ${name.padEnd(10)} ${(code.length / 1024).toFixed(1).padStart(6)} kB min, ${(gzipSync(code).length / 1024).toFixed(1).padStart(5)} kB gzip`);
    return code;
  };
  const a11yMarker = "data-perf-intel-a11y";
  const hookMarker = "__REACT_DEVTOOLS_GLOBAL_HOOK__";
  const analyzer = await bundle("analyzer", `import { analyzeEvents } from ${JSON.stringify(pkg.name)};\nexport const run = (events) => analyzeEvents(events);\n`);
  check(!analyzer.includes(a11yMarker) && !analyzer.includes(hookMarker) && !analyzer.includes("PerformanceObserver"), "analyzeEvents alone: no a11y audit, no React hook, no trackers");
  const engine = await bundle("engine", `import { initPerfEngine, instrumentReact } from ${JSON.stringify(pkg.name)};\ninstrumentReact();\nexport const session = initPerfEngine();\n`);
  check(!engine.includes(a11yMarker), "initPerfEngine + instrumentReact: no a11y audit");
  check(engine.includes(hookMarker), "instrumentReact is included when used");
  const a11y = await bundle("a11y", `import { runA11yAudit } from ${JSON.stringify(pkg.name)};\nexport const audit = () => runA11yAudit();\n`);
  check(a11y.includes(a11yMarker) && !a11y.includes(hookMarker), "runA11yAudit alone: the audit, without the engine's React hook");
  const empty = await bundle("import", `import ${JSON.stringify(pkg.name)};\n`);
  check(empty.trim().length === 0, "a bare side-effect import bundles to nothing (sideEffects lists only auto.js)");
  const report = await bundle("report", `import { createReport, formatReport } from ${JSON.stringify(pkg.name)};\nexport const run = (snapshot) => formatReport(createReport(snapshot));\n`);
  check(!report.includes(a11yMarker) && !report.includes(hookMarker) && !report.includes("PerformanceObserver"), "createReport + formatReport alone: no audit, no React hook, no trackers");
  const autoImport = `import ${JSON.stringify(`${pkg.name}/auto`)};\n`;
  const auto = await bundle("auto dev", autoImport, ["development"]);
  check(auto.includes(hookMarker) && auto.includes("/v1/report") && !auto.includes(a11yMarker), "performance-engine/auto: the engine in development, without the a11y audit");
  const autoProd = await bundle("auto prod", autoImport, ["production"]);
  check(autoProd.trim().length === 0, "performance-engine/auto: empty under the production condition");

  // ── 5. CLI ──────────────────────────────────────────────────────────
  const node = process.env.PACKAGE_NODE || process.execPath;
  console.log(`\n[5] CLI from the tarball (Node ${execFileSync(node, ["--version"], { encoding: "utf8" }).trim()})`);
  const bin = join(installDir, JSON.parse(readFileSync(join(installDir, "package.json"), "utf8")).bin[pkg.name]);
  check(readFileSync(bin, "utf8").startsWith("#!/usr/bin/env node\n"), "the bin has a Node shebang");
  const cli = (args, input = "") => spawnSync(node, [bin, ...args], { cwd: consumer, input, encoding: "utf8", timeout: 20_000 });
  const probe = createServer();
  await new Promise((done) => probe.listen(0, "127.0.0.1", done));
  const port = String(probe.address().port);
  await new Promise((done) => probe.close(done));
  check(cli(["--version"]).stdout.trim() === pkg.version, `--version prints ${pkg.version}`);
  check(cli(["--help"]).stdout.includes("performance-engine report"), "--help prints usage");
  check(cli(["--help"]).stdout.includes("performance-engine <url>"), "--help explains <url>");
  const pageEngine = readFileSync(join(dirname(bin), "page-engine.js"), "utf8");
  check(pageEngine.includes(hookMarker) && !pageEngine.includes(a11yMarker) && !/^\s*(import|export)\b/m.test(pageEngine), "page-engine.js is one classic script, without the a11y audit");
  const noBrowser = cli(["http://localhost:1/", "--chrome", join(consumer, "no-such-browser")]);
  check(noBrowser.status === 3 && noBrowser.stdout === "" && noBrowser.stderr.includes("--chrome"), "<url> without a browser: exit code 3 and a reason on stderr");
  const notHttp = cli(["file:///etc/hosts"]);
  check(notHttp.status === 1 && notHttp.stderr.includes("http://"), "<url> refuses anything but http(s)");
  const nothing = cli(["report", "--wait", "0", "--port", port]);
  check(nothing.status === 2 && nothing.stdout === "" && nothing.stderr.includes("performance-engine/auto"), "report without a page: exit code 2 and setup help on stderr");
  const meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} };
  const lines = [
    { id: 1, method: "server/discover", params: { _meta: meta } },
    { id: 2, method: "tools/list", params: { _meta: meta } },
    { id: 3, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "check", version: "1" } } },
    { id: 4, method: "tools/list" },
  ];
  const mcp = cli(["mcp", "--port", port], lines.map((line) => `${JSON.stringify({ jsonrpc: "2.0", ...line })}\n`).join(""));
  const answers = new Map(mcp.stdout.trim().split("\n").map((line) => JSON.parse(line)).map((m) => [m.id, m.result]));
  check(mcp.status === 0 && answers.size === lines.length, "mcp answers every request, writes only JSON-RPC and exits at the end of stdin");
  check(answers.get(1)?.supportedVersions?.includes("2026-07-28") && answers.get(2)?.tools?.length === 2, "mcp serves the current revision");
  check(answers.get(3)?.protocolVersion === "2025-06-18" && answers.get(4)?.tools?.length === 2, "mcp serves clients that start with initialize");
} finally {
  if (process.env.KEEP_TMP) console.log(`\nkept ${work}`);
  else rmSync(work, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error(`\n${failures.length} package check(s) failed.`);
  process.exit(1);
}
console.log("\nPackage checks passed.");
