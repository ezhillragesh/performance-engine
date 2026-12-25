// The compiled CLI as a child process, the way an agent runs it.
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { ENGINE_VERSION } from "../types/protocol.js";

const CORE = resolve(import.meta.dirname, "..");
const PAGE = "http://localhost:5173";
let dir: string;
let cli: string;
let port: number;
const running = new Set<ChildProcessWithoutNullStreams>();

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "perf-engine-cli-"));
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  const tsc = join(CORE, "node_modules", "typescript", "bin", "tsc");
  execFileSync(process.execPath, [tsc, "-p", "tsconfig.node.json", "--outDir", dir], { cwd: CORE, stdio: "inherit" });
  cli = join(dir, "node", "cli.js");
}, 60_000);
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(async () => {
  // Wait for the exit: the next test needs the port.
  const exits = Array.from(running, (child) => (child.exitCode === null && child.signalCode === null ? new Promise((r) => child.on("exit", r)) : null));
  for (const child of running) child.kill("SIGKILL");
  running.clear();
  await Promise.all(exits);
});

/** Below the ephemeral range, so that no outgoing connection of a parallel test takes it. */
async function freePort(): Promise<number> {
  for (;;) {
    const candidate = 20_000 + Math.floor(Math.random() * 10_000);
    const server = createServer();
    const free = await new Promise<boolean>((r) => server.once("error", () => r(false)).listen(candidate, "127.0.0.1", () => r(true)));
    if (free) await new Promise((r) => server.close(r));
    if (free) return candidate;
  }
}
beforeAll(async () => {
  port = await freePort();
});

function start(...args: string[]): ChildProcessWithoutNullStreams {
  const child = spawn(process.execPath, [cli, ...args]);
  running.add(child);
  return child;
}

async function run(...args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = start(...args);
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (c) => (stdout += c));
  child.stderr.on("data", (c) => (stderr += c));
  const code = await new Promise<number | null>((r) => child.on("close", r));
  return { code, stdout, stderr };
}

const FINDING = {
  key: "slow-interaction|App|button#save",
  id: "slow-interaction|App|e1",
  type: "slow-interaction",
  severity: "high",
  confidence: 0.9,
  source: "App",
  trigger: "click button#save",
  count: 2,
  delayMs: 400,
  message: "click on button#save took 400ms",
  cause: "c",
  fix: "f",
  evidence: ["e1", "e2", "e3", "e4"],
  chain: ["click button#save", "render App x2"],
};

/** Posts like a page; resolves to the HTTP status, 0 when nobody listens. */
async function post(patch: Record<string, unknown> = {}, origin = PAGE): Promise<number> {
  const body = {
    v: 1,
    engineVersion: "0.5.0",
    sessionId: "session-a",
    page: `${origin}/`,
    capturedAt: 1,
    react: "active",
    score: 50,
    incomplete: false,
    totals: { interactions: 1, renders: 2, requests: 0, longTasks: 0 },
    vitals: {},
    budgets: [],
    findings: [FINDING],
    omitted: 0,
    notes: [],
    ...patch,
  };
  try {
    const headers = { origin, "content-type": "application/json" };
    return (await fetch(`http://127.0.0.1:${port}/v1/report`, { method: "POST", headers, body: JSON.stringify(body) })).status;
  } catch {
    return 0;
  }
}
const postWhenListening = (patch?: Record<string, unknown>, origin?: string): Promise<void> =>
  expect.poll(() => post(patch, origin), { timeout: 5000, interval: 50 }).toBe(204);

interface Rpc {
  jsonrpc: string;
  id?: unknown;
  result?: Record<string, any>;
  error?: { code: number; message: string; data?: any };
}

