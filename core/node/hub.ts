/**
 * Loopback HTTP server that receives reports from pages and keeps the latest
 * ones in memory. Nothing is written to disk and nothing is sent to the page.
 *
 * - Binds 127.0.0.1 and checks `Host`, which stops DNS rebinding.
 * - Only pages on this machine (or origins the user allowed) may post, as
 *   `application/json`, so every other site fails the CORS preflight.
 * - Reads refuse anything that looks like a browser, so no page can read
 *   another app's reports.
 */

import { createServer, get, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { isLoopbackOrigin } from "../report/loopback.js";
import type { PerfReport } from "../report/report.js";
import { ENGINE_VERSION } from "../types/protocol.js";
import { readReport, readStoredReports, type StoredReport } from "./validate.js";

export const HUB_HOST = "127.0.0.1";
const HUB_NAME = "performance-engine";
const HUB_API = 1;
export const MAX_BODY_BYTES = 64 * 1024;
export const MAX_SESSIONS = 20;
const REQUEST_TIMEOUT_MS = 5000;
const READ_TIMEOUT_MS = 2000;
/** 20 sessions of at most 64 kB, plus room for the envelope. */
const MAX_READ_BYTES = 2 * 1024 * 1024;

export interface Hub {
  readonly port: number;
  /** Newest first. */
  list(): StoredReport[];
  close(): void;
}

export interface HubOptions {
  /** 0 picks a free port. */
  port: number;
  /** Extra origins that may post, besides pages on this machine. */
  allowOrigins?: readonly string[];
  /** Reports to start with (when taking over from another process). */
  seed?: readonly StoredReport[];
}

/** A report without the parts that change while nothing happens. */
function content(report: PerfReport): string {
  return JSON.stringify({ ...report, capturedAt: 0, pending: report.pending.map((p) => ({ ...p, elapsedMs: 0 })) });
}

export function startHub({ port, allowOrigins = [], seed = [] }: HubOptions): Promise<Hub> {
  // Insertion order = age. Keyed by origin too, so one app cannot replace another's session.
  const reports = new Map<string, StoredReport>();
  const store = (item: StoredReport): void => {
    const key = `${item.origin} ${item.report.sessionId}`;
    const previous = reports.get(key);
    // Pages repeat their report. Only a changed one is news, or an idle tab would become the newest session.
    if (previous && content(previous.report) === content(item.report)) {
      previous.report = item.report;
      return;
    }
    reports.delete(key);
    reports.set(key, item);
    for (const oldest of reports.keys()) {
      if (reports.size <= MAX_SESSIONS) break;
      reports.delete(oldest);
    }
  };
  for (const item of seed.slice().sort((a, b) => a.receivedAt - b.receivedAt)) store(item);
  const list = (): StoredReport[] => Array.from(reports.values()).reverse();

  let hosts: string[] = [];

  const handle = (req: IncomingMessage, res: ServerResponse): void => {
    const end = (status: number, headers: Record<string, string> = {}, body = ""): void => {
      if (res.headersSent) return;
      res.writeHead(status, { "cache-control": "no-store", "x-content-type-options": "nosniff", ...headers });
      res.end(body);
    };
    const json = (value: unknown): void => end(200, { "content-type": "application/json" }, JSON.stringify(value));

    if (!hosts.includes(req.headers.host ?? "")) return end(403);
    const origin = req.headers.origin;

    if (req.method === "GET") {
      if (origin !== undefined || req.headers["sec-fetch-site"] !== undefined) return end(403);
      if (req.url === "/v1/health") return json({ name: HUB_NAME, api: HUB_API, version: ENGINE_VERSION });
      if (req.url === "/v1/reports") return json(list());
      return end(404);
    }

    if (origin === undefined || !(isLoopbackOrigin(origin) || allowOrigins.includes(origin))) return end(403);
    const cors = { "access-control-allow-origin": origin, vary: "Origin" };
    if (req.url !== "/v1/report") return end(404, cors);
    if (req.method === "OPTIONS") {
      return end(204, { ...cors, "access-control-allow-methods": "POST", "access-control-allow-headers": "content-type", "access-control-max-age": "600" });
    }
    if (req.method !== "POST") return end(405, { ...cors, allow: "POST, OPTIONS" });
    if (!/^application\/json\s*(;|$)/i.test(req.headers["content-type"] ?? "")) return end(415, cors);

    const refuseLarge = (): void => {
      res.once("finish", () => req.destroy());
      end(413, { ...cors, connection: "close" });
    };
    if (Number(req.headers["content-length"]) > MAX_BODY_BYTES) return refuseLarge();
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        chunks.length = 0;
        refuseLarge();
      } else chunks.push(chunk);
    });
    req.on("end", () => {
      if (size > MAX_BODY_BYTES) return;
      let value: unknown;
      try {
        value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        return end(400, cors);
      }
      const report = readReport(value, origin);
      if (!report) return end(400, cors);
      store({ origin, receivedAt: Date.now(), report });
      end(204, cors);
    });
  };

  const server = createServer({ connectionsCheckingInterval: 1000 }, (req, res) => {
    req.on("error", () => undefined);
    try {
      handle(req, res);
    } catch {
      res.destroy();
    }
  });
  server.requestTimeout = REQUEST_TIMEOUT_MS;
  server.headersTimeout = REQUEST_TIMEOUT_MS;
  server.maxConnections = 32;

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, HUB_HOST, () => {
      server.off("error", reject);
      server.on("error", () => undefined);
      const actual = (server.address() as AddressInfo).port;
      hosts = [`${HUB_HOST}:${actual}`, `localhost:${actual}`];
      resolve({
        port: actual,
        list,
        close: () => {
          server.close();
          // Node 18.0 and 18.1 do not have it.
          (server as { closeAllConnections?: () => void }).closeAllConnections?.();
        },
      });
    });
  });
}

function getJson(port: number, path: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = get({ host: HUB_HOST, port, path, agent: false }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`HTTP ${res.statusCode}`));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_READ_BYTES) req.destroy(new Error("reply too large"));
        else chunks.push(chunk);
      });
      res.on("error", reject);
      res.on("end", () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        } catch (error) {
          reject(error);
        }
      });
    });
    // A deadline for the whole exchange: a socket timeout never fires on a slow trickle.
    const deadline = setTimeout(() => req.destroy(new Error("timeout")), READ_TIMEOUT_MS);
    req.on("close", () => clearTimeout(deadline));
    req.on("error", reject);
  });
}

/** Whether the port is served by a compatible hub. False for any other program; rejects when nothing listens any more. */
export async function isHub(port: number): Promise<boolean> {
  let reply: unknown;
  try {
    reply = await getJson(port, "/v1/health");
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ECONNREFUSED" || code === "ECONNRESET") throw error;
    return false;
  }
  const health = reply as { name?: unknown; api?: unknown } | null;
  return health?.name === HUB_NAME && health.api === HUB_API;
}

/** Reports of a hub in another process, newest first. Call `isHub()` first. */
export async function fetchReports(port: number): Promise<StoredReport[]> {
  return readStoredReports(await getJson(port, "/v1/reports"), MAX_SESSIONS);
}
