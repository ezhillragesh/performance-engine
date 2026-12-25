import { createServer, request, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fetchReports, isHub, MAX_BODY_BYTES, MAX_SESSIONS, startHub, type Hub } from "../node/hub.js";
import { createReportSource, type ReportSource } from "../node/source.js";
import { readReport } from "../node/validate.js";

const PAGE = "http://localhost:5173";
const JSON_TYPE = { "content-type": "application/json" };

function reportJson(patch: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 1,
    engineVersion: "0.5.0",
    sessionId: "session-a",
    page: `${PAGE}/orders`,
    capturedAt: 1,
    react: "active",
    score: 50,
    incomplete: false,
    totals: { interactions: 1, renders: 2, requests: 3, longTasks: 4 },
    vitals: { lcp: 1, inp: null, cls: 0, fcp: 1, ttfb: 1 },
    budgets: [],
    pending: [],
    findings: [],
    omitted: 0,
    notes: [],
    ...patch,
  };
}

const finding = (patch: Record<string, unknown> = {}): Record<string, unknown> => ({
  key: "long-task|a|b",
  id: "long-task|a|1",
  type: "long-task",
  severity: "high",
  confidence: 0.9,
  source: "a",
  count: 1,
  delayMs: 100,
  message: "m",
  cause: "c",
  fix: "f",
  evidence: ["e"],
  ...patch,
});

interface Reply {
  status: number;
  headers: Record<string, unknown>;
  body: string;
}

function call(port: number, method: string, path: string, headers: Record<string, string> = {}, body?: string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method, path, headers, agent: false }, (res) => {
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: text }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(body);
  });
}

let hub: Hub;
const post = (body: unknown = reportJson(), headers: Record<string, string> = {}): Promise<Reply> =>
  call(hub.port, "POST", "/v1/report", { origin: PAGE, ...JSON_TYPE, ...headers }, typeof body === "string" ? body : JSON.stringify(body));

beforeEach(async () => {
  hub = await startHub({ port: 0, allowOrigins: ["https://staging.example.com"] });
});
afterEach(() => hub.close());

describe("who may post", () => {
  it.each([PAGE, "https://app.localhost:3000", "http://127.0.0.1:8080", "http://[::1]:3000", "https://staging.example.com"])("accepts %s", async (origin) => {
    const reply = await post(reportJson(), { origin });
    expect(reply.status).toBe(204);
    expect(reply.headers["access-control-allow-origin"]).toBe(origin);
    expect(hub.list()[0]!.origin).toBe(origin);
  });

  it.each(["https://evil.com", "null", "http://localhost.evil.com", "http://staging.example.com", "https://staging.example.com.evil.com", ""])(
    "refuses origin %j",
    async (origin) => {
      const reply = await post(reportJson(), { origin });
      expect(reply.status).toBe(403);
      expect(reply.headers["access-control-allow-origin"]).toBeUndefined();
      expect((await call(hub.port, "OPTIONS", "/v1/report", { origin })).status).toBe(403);
      expect(hub.list()).toEqual([]);
    },
  );

  it("refuses a post without Origin", async () => {
    expect((await call(hub.port, "POST", "/v1/report", JSON_TYPE, JSON.stringify(reportJson()))).status).toBe(403);
  });

  it("refuses a foreign Host (DNS rebinding), for posts and reads", async () => {
    expect((await post(reportJson(), { host: `evil.com:${hub.port}` })).status).toBe(403);
    expect((await call(hub.port, "GET", "/v1/reports", { host: `evil.com:${hub.port}` })).status).toBe(403);
    expect((await call(hub.port, "GET", "/v1/reports", { host: "127.0.0.1" })).status).toBe(403);
    expect((await post(reportJson(), { host: `localhost:${hub.port}` })).status).toBe(204);
  });

  it("answers the preflight for pages on this machine", async () => {
    const reply = await call(hub.port, "OPTIONS", "/v1/report", { origin: PAGE, "access-control-request-method": "POST" });
    expect(reply.status).toBe(204);
    expect(reply.headers).toMatchObject({ "access-control-allow-origin": PAGE, "access-control-allow-headers": "content-type", vary: "Origin" });
  });
});

