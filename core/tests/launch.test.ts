// `performance-engine <url>`. The compiled CLI runs against a fake browser that speaks the DevTools
// pipe, so no Chrome is needed. Runs with a real browser: see scripts/check-launch.mjs.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { chromeArgs, chromeCandidates, findChrome } from "../node/launchChrome.js";

describe("finding an installed browser", () => {
  // Linux and Windows are covered by these tests only; the command itself was run on macOS.
  it("macOS: Chrome, Chromium, Edge, system before user applications", () => {
    const paths = chromeCandidates({ platform: "darwin", env: {}, home: "/Users/me" });
    expect(paths.slice(0, 2)).toEqual([
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Users/me/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    ]);
    expect(paths[paths.length - 1]).toBe("/Users/me/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge");
  });

  it("Linux: every absolute PATH folder, never a relative one", () => {
    const machine = { platform: "linux" as const, env: { PATH: "/usr/local/bin::.:bin:/usr/bin" }, home: "/home/me" };
    const paths = chromeCandidates(machine);
    expect(paths.slice(0, 4)).toEqual(["/usr/local/bin/google-chrome-stable", "/usr/bin/google-chrome-stable", "/usr/local/bin/google-chrome", "/usr/bin/google-chrome"]);
    expect(paths.every((path) => path.startsWith("/usr/"))).toBe(true);
    expect(findChrome(machine, (path) => path === "/usr/bin/chromium")).toBe("/usr/bin/chromium");
    expect(findChrome(machine, () => false)).toBeNull();
    expect(chromeCandidates({ platform: "linux", env: {}, home: "/" })).toEqual([]);
  });

  it("Windows: Program Files, Program Files (x86) and the user's own folder", () => {
    const env = { PROGRAMFILES: "C:\\Program Files", "PROGRAMFILES(X86)": "C:\\Program Files (x86)", LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" };
    const paths = chromeCandidates({ platform: "win32", env, home: "C:\\Users\\me" });
    expect(paths.slice(0, 3)).toEqual([
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Users\\me\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe",
    ]);
    expect(paths).toContain("C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe");
    expect(chromeCandidates({ platform: "win32", env: {}, home: "C:\\Users\\me" })).toEqual([]);
  });

  it("uses a pipe and the temporary profile, and never weakens the browser", () => {
    for (const headless of [true, false]) {
      const args = chromeArgs("/tmp/p", headless);
      expect(args).toContain("--remote-debugging-pipe");
      expect(args).toContain("--user-data-dir=/tmp/p");
      expect(args.some((arg) => arg.startsWith("--headless"))).toBe(headless);
      expect(args.join(" ")).not.toMatch(/sandbox|web-security|remote-debugging-port|certificate|site-isolation|allow-origins/);
    }
  });
});

// ── the command ──────────────────────────────────────────────────────

const CORE = resolve(import.meta.dirname, "..");
const SITE = "http://localhost:5173";
let dir: string;
let cli: string;
let browser: string;
const running = new Set<ChildProcess>();

/** The path of the address chooses what the fake page does. Reports change on the nth read. */
const FAKE_BROWSER = `#!${process.execPath}
const fs = require("node:fs");
const { join } = require("node:path");
const profile = process.argv.find((a) => a.startsWith("--user-data-dir=")).slice(16);
fs.writeFileSync(process.env.FAKE_LOG, JSON.stringify({ pid: process.pid, args: process.argv.slice(2), profile }));
const mode = process.env.FAKE_MODE;
if (mode === "dies") { console.error("cannot open display"); process.exit(1); }
if (mode !== "elsewhere") fs.writeFileSync(join(profile, "Local State"), "{}");
const out = fs.createWriteStream(null, { fd: 4 });
const send = (m) => out.write(JSON.stringify(m) + "\\0");
let page = "", reads = 0, buffer = "", script = "";
const report = (patch) => JSON.stringify({ origin: ${JSON.stringify(SITE)}, report: {
  v: 1, engineVersion: "0.5.0", sessionId: "session-a", page: ${JSON.stringify(SITE)} + page, capturedAt: 1, react: "active", score: 100,
  totals: { interactions: 1, renders: 2, requests: 0, longTasks: 0 }, vitals: {}, budgets: [], pending: [], findings: [], omitted: 0, notes: [], ...patch } });
const open = [{ request: "GET /api/x", elapsedMs: 900, trigger: "click button" }];
const evaluate = () => {
  reads += 1;
  if (page === "/outdated") return JSON.stringify({ outdated: "0.4.2" });
  if (page === "/pending") return report(reads > 3 ? {} : { pending: open, score: null });
  if (page === "/stuck") return report({ pending: open, score: null });
  if (page === "/silent") return null;
  if (page === "/freezes" && reads > 1) return undefined;
  if (page === "/closes" && reads === 2) setTimeout(() => send({ method: "Target.detachedFromTarget", params: { sessionId: "S" } }), 50);
  return report({});
};
fs.createReadStream(null, { fd: 3 }).setEncoding("utf8").on("data", (text) => {
  const parts = (buffer + text).split("\\0");
  buffer = parts.pop();
  for (const part of parts) {
    const { id, method, params } = JSON.parse(part);
    let result = {};
    if (method === "Target.setAutoAttach") send({ method: "Target.attachedToTarget", params: { sessionId: "S" } });
    if (method === "Page.addScriptToEvaluateOnNewDocument") script = params.source;
    if (method === "Page.navigate") {
      page = new URL(params.url).pathname;
      if (page === "/down") result = { errorText: "net::ERR_CONNECTION_REFUSED" };
      if (!script.includes("window.top")) result = { errorText: "no engine before the page" };
    }
    if (method === "Runtime.evaluate") {
      const value = evaluate();
      if (value === undefined) continue;
      result = { result: { value } };
    }
    send({ id, result });
  }
}).on("end", () => process.exit(0));
`;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "perf-engine-launch-"));
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  mkdirSync(join(dir, "tmp"));
  const tsc = join(CORE, "node_modules", "typescript", "bin", "tsc");
  execFileSync(process.execPath, [tsc, "-p", "tsconfig.node.json", "--outDir", dir], { cwd: CORE, stdio: "inherit" });
  cli = join(dir, "node", "cli.js");
  execFileSync(process.execPath, [join(CORE, "scripts", "build-launch.mjs"), join(dir, "node", "page-engine.js")], { stdio: "inherit" });
  browser = join(dir, "browser.cjs");
  writeFileSync(browser, FAKE_BROWSER);
  chmodSync(browser, 0o755);
}, 60_000);
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => {
  for (const child of running) child.kill("SIGKILL");
  running.clear();
});