function mcp(...args: string[]) {
  const child = start("mcp", "--port", String(port), ...args);
  const messages: Rpc[] = [];
  const raw: string[] = [];
  let buffer = "";
  child.stdout.on("data", (c) => {
    buffer += c;
    const lines = buffer.split("\n");
    buffer = lines.pop()!;
    for (const line of lines) {
      raw.push(line);
      messages.push(JSON.parse(line));
    }
  });
  let next = 0;
  const send = (message: unknown): void => void child.stdin.write(`${typeof message === "string" ? message : JSON.stringify(message)}\n`);
  const rpc = async (method: string, params?: unknown): Promise<Rpc> => {
    const id = ++next;
    send({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
    await expect.poll(() => messages.some((m) => m.id === id), { timeout: 5000, interval: 10 }).toBe(true);
    return messages.find((m) => m.id === id)!;
  };
  return { child, messages, raw, send, rpc };
}

const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
  "io.modelcontextprotocol/clientCapabilities": {},
};
const SERVER = { "io.modelcontextprotocol/serverInfo": { name: "performance-engine", version: ENGINE_VERSION } };

describe("mcp, current revision", () => {
  it("discovers, lists and calls without a handshake", async () => {
    const { rpc } = mcp();
    const discover = await rpc("server/discover", { _meta: META });
    expect(discover.result).toMatchObject({
      resultType: "complete",
      supportedVersions: ["2026-07-28"],
      capabilities: { tools: {} },
      ttlMs: expect.any(Number),
      cacheScope: "public",
      instructions: expect.any(String),
      _meta: SERVER,
    });
    const tools = await rpc("tools/list", { _meta: META });
    expect(tools.result).toMatchObject({ resultType: "complete", ttlMs: expect.any(Number), cacheScope: "public", _meta: SERVER });
    expect(tools.result!.tools.map((t: any) => [t.name, t.annotations.readOnlyHint, t.inputSchema.additionalProperties])).toEqual([
      ["get_performance_report", true, false],
      ["get_performance_finding", true, false],
    ]);

    const empty = await rpc("tools/call", { _meta: META, name: "get_performance_report", arguments: {} });
    expect(empty.result).toMatchObject({ resultType: "complete", isError: false });
    expect(empty.result!.content[0].text).toMatch(/No page has sent a report[\s\S]*performance-engine\/auto/);

    await postWhenListening();
    const report = (await rpc("tools/call", { _meta: META, name: "get_performance_report" })).result!.content[0].text;
    expect(report).toContain("click on button#save took 400ms");
    expect(report).toContain("`slow-interaction|App|button#save`");
    for (const id of [FINDING.key, FINDING.id]) {
      const one = await rpc("tools/call", { _meta: META, name: "get_performance_finding", arguments: { sessionId: "session-a", id } });
      expect(JSON.parse(one.result!.content[0].text)).toEqual(FINDING);
    }
  });

  it("reports several pages, filters by origin and severity", async () => {
    const { rpc } = mcp();
    await postWhenListening();
    await postWhenListening({ sessionId: "session-b", findings: [], score: null, totals: {} }, "http://localhost:3000");
    const text = async (args: unknown): Promise<string> => (await rpc("tools/call", { _meta: META, name: "get_performance_report", arguments: args })).result!.content[0].text;
    expect(await text({})).toMatch(/localhost:3000[\s\S]*NOTHING MEASURED[\s\S]*Other sessions[\s\S]*localhost:5173\/`, session `session-a`, 1 finding/);
    expect(await text({ origin: `${PAGE}/some/path` })).toContain("took 400ms");
    expect(await text({ origin: PAGE, minSeverity: "critical" })).toMatch(/1 not shown/);
    expect(await text({ origin: "http://localhost:1" })).toMatch(/No report from http:\/\/localhost:1/);
  });

  it("rejects bad requests with the codes of the specification", async () => {
    const { rpc, send, messages } = mcp();
    const unsupported = await rpc("tools/list", { _meta: { ...META, "io.modelcontextprotocol/protocolVersion": "1900-01-01" } });
    expect(unsupported.error).toMatchObject({ code: -32022, data: { requested: "1900-01-01", supported: expect.arrayContaining(["2026-07-28", "2025-11-25"]) } });
    expect((await rpc("tools/list")).error!.code).toBe(-32602);
    expect((await rpc("server/discover")).error!.code).toBe(-32602);
    expect((await rpc("tools/list", { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } })).error!.code).toBe(-32602);
    expect((await rpc("ping", { _meta: META })).error!.code).toBe(-32601);
    expect((await rpc("resources/list", { _meta: META })).error!.code).toBe(-32601);
    expect((await rpc("tools/call", { _meta: META, name: "rm" })).error!.code).toBe(-32602);
    expect((await rpc("tools/call", { _meta: META, name: "get_performance_report", arguments: [] })).error!.code).toBe(-32602);
    expect((await rpc("tools/list", [])).error!.code).toBe(-32602);
    for (const args of [{ limit: 0 }, { limit: "5" }, { minSeverity: "urgent" }, { origin: "nope" }, { origin: 1 }, { extra: 1 }]) {
      expect((await rpc("tools/call", { _meta: META, name: "get_performance_report", arguments: args })).result!.isError).toBe(true);
    }
    for (const args of [{}, { sessionId: "nope", id: "x" }]) {
      expect((await rpc("tools/call", { _meta: META, name: "get_performance_finding", arguments: args })).result!.isError).toBe(true);
    }

    const before = messages.length;
    send("{oops");
    send("[]");
    send('{"jsonrpc":"2.0","id":null,"method":"ping"}');
    send('{"id":"q","method":"ping"}');
    await expect.poll(() => messages.length).toBe(before + 4);
    expect(messages.slice(before).map((m) => [m.id, m.error!.code])).toEqual([
      [undefined, -32700],
      [undefined, -32600],
      [undefined, -32600],
      ["q", -32600],
    ]);
  });
});

describe("mcp, earlier revisions", () => {
  it.each([
    ["2025-11-25", "2025-11-25"],
    ["2025-06-18", "2025-06-18"],
    ["2024-11-05", "2024-11-05"],
    ["2030-01-01", "2025-11-25"],
  ])("initialize %s -> %s", async (wanted, agreed) => {
    const { rpc, send } = mcp();
    const init = await rpc("initialize", { protocolVersion: wanted, capabilities: {}, clientInfo: { name: "old", version: "1" } });
    expect(init.result).toMatchObject({ protocolVersion: agreed, capabilities: { tools: {} }, serverInfo: { name: "performance-engine", version: ENGINE_VERSION } });
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    expect((await rpc("ping")).result).toEqual({});
    const tools = await rpc("tools/list");
    expect(tools.result!.tools).toHaveLength(2);
    expect(tools.result).not.toHaveProperty("resultType");
    await postWhenListening();
    // A progress token in _meta does not make a request modern.
    const report = await rpc("tools/call", { name: "get_performance_report", arguments: {}, _meta: { progressToken: 1 } });
    expect(report.result!.content[0].text).toContain("took 400ms");
    expect((await rpc("nope")).error!.code).toBe(-32601);
  });

  it("answers batches in the one revision that has them", async () => {
    const { rpc, send, messages } = mcp();
    await rpc("initialize", { protocolVersion: "2025-03-26" });
    send([{ jsonrpc: "2.0", id: "a", method: "ping" }, { jsonrpc: "2.0", method: "notifications/x" }, { jsonrpc: "2.0", id: "b", method: "ping" }]);
    await expect.poll(() => messages.length).toBe(2);
    expect((messages[1] as unknown as Rpc[]).map((m) => m.id)).toEqual(["a", "b"]);
  });
});

describe("mcp process", () => {
  it("does not answer notifications or cancelled requests, and exits at the end of stdin", async () => {
    const { child, send, messages, raw } = mcp();
    let code: number | null | undefined;
    child.on("close", (c) => (code = c));
    send({ jsonrpc: "2.0", method: "notifications/anything" });
    send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { _meta: META, name: "get_performance_report" } });
    send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { _meta: META, requestId: 1 } });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: { _meta: META } });
    child.stdin.end();
    const ended = Date.now();
    await expect.poll(() => code, { timeout: 5000 }).toBe(0);
    expect(Date.now() - ended).toBeLessThan(2000);
    expect(messages.map((m) => m.id)).toEqual([2]);
    expect(raw).toHaveLength(1);
  });

  it("splits messages at newlines only, not at U+2028, and reads a last line without one", async () => {
    const { child, raw, messages } = mcp();
    const discover = (id: number): string =>
      JSON.stringify({ jsonrpc: "2.0", id, method: "server/discover", params: { _meta: { ...META, "io.modelcontextprotocol/clientInfo": { name: "a\u2028b\u2029\u0085é", version: "1" } } } });
    const bytes = Buffer.from(`${discover(1)}\r\n${discover(2)}`);
    const cut = bytes.indexOf(0xc3) + 1; // in the middle of a character
    child.stdin.write(bytes.subarray(0, cut));
    await new Promise((r) => setTimeout(r, 50));
    child.stdin.end(bytes.subarray(cut));
    await new Promise((r) => child.on("close", r));
    expect(messages.map((m) => [m.id, m.error])).toEqual([[1, undefined], [2, undefined]]);
    expect(raw).toHaveLength(2);
  });

  it("a second server reads from the first and takes over when it exits", async () => {
    const first = mcp();
    await postWhenListening();
    const second = mcp();
    const ask = async (): Promise<string> => (await second.rpc("tools/call", { _meta: META, name: "get_performance_report" })).result!.content[0].text;
    expect(await ask()).toContain("took 400ms");
    first.child.stdin.end();
    await new Promise((r) => first.child.on("close", r));
    await postWhenListening({ sessionId: "session-c" });
    expect(await ask()).toContain("session-c");
  }, 15_000);

  it("keeps running and explains itself when another program has the port", async () => {
    const other = createServer((_req, res) => res.end("hi"));
    await new Promise<void>((r) => other.listen(port, "127.0.0.1", r));
    try {
      const { rpc } = mcp();
      const reply = await rpc("tools/call", { _meta: META, name: "get_performance_report" });
      expect(reply.result).toMatchObject({ isError: true });
      expect(reply.result!.content[0].text).toMatch(/used by another program/);
    } finally {
      other.closeAllConnections();
      await new Promise((r) => other.close(r));
    }
  });
});

describe("report", () => {
  const args = (...more: string[]): string[] => ["report", "--port", String(port), ...more];

  it("waits for an interaction, not just for a page, and prints Markdown", async () => {
    const result = run(...args("--wait", "15"));
    await postWhenListening({ findings: [], score: null, totals: {}, notes: ["No interaction has been recorded"] });
    await new Promise((r) => setTimeout(r, 300));
    await postWhenListening();
    const { code, stdout, stderr } = await result;
    expect(code).toBe(0);
    expect(stdout).toMatch(/^# Performance report[\s\S]*took 400ms/);
    expect(stderr).toMatch(/^Waiting up to 15s/);
  }, 20_000);

  const PENDING = { findings: [], score: null, pending: [{ request: "GET /api/x", elapsedMs: 5100, trigger: "click button#save", overBudget: true }] };

  it("keeps waiting while an interaction's request is open", async () => {
    const result = run(...args("--wait", "15"));
    await postWhenListening(PENDING);
    await new Promise((r) => setTimeout(r, 3500));
    await postWhenListening();
    const { code, stdout } = await result;
    expect(code).toBe(0);
    expect(stdout).toContain("took 400ms");
  }, 20_000);

  it("exits 4 when the request is still open at the deadline", async () => {
    const result = run(...args("--wait", "4"));
    await postWhenListening(PENDING);
    const { code, stdout } = await result;
    expect(code).toBe(4);
    expect(stdout).toContain("GET /api/x still pending after 5.1 s, started by click button#save");
    expect(stdout).not.toMatch(/No problems found|Score/);
  }, 10_000);

  it("says that another process decides about --allow-origin", async () => {
    mcp();
    await postWhenListening();
    const { stderr } = await run(...args("--wait", "0", "--allow-origin", "https://staging.example.com"));
    expect(stderr).toMatch(/no effect here[\s\S]*restart it with: --allow-origin https:\/\/staging\.example\.com/);
  });

  it("prints what there is when time is up, as JSON on request", async () => {
    const result = run(...args("--wait=2", "--json"));
    await postWhenListening({ findings: [], score: null, totals: {}, notes: ["No interaction"] });
    const { code, stdout } = await result;
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({ v: 1, score: null, notes: ["No interaction"] });
  });

  it("reads from a running mcp server", async () => {
    mcp();
    await postWhenListening();
    const { code, stdout } = await run(...args("--wait", "0", "--origin", PAGE));
    expect(code).toBe(0);
    expect(stdout).toContain("took 400ms");
    expect((await run(...args("--wait", "0", "--origin", "http://localhost:1"))).code).toBe(2);
  });

  it("exits 2 with setup help on stderr when nothing arrives", async () => {
    const { code, stdout, stderr } = await run(...args("--wait", "0"));
    expect(code).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toMatch(/performance-engine\/auto/);
  });

  it("exits 1 on wrong usage", async () => {
    for (const bad of [["nope"], ["report", "--wat"], ["report", "--port"], ["report", "--port", "70000"], ["report", "--wait", "-1"], ["mcp", "--json"], ["mcp", "--allow-origin", "*"]]) {
      const { code, stdout, stderr } = await run(...bad);
      expect([bad, code, stdout]).toEqual([bad, 1, ""]);
      expect(stderr).toMatch(/--help/);
    }
  });

  it("prints help and version", async () => {
    expect((await run("--version")).stdout).toBe(`${ENGINE_VERSION}\n`);
    const help = await run("--help");
    expect(help.code).toBe(0);
    expect(help.stdout).toMatch(/report \[options\][\s\S]*mcp \[options\]/);
  });
});