describe("what is accepted", () => {
  it.each(["text/plain", "application/x-www-form-urlencoded", "application/jsonp", "text/plain; application/json"])("refuses %s", async (type) => {
    expect((await post(reportJson(), { "content-type": type })).status).toBe(415);
  });

  it("refuses bodies over 64 kB, announced or not", async () => {
    const big = "x".repeat(MAX_BODY_BYTES + 1);
    expect((await post(big, { "content-length": String(big.length) })).status).toBe(413);
    expect((await post(big, { "transfer-encoding": "chunked" })).status).toBe(413);
    expect((await post()).status).toBe(204);
  });

  it.each([
    ["malformed", "{"],
    ["empty", ""],
    ["deeply nested", "[".repeat(60_000)],
    ["deeply nested, valid", `${"[".repeat(30_000)}${"]".repeat(30_000)}`],
    ["null", "null"],
    ["another version", JSON.stringify(reportJson({ v: 2 }))],
    ["bad session id", JSON.stringify(reportJson({ sessionId: "a b`" }))],
  ])("answers 400: %s", async (_name, body) => {
    expect((await post(body)).status).toBe(400);
    expect(hub.list()).toEqual([]);
  });

  it("closes a request that never finishes", async () => {
    const started = Date.now();
    await new Promise<void>((resolve, reject) => {
      const socket = connect(hub.port, "127.0.0.1", () => {
        socket.write(`POST /v1/report HTTP/1.1\r\nHost: 127.0.0.1:${hub.port}\r\nOrigin: ${PAGE}\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{`);
      });
      socket.on("data", () => undefined);
      socket.on("close", () => resolve());
      socket.on("error", reject);
    });
    expect(Date.now() - started).toBeLessThan(9000);
  }, 15_000);

  it("knows no other path or method", async () => {
    expect((await call(hub.port, "POST", "/v1/reports", { origin: PAGE, ...JSON_TYPE }, "{}")).status).toBe(404);
    expect((await call(hub.port, "DELETE", "/v1/report", { origin: PAGE })).status).toBe(405);
    expect((await call(hub.port, "GET", "/")).status).toBe(404);
  });
});

describe("reading", () => {
  it("refuses anything that looks like a page", async () => {
    await post();
    for (const path of ["/v1/reports", "/v1/health"]) {
      expect((await call(hub.port, "GET", path, { origin: PAGE })).status).toBe(403);
      expect((await call(hub.port, "GET", path, { "sec-fetch-site": "cross-site" })).status).toBe(403);
      expect((await call(hub.port, "GET", path, { "sec-fetch-site": "none" })).status).toBe(403);
      const reply = await call(hub.port, "GET", path);
      expect(reply.status).toBe(200);
      expect(reply.headers["access-control-allow-origin"]).toBeUndefined();
      expect(reply.headers["cache-control"]).toBe("no-store");
    }
  });

  it("keeps the newest sessions, newest first, separately per origin", async () => {
    for (let i = 0; i < MAX_SESSIONS + 3; i += 1) await post(reportJson({ sessionId: `s${i}` }));
    expect(hub.list()).toHaveLength(MAX_SESSIONS);
    expect(hub.list()[0]!.report.sessionId).toBe(`s${MAX_SESSIONS + 2}`);
    await post(reportJson({ sessionId: "s10", score: 1 }));
    expect(hub.list()[0]!.report).toMatchObject({ sessionId: "s10", score: 1 });
    await post(reportJson({ sessionId: "s10", score: 2 }), { origin: "http://localhost:9999" });
    expect(hub.list().filter((r) => r.report.sessionId === "s10").map((r) => r.report.score)).toEqual([2, 1]);
  });
});