const profiles = (): string[] => readdirSync(join(dir, "tmp")).filter((name) => name.startsWith("performance-engine-"));

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function start(args: string[], mode = "") {
  const log = join(dir, `log-${Math.random().toString(36).slice(2)}.json`);
  const env = { ...process.env, TMPDIR: join(dir, "tmp"), DISPLAY: ":0", FAKE_LOG: log, FAKE_MODE: mode };
  // stdin stays open and silent, as an agent's shell tool leaves it.
  const child = spawn(process.execPath, [cli, ...args], { env, stdio: ["pipe", "pipe", "pipe"] });
  running.add(child);
  const output = { stdout: "", stderr: "" };
  child.stdout.on("data", (c) => (output.stdout += c));
  child.stderr.on("data", (c) => (output.stderr += c));
  const done = new Promise<{ code: number | null; stdout: string; stderr: string }>((r) => child.on("close", (code) => r({ code, ...output })));
  const fake = (): { pid: number; args: string[]; profile: string } => JSON.parse(readFileSync(log, "utf8"));
  return { child, output, done, fake, started: () => existsSync(log) };
}
const open = (path: string, ...args: string[]) => start([`${SITE}${path}`, "--chrome", browser, ...args]);

describe.skipIf(process.platform === "win32")("performance-engine <url>", () => {
  it("says what to do, prints the report and leaves nothing behind", async () => {
    const run = open("/page?token=secret", "--wait", "1");
    const { code, stdout, stderr } = await run.done;
    expect(code).toBe(0);
    expect(stdout).toMatch(/^# Performance report[\s\S]*No problems found/);
    expect(stderr).toMatch(/Do the slow thing in the window within 1s\. Close the window to finish sooner/);
    expect(stderr).toMatch(/sign in there/);
    expect(stderr).toMatch(/production builds have no render timings/);
    expect(stdout + stderr).not.toContain("secret");
    expect(isAlive(run.fake().pid)).toBe(false);
    expect(profiles()).toEqual([]);
  });

  it("prints JSON without a window", async () => {
    const run = open("/page", "--headless", "--wait=1", "--json");
    const { code, stdout, stderr } = await run.done;
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({ v: 1, sessionId: "session-a", score: 100 });
    expect(stderr).toMatch(/Nobody clicks/);
    expect(run.fake().args).toContain("--headless=new");
  });

  it("never calls a page healthy while a click's request is open", async () => {
    const stuck = await open("/stuck", "--wait", "2").done;
    expect(stuck.code).toBe(4);
    expect(stuck.stdout).toMatch(/NOT FINISHED/);
    expect(stuck.stdout).not.toMatch(/No problems found/);
    const settled = await open("/pending", "--wait", "4").done;
    expect(settled.code).toBe(0);
    expect(settled.stdout).toMatch(/No problems found/);
  }, 20_000);

  it("marks an old reading as incomplete: page still busy, or window closed", async () => {
    const [busy, closed] = await Promise.all([open("/freezes", "--wait", "2").done, open("/closes", "--wait", "30").done]);
    for (const { code, stdout } of [busy, closed]) {
      expect(code).toBe(0);
      expect(stdout).toMatch(/Incomplete data\. This is not a healthy result/);
      expect(stdout).not.toMatch(/No problems found|Score:/);
    }
    expect(busy.stdout).toMatch(/still busy/);
    expect(closed.stdout).toMatch(/closed or left/);
  }, 30_000);

  it("explains a page that cannot be measured", async () => {
    const [down, outdated, silent] = await Promise.all(["/down", "/outdated", "/silent"].map((path) => open(path, "--wait", "1").done));
    expect([down!.code, outdated!.code, silent!.code]).toEqual([1, 1, 2]);
    expect(down!.stderr).toMatch(/Could not open http:\/\/localhost:5173\/down: net::ERR_CONNECTION_REFUSED\. Is the server running/);
    expect(outdated!.stderr).toMatch(/runs its own performance-engine 0\.4\.2/);
    expect(silent!.stderr).toMatch(/sent no report/);
    expect(profiles()).toEqual([]);
  });

  it("explains a browser that cannot be used", async () => {
    const missing = await start([SITE, "--chrome", join(dir, "nope")]).done;
    expect([missing.code, missing.stderr]).toEqual([3, expect.stringMatching(/not a program that can be run/)]);
    const dies = await start([SITE, "--chrome", browser], "dies").done;
    expect([dies.code, dies.stderr]).toEqual([1, expect.stringMatching(/Could not start[\s\S]*cannot open display/)]);
    const elsewhere = await start([SITE, "--chrome", browser], "elsewhere").done;
    expect([elsewhere.code, elsewhere.stderr]).toEqual([1, expect.stringMatching(/Snap or Flatpak/)]);
    expect(profiles()).toEqual([]);
  }, 20_000);

  it.each([
    ["SIGINT", 130],
    ["SIGTERM", 143],
    ["SIGHUP", 129],
  ] as const)("%s ends the browser and deletes the profile", async (signal, code) => {
    const run = open("/page", "--wait", "60");
    await expect.poll(() => run.output.stderr, { timeout: 10_000 }).toMatch(/Do the slow thing/);
    expect(profiles()).toHaveLength(1);
    run.child.kill(signal);
    const result = await run.done;
    expect([result.code, result.stdout]).toEqual([code, ""]);
    expect(isAlive(run.fake().pid)).toBe(false);
    expect(profiles()).toEqual([]);
  });

  it("the next run deletes what a killed run left, and nothing else", async () => {
    const killed = open("/page", "--wait", "60");
    await expect.poll(() => killed.output.stderr, { timeout: 10_000 }).toMatch(/Do the slow thing/);
    killed.child.kill("SIGKILL");
    await killed.done;
    expect(profiles()).toHaveLength(1);
    const others = [`performance-engine-${process.pid}-abcDEF`, "performance-engine-notes"];
    for (const name of others) mkdirSync(join(dir, "tmp", name));
    expect((await open("/page", "--wait", "1").done).code).toBe(0);
    expect(profiles().sort()).toEqual(others.sort());
    for (const name of others) rmSync(join(dir, "tmp", name), { recursive: true });
  });

  it("accepts only one http(s) address and known options", async () => {
    for (const bad of [["file:///etc/passwd"], ["javascript:alert(1)"], ["localhost:5173"], [SITE, SITE], [SITE, "--wait", "0"], [SITE, "--wait"], [SITE, "--port", "1"], [SITE, "--no-sandbox"]]) {
      const run = start([...bad, "--chrome", browser]);
      const { code, stdout, stderr } = await run.done;
      expect([bad, code, stdout, run.started()]).toEqual([bad, 1, "", false]);
      expect(stderr).toMatch(/--help/);
    }
  }, 20_000);
});
