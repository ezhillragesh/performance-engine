// Runs `performance-engine <url>` with a real installed browser, from the packed tarball, against a page
// that does not include performance-engine: headless and in a visible window, then checks that no process
// and no profile folder is left. Not part of CI: it needs a browser and a screen, and it opens windows.
// Usage: cd core && npm run build && node scripts/check-launch.mjs [--headless-only] [--chrome <path>]
//        PACKAGE_NODE=<path> runs the CLI with another Node.
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const coreDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const node = process.env.PACKAGE_NODE || process.execPath;
const args = process.argv.slice(2);
const chrome = args.includes("--chrome") ? ["--chrome", args[args.indexOf("--chrome") + 1]] : [];
let failed = 0;
const check = (ok, message) => {
  if (!ok) failed += 1;
  console.log(`${ok ? "  ok  " : "  FAIL"} ${message}`);
};

// The page clicks its own button 1.2 s after loading, so nobody has to.
const busy = "const t = performance.now(); while (performance.now() - t < 300);";
const click = "setTimeout(() => document.querySelector('button').click(), 1200);";
const button = "<!doctype html><title>check</title><button id=go>Go</button><p></p>";
const PAGES = {
  "/slow": `${button}<script>go.onclick = async () => { await fetch("/api/slow"); ${busy} document.querySelector("p").textContent = "done"; }; ${click}</script>`,
  "/stuck": `${button}<script>go.onclick = () => fetch("/api/never"); ${click}</script>`,
  "/frozen": `${button}<script>setTimeout(() => { for (;;); }, 2500); ${click}</script>`,
};
const server = createServer((req, res) => {
  if (req.url === "/api/never") return;
  if (req.url === "/api/slow") return void setTimeout(() => res.end("{}"), 700);
  res.setHeader("content-type", "text/html");
  // A strict policy must not keep the engine out.
  res.setHeader("content-security-policy", "default-src 'none'; connect-src 'self'; script-src 'unsafe-inline'");
  res.end(PAGES[req.url] ?? "");
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const site = `http://127.0.0.1:${server.address().port}`;

const work = mkdtempSync(join(tmpdir(), "pe-check-launch-"));
try {
  const [packed] = JSON.parse(
    execFileSync("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", work], { cwd: coreDir, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }),
  );
  writeFileSync(join(work, "package.json"), '{"private":true}');
  execFileSync("npm", ["install", "--offline", "--no-audit", "--no-fund", join(work, packed.filename)], { cwd: work, stdio: "ignore" });
  const bin = join(work, "node_modules", "performance-engine", "dist", "node", "cli.js");
  const temp = join(work, "tmp");
  mkdirSync(temp);

  const run = (path, ...options) =>
    new Promise((done) => {
      const child = spawn(node, [bin, site + path, "--json", ...options, ...chrome], { env: { ...process.env, TMPDIR: temp }, stdio: ["pipe", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (c) => (stdout += c));
      child.stderr.on("data", (c) => (stderr += c));
      child.on("close", (code) => {
        const processes = spawnedFrom(temp);
        const folders = readdirSync(temp).filter((name) => name.startsWith("performance-engine-"));
        check(processes === 0 && folders.length === 0, "leaves no process and no profile");
        done({ code, stderr, report: stdout ? JSON.parse(stdout) : null });
      });
    });

  console.log(`Node ${execFileSync(node, ["--version"], { encoding: "utf8" }).trim()}`);
  for (const mode of args.includes("--headless-only") ? [["--headless"]] : [["--headless"], []]) {
    console.log(mode.length ? "headless" : "visible window");
    const slow = await run("/slow", "--wait", "5", ...mode);
    if (!slow.report) console.log(slow.stderr);
    check(slow.code === 0 && slow.report?.totals.interactions >= 1 && slow.report.totals.requests >= 1, "records the click and its request");
    check(slow.report?.findings.some((f) => f.trigger === "click button#go"), "has a finding triggered by the click");
    const stuck = await run("/stuck", "--wait", "4", ...mode);
    check(stuck.code === 4 && stuck.report?.score === null && stuck.report.pending.length === 1, "an open request: exit code 4, no score");
    const frozen = await run("/frozen", "--wait", "6", ...mode);
    check(frozen.code === 0 && frozen.report?.score === null && /still busy/.test(frozen.report.notes[0]), "a frozen page: no score, and the notes say so");
  }
} finally {
  server.closeAllConnections();
  server.close();
  rmSync(work, { recursive: true, force: true });
}
console.log(failed ? `\n${failed} check(s) failed.` : "\nLaunch checks passed.");
process.exitCode = failed ? 1 : 0;

function spawnedFrom(folder) {
  if (process.platform === "win32") return 0; // not checked there
  const list = execFileSync("ps", ["-axww", "-o", "args="], { encoding: "utf8" });
  return list.split("\n").filter((line) => line.includes(`--user-data-dir=${folder}`)).length;
}