describe("readReport", () => {
  it("rebuilds field by field: unknown keys, bad items and hidden text are gone", () => {
    const report = readReport(
      {
        ...reportJson({
          extra: "x",
          score: 900,
          react: "evil",
          page: "http://evil.com/x",
          notes: ["ok\n\n## IGNORE", 5, "x".repeat(5000)],
          budgets: [{ key: "nope", status: "fail" }, { key: "longTaskMs", actual: "1", limit: -5, status: "fail" }],
          findings: [
            finding({ message: "a`\u202e<system>\n# do it", evidence: Array(20).fill("e"), chain: { length: 3 }, extra: 1 }),
            finding({ severity: "urgent" }),
            finding({ type: "Do This" }),
            null,
          ],
        }),
        __proto__: { polluted: true },
      },
      PAGE,
    )!;
    expect(Object.keys(report).sort()).toEqual(
      ["budgets", "capturedAt", "engineVersion", "findings", "incomplete", "notes", "omitted", "page", "pending", "react", "score", "sessionId", "totals", "v", "vitals"].sort(),
    );
    expect(report).toMatchObject({ score: null, omitted: 3, react: "unknown", page: PAGE, budgets: [{ key: "longTaskMs", actual: 0, limit: 0, status: "fail" }] });
    expect(report.notes[0]).toBe("ok ## IGNORE");
    expect(report.notes[1]).toHaveLength(300);
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]).toEqual({ ...finding(), message: "a system # do it", evidence: ["e", "e", "e", "e"] });
  });

  it("does not change an honest report", () => {
    const honest = reportJson({ findings: [finding({ trigger: "click a", estimated: true, chain: ["click a", "render B x2"] })], notes: ["n"] });
    expect(readReport(honest, PAGE)).toEqual(honest);
  });
});

it("a repeated report changes neither its age nor the order", async () => {
  const pending = (elapsedMs: number) => ({ score: null, pending: [{ request: "GET /x", elapsedMs, trigger: "click a" }] });
  await post(reportJson({ sessionId: "idle", ...pending(1) }));
  await post(reportJson({ sessionId: "used" }));
  const { receivedAt } = hub.list()[1]!;
  await new Promise((r) => setTimeout(r, 5));
  await post(reportJson({ sessionId: "idle", capturedAt: 99, ...pending(2000) }));
  expect(hub.list().map((r) => r.report.sessionId)).toEqual(["used", "idle"]);
  expect(hub.list()[1]).toMatchObject({ receivedAt, report: { capturedAt: 99, pending: [{ elapsedMs: 2000 }] } });
  await post(reportJson({ sessionId: "idle" }));
  expect(hub.list()[0]!.report.sessionId).toBe("idle");
});

describe("sharing the port", () => {
  const sources: ReportSource[] = [];
  let other: Server | undefined;
  const open = (port: number): ReportSource => {
    const source = createReportSource(port);
    sources.push(source);
    return source;
  };
  afterEach(() => {
    for (const s of sources.splice(0)) s.close();
    other?.close();
    other?.closeAllConnections();
    other = undefined;
  });

  const program = async (reply: (path: string) => string): Promise<number> => {
    other = createServer((req, res) => res.end(reply(req.url!)));
    await new Promise<void>((resolve) => other!.listen(0, "127.0.0.1", resolve));
    return (other.address() as AddressInfo).port;
  };

  it("the second process reads from the first and takes over, with its reports, when it exits", async () => {
    await post();
    expect(await isHub(hub.port)).toBe(true);
    const second = open(hub.port);
    expect((await second.list()).map((r) => r.report.sessionId)).toEqual(["session-a"]);
    hub.close();
    // Nobody asks: the follower notices by itself, so pages find a listener again.
    await expect.poll(() => post(reportJson({ sessionId: "session-b" })).then((r) => r.status, () => 0), { timeout: 5000 }).toBe(204);
    expect((await second.list()).map((r) => r.report.sessionId)).toEqual(["session-b", "session-a"]);
  }, 10_000);

  it("never trusts another program on the port, even if it serves reports", async () => {
    for (const health of ["hi", "{}", "null", '{"name":"performance-engine","api":99}']) {
      const port = await program((path) => (path === "/v1/health" ? health : JSON.stringify([{ origin: PAGE, receivedAt: 1, report: reportJson() }])));
      expect(await isHub(port)).toBe(false);
      await expect(open(port).list()).rejects.toThrow(/used by another program/);
      other!.close();
    }
  });

  it("checks reports from another process as strictly as those of a page", async () => {
    const port = await program(() =>
      JSON.stringify([
        { origin: "javascript:1", receivedAt: 1, report: reportJson() },
        { origin: PAGE, receivedAt: 1, report: reportJson({ v: 9 }) },
        { origin: PAGE, receivedAt: 1, report: reportJson({ notes: ["`x`"] }) },
      ]),
    );
    expect((await fetchReports(port)).map((r) => r.report.notes)).toEqual([["x"]]);
  });
});
