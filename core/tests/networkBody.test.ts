/** Responses built in the page, open requests, streamed bodies, and what happens after stop(). */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getEvents, resetStore } from "../logger/store.js";
import { beginTrace, resetTraceContext, runDetached } from "../trace/traceContext.js";
import { noteCommit } from "../tracker/bodyProgress.js";
import { getOpenRequests, startNetworkTracking } from "../tracker/networkTracker.js";
import type { NetworkEvent } from "../types/events.js";

const g = globalThis as Record<string, unknown>;
const saved = { fetch: g.fetch, PerformanceObserver: g.PerformanceObserver, XMLHttpRequest: g.XMLHttpRequest, document: g.document };
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const network = (): NetworkEvent[] => getEvents().filter((e): e is NetworkEvent => e.type === "network");
const call = (url = "/api/x"): Promise<Response> => (g.fetch as typeof fetch)(url);
let stop: () => void = () => undefined;
let observers = 0;
let deliver: (entry: unknown) => void = () => undefined;

class FakeXHR extends EventTarget {
  readyState = 0;
  status = 0;
  throwOnSend = false;
  open(): void {
    this.readyState = 1;
  }
  send(): void {
    if (this.throwOnSend) throw new Error("InvalidStateError");
  }
  end(kind: "load" | "error" | "abort" | "timeout"): void {
    this.readyState = 4;
    this.status = kind === "load" ? 200 : 0;
    for (const type of ["readystatechange", kind, "loadend"]) this.dispatchEvent(new Event(type));
  }
}

function track(respond?: () => Response | Promise<Response>): void {
  if (respond) g.fetch = async () => respond();
  stop = startNetworkTracking();
}
/** A response as it comes from the network: it has a url. */
const fromNetwork = (body: BodyInit | null, url = "http://localhost/api/x"): Response =>
  Object.defineProperty(new Response(body), "url", { value: url });
function chunks(count: number, gapMs: number): ReadableStream<Uint8Array> {
  let sent = 0;
  return new ReadableStream({
    async pull(controller) {
      if (sent === count) return controller.close();
      await sleep(gapMs);
      sent += 1;
      controller.enqueue(new TextEncoder().encode("x"));
    },
  });
}

beforeEach(() => {
  resetStore();
  resetTraceContext();
  observers = 0;
  g.document = {};
  g.XMLHttpRequest = FakeXHR;
  g.PerformanceObserver = class {
    static supportedEntryTypes = ["resource"];
    constructor(cb: (list: { getEntries(): unknown[] }) => void) {
      deliver = (entry) => cb({ getEntries: () => [entry] });
    }
    observe(): void {
      observers += 1;
    }
    disconnect(): void {
      observers -= 1;
    }
  };
});
afterEach(() => {
  stop();
  Object.assign(g, saved);
  if (saved.document === undefined) delete g.document;
  resetTraceContext();
});

describe("a Response built in the page", () => {
  it("is recorded at once: no resource entry will come", async () => {
    track(() => new Response("[1]"));
    await call();
    expect(network()).toHaveLength(1);
    beginTrace("click");
    await call();
    await sleep(5);
    expect(network()).toHaveLength(2);
    expect(getOpenRequests()).toEqual([]);
  });

  it("covers a body the interaction reads straight away", async () => {
    track(() => new Response(chunks(3, 20)));
    beginTrace("click");
    const reader = (await call()).body!.getReader();
    while (!(await reader.read()).done);
    expect(network()).toHaveLength(1);
    expect(network()[0]!.duration).toBeGreaterThanOrEqual(55);
    await sleep(5);
    expect(network()).toHaveLength(1);
  });

  it("leaves opaque responses, which also have no url, waiting for their entry", async () => {
    track(() => Object.defineProperty(new Response(null), "type", { value: "opaque" }));
    await call();
    await sleep(5);
    expect(network()).toHaveLength(0);
    expect(getOpenRequests()).toHaveLength(1);
  });
});

