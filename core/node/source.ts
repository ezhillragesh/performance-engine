/**
 * Where a CLI process gets its reports: its own hub, or, when the port is
 * taken, the hub of another performance-engine process. When that process
 * exits, this one takes the port over.
 */

import { fetchReports, isHub, startHub, type Hub } from "./hub.js";
import type { StoredReport } from "./validate.js";

const FOLLOW_INTERVAL_MS = 2000;
const ATTEMPTS = 3;

export interface ReportSource {
  /** Newest first. Rejects with a message for the user when the port cannot be used. */
  list(): Promise<StoredReport[]>;
  close(): void;
}

class PortTakenError extends Error {
  constructor(port: number) {
    super(
      `Port ${port} is used by another program, or by an incompatible performance-engine version. ` +
        `Stop it, or pass --port and set the same port in the page: initPerfEngine({ agent: { url: "http://127.0.0.1:<port>" } }).`,
    );
  }
}

const toStderr = (message: string): void => void process.stderr.write(`performance-engine: ${message}\n`);

export function createReportSource(port: number, allowOrigins: readonly string[] = [], onNotice: (message: string) => void = toStderr): ReportSource {
  let hub: Hub | null = null;
  /** Last list read from the other process, kept for taking over. */
  let followed: StoredReport[] = [];
  let timer: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  let warned = false;
  let running: Promise<StoredReport[]> | null = null;

  /** Opens our own hub; false when the port is taken. */
  const open = async (): Promise<boolean> => {
    try {
      const opened = await startHub({ port, allowOrigins, seed: followed });
      if (closed) opened.close();
      else hub = opened;
      clearInterval(timer);
      timer = undefined;
      return true;
    } catch (error) {
      const { code, message } = error as NodeJS.ErrnoException;
      if (code === "EADDRINUSE") return false;
      throw new Error(`Cannot listen on 127.0.0.1:${port}: ${message}`);
    }
  };

  const follow = async (): Promise<StoredReport[]> => {
    // Checked on every read: another program may have taken the port since.
    if (!(await isHub(port))) throw new PortTakenError(port);
    followed = await fetchReports(port);
    if (allowOrigins.length > 0 && !warned) {
      warned = true;
      onNotice(
        `Another performance-engine process owns port ${port} and decides which origins may post, so --allow-origin has no effect here. ` +
          `Stop it, or restart it with: ${allowOrigins.map((o) => `--allow-origin ${o}`).join(" ")}`,
      );
    }
    if (timer === undefined && !closed) {
      timer = setInterval(() => void list().catch(() => undefined), FOLLOW_INTERVAL_MS);
      timer.unref();
    }
    return followed;
  };

  const refresh = async (): Promise<StoredReport[]> => {
    // Again when the other process exits between our bind attempt and our request.
    for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
      if (hub || (await open())) return hub?.list() ?? [];
      try {
        return await follow();
      } catch (error) {
        if (error instanceof PortTakenError) throw error;
      }
    }
    throw new Error(`The performance-engine process on port ${port} did not answer. Try again.`);
  };

  // One refresh at a time, or two calls could both try to bind.
  const list = (): Promise<StoredReport[]> => {
    running ??= refresh().finally(() => {
      running = null;
    });
    return running;
  };

  return {
    list,
    close: () => {
      closed = true;
      clearInterval(timer);
      hub?.close();
      hub = null;
    },
  };
}
