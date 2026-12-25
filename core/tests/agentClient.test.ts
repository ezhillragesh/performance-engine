import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_BACKOFF_MS, encodeReport, resolveAgentEndpoint, startAgentClient } from "../bridge/agentClient.js";
import { isLoopbackOrigin } from "../report/loopback.js";
import { createReport, type PerfReport, type ReportOptions } from "../report/report.js";
import { readEngineGlobal } from "../runtime/engineGlobal.js";
import { initPerfEngine } from "../session.js";
import { getEvents, pushEvent } from "../logger/store.js";
import { TraceBuilder } from "./fixtures.js";

describe("resolveAgentEndpoint", () => {
  it("is off by default and uses the default port when on", () => {
    expect(resolveAgentEndpoint(undefined)).toBeNull();
    expect(resolveAgentEndpoint(false)).toBeNull();
    expect(resolveAgentEndpoint(true)).toBe("http://127.0.0.1:4777/v1/report");
    expect(resolveAgentEndpoint({ url: "http://localhost:5000/ignored?x=1" })).toBe("http://localhost:5000/v1/report");
  });

  it.each(["https://evil.com", "http://localhost.evil.com", "http://127.0.0.1.evil.com", "http://127.0.0.1@evil.com", "http://192.168.1.5:4777", "file:///x", "nope", ""])(
    "refuses %s",
    (url) => expect(resolveAgentEndpoint({ url })).toBeNull(),
  );
});

describe("isLoopbackOrigin", () => {
  it.each(["http://localhost", "http://localhost:3000", "https://app.localhost:3000", "http://127.0.0.1:8080", "http://[::1]:3000"])("accepts %s", (o) =>
    expect(isLoopbackOrigin(o)).toBe(true),
  );
  it.each(["null", "http://localhost.evil.com", "http://evil.com/localhost", "http://localhost:3000/", "ftp://localhost", "http://evil-localhost", undefined])(
    "refuses %s",
    (o) => expect(isLoopbackOrigin(o)).toBe(false),
  );
});

describe("client", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  const report = { v: 1, findings: [] } as unknown as PerfReport;

  function start(send: () => Promise<unknown>): { change: () => void; stop: () => void; unsubscribed: () => boolean } {
    let listener: (() => void) | undefined;
    const stop = startAgentClient(
      {
        getReport: () => report,
        subscribe: (l) => {
          listener = l;
          return () => {
            listener = undefined;
          };
        },
      },
      "http://127.0.0.1:4777/v1/report",
      send as unknown as typeof fetch,
    );
    return { change: () => listener?.(), stop, unsubscribed: () => listener === undefined };
  }

  it("sends once at the start, then at most once a second and only after changes", async () => {
    const send = vi.fn(async () => ({ ok: true }));
    const client = start(send);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(send).toHaveBeenCalledTimes(1);
    client.change();
    client.change();
    await vi.advanceTimersByTimeAsync(900);
    expect(send).toHaveBeenCalledTimes(1);
    client.change();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(send).toHaveBeenCalledTimes(2);
    client.stop();
    client.change();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("backs off 5, 15 and 60 s after failures, then stops", async () => {
    const times: number[] = [];
    const t0 = Date.now();
    const client = start(async () => {
      times.push(Date.now() - t0);
      throw new TypeError("refused");
    });
    for (let i = 0; i < 200; i += 1) {
      client.change();
      await vi.advanceTimersByTimeAsync(1000);
    }
    const gaps = times.slice(1).map((t, i) => t - times[i]!);
    expect(gaps).toEqual(AGENT_BACKOFF_MS);
    expect(client.unsubscribed()).toBe(true);
  });

  it("starts the back-off over after a success", async () => {
    let ok = false;
    const send = vi.fn(async () => ({ ok }));
    const client = start(send);
    await vi.advanceTimersByTimeAsync(400);
    ok = true;
    await vi.advanceTimersByTimeAsync(5000);
    expect(send).toHaveBeenCalledTimes(2);
    ok = false;
    client.change();
    await vi.advanceTimersByTimeAsync(1000);
    expect(send).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(5000);
    expect(send).toHaveBeenCalledTimes(4);
    client.stop();
  });
});

it("encodeReport drops the weakest findings until the body fits the hub's limit", () => {
  const big = "é".repeat(2000);
  const asked: number[] = [];
  const body = encodeReport(({ limit }: ReportOptions) => {
    asked.push(limit!);
    return { findings: Array.from({ length: limit! }, () => big) } as unknown as PerfReport;
  });
  expect(asked).toEqual([50, 25, 12]);
  expect(new TextEncoder().encode(body).length).toBeLessThan(60_000);
});

describe("session", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("getReport() and the page global return the same report", () => {
    const session = initPerfEngine();
    const b = new TraceBuilder();
    b.trigger("click", 1000);
    b.commitAt(1400, ["App"]);
    for (const e of b.events) pushEvent(e);
    const report = session.getReport({ limit: 1 });
    expect(report.sessionId).toBe(session.sessionId);
    expect(report.findings).toHaveLength(1);
    const global = readEngineGlobal()!;
    expect((global.report!("json", { limit: 1 }) as PerfReport).findings).toEqual(report.findings);
    expect(global.report!("markdown")).toMatch(/^# Performance report/);
    session.stop();
    expect(readEngineGlobal()).toBeUndefined();
  });

  it("an unsampled session says so", () => {
    const session = initPerfEngine({ sampleRate: 0 });
    expect(session.getReport()).toMatchObject({ score: null, notes: [expect.stringMatching(/sampleRate/)] });
    session.stop();
  });

  it("sends with the page's own fetch, so its traffic is not recorded", async () => {
    vi.useFakeTimers();
    const pageFetch = vi.fn(async () => ({ ok: true, status: 204, headers: new Headers() }));
    vi.stubGlobal("window", globalThis);
    vi.stubGlobal("fetch", pageFetch);
    const session = initPerfEngine({ agent: true, devtools: false, trackEvents: false });
    expect(globalThis.fetch).not.toBe(pageFetch);
    await vi.advanceTimersByTimeAsync(500);
    expect(pageFetch).toHaveBeenCalledWith("http://127.0.0.1:4777/v1/report", expect.objectContaining({ method: "POST", credentials: "omit" }));
    expect(getEvents().filter((e) => e.type === "network")).toEqual([]);
    session.stop();
    vi.useRealTimers();
  });

  it("refuses an agent address on another machine", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const pageFetch = vi.fn();
    vi.stubGlobal("window", globalThis);
    vi.stubGlobal("fetch", pageFetch);
    const session = initPerfEngine({ agent: { url: "https://collector.example.com" }, devtools: false, trackEvents: false });
    await vi.advanceTimersByTimeAsync(5000);
    expect(pageFetch).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledOnce();
    session.stop();
    warn.mockRestore();
    vi.useRealTimers();
  });
});

it("a report built without an environment does not claim to know about React", () => {
  const session = initPerfEngine();
  expect(createReport(session.getSnapshot()).react).toBe("unknown");
  session.stop();
});