describe("a body read in chunks", () => {
  const entry = (start: number): unknown => ({
    name: "http://localhost/api/x", initiatorType: "fetch", startTime: start, responseEnd: performance.now(), transferSize: 1, encodedBodySize: 1, decodedBodySize: 1,
  });
  async function request(read: (r: Response) => Promise<unknown>): Promise<NetworkEvent> {
    track(() => fromNetwork(chunks(4, 5)));
    beginTrace("click");
    const start = performance.now();
    await read(await call("http://localhost/api/x"));
    deliver(entry(start));
    return network()[0]!;
  }

  it("is progressive when two commits of its trace followed chunks", async () => {
    let id = "";
    const event = await request(async (r) => {
      const reader = r.body!.getReader();
      while (!(await reader.read()).done) noteCommit((id = getOpenRequests()[0]!.traceId!));
    });
    expect(id).not.toBe("");
    expect(event.progressive).toBe(true);
  });

  it("is not progressive when read whole, whatever commits meanwhile", async () => {
    const event = await request(async (r) => {
      const id = getOpenRequests()[0]!.traceId!;
      const done = r.text();
      for (let i = 0; i < 3; i += 1) {
        await sleep(5);
        noteCommit(id);
      }
      await done;
    });
    expect(event.progressive).toBeUndefined();
  });

  it("is not progressive when several commits follow one chunk, or another trace commits", async () => {
    const event = await request(async (r) => {
      const id = getOpenRequests()[0]!.traceId!;
      const reader = r.body!.getReader();
      await reader.read();
      for (let i = 0; i < 3; i += 1) noteCommit(id);
      while (!(await reader.read()).done) noteCommit("another");
    });
    expect(event.progressive).toBeUndefined();
  });
});

describe("a traced Response keeps the app's prototype", () => {
  it("runs a subclass's own json() and body", async () => {
    class Sub extends Response {
      override async json(): Promise<unknown> {
        return `sub:${JSON.stringify(await super.json())}`;
      }
      override get body(): null {
        return null;
      }
    }
    track(() => fromNetwork("[1]"));
    beginTrace("click");
    const response = Object.setPrototypeOf(await call(), Sub.prototype) as Response;
    expect(response.body).toBeNull();
    expect(await response.json()).toBe("sub:[1]");
  });
});

describe("open requests", () => {
  const open = (): FakeXHR => {
    const xhr = new FakeXHR();
    (xhr as unknown as XMLHttpRequest).open("GET", "/xhr?token=secret");
    return xhr;
  };

  it.each(["load", "error", "abort", "timeout"] as const)("lists an XHR until %s", (kind) => {
    track();
    const id = beginTrace("click");
    const xhr = open();
    expect(getOpenRequests()).toEqual([]);
    xhr.send();
    expect(getOpenRequests()).toEqual([{ method: "GET", url: "/xhr?token", startedAt: expect.any(Number), traceId: id }]);
    xhr.end(kind);
    expect(getOpenRequests()).toEqual([]);
  });

  it("forgets an XHR that is reopened, that could not be sent, or whose tracker stops", () => {
    track();
    const reused = open();
    reused.send();
    reused.open();
    expect(getOpenRequests()).toEqual([]);
    const broken = open();
    broken.throwOnSend = true;
    expect(() => broken.send()).toThrow("InvalidStateError");
    expect(getOpenRequests()).toEqual([]);
    const last = open();
    last.send();
    stop();
    expect(getOpenRequests()).toEqual([]);
    last.end("load");
    expect(network().map((e) => e.error)).toEqual(["aborted"]); // the reopened one only
  });

  it("keeps the first request when a second send() is rejected", () => {
    track();
    const xhr = open();
    xhr.send();
    xhr.throwOnSend = true;
    expect(() => xhr.send()).toThrow();
    expect(getOpenRequests()).toHaveLength(1);
    xhr.end("load");
    expect(network()).toHaveLength(1);
  });

  it("lists detached work without a trace, and nothing sent before tracking", () => {
    const early = open();
    early.send();
    track();
    beginTrace("click");
    const xhr = open();
    runDetached(() => xhr.send());
    expect(getOpenRequests()).toEqual([{ method: "GET", url: "/xhr?token", startedAt: expect.any(Number) }]);
    early.end("load");
    xhr.end("load");
    expect(network()).toHaveLength(1);
  });
});

describe("after stop()", () => {
  it("a fetch still in flight records nothing and starts no observer", async () => {
    let respond!: (r: Response) => void;
    track(() => new Promise<Response>((r) => (respond = r)));
    beginTrace("click");
    const pending = call();
    expect(observers).toBe(1);
    stop();
    respond(fromNetwork("[1]"));
    expect(await (await pending).json()).toEqual([1]);
    expect(observers).toBe(0);
    expect(getEvents()).toEqual([]);
  });
});
