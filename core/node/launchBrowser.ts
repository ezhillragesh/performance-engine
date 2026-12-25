/**
 * A browser process with a temporary profile, driven over the DevTools pipe
 * (file descriptors 3 and 4), so no port is open. `close()` and, for sudden
 * exits, `closeNow()` end the process and delete the profile.
 */

import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { chromeArgs } from "./launchChrome.js";

export type Params = Record<string, unknown>;
export type EventListener = (method: string, params: Params, sessionId?: string) => void;

export interface Browser {
  send(method: string, params?: Params, sessionId?: string, timeoutMs?: number): Promise<Params>;
  onEvent(listener: EventListener): void;
  /** Resolves when the process has ended, whatever the reason. */
  readonly exited: Promise<void>;
  /** Ends the browser and deletes the profile. */
  close(): Promise<void>;
  /** The same without waiting, for `process.on("exit")`. */
  closeNow(): void;
  readonly profile: string;
}

const PROFILE_PREFIX = "performance-engine-";
const COMMAND_TIMEOUT_MS = 5000;
const START_TIMEOUT_MS = 20_000;
const QUIT_TIMEOUT_MS = 3000;
const PROFILE_TIMEOUT_MS = 3000;

/** Does not keep Node alive: the running browser does that, and nothing should once it has gone. */
const sleep = (ms: number): Promise<void> => new Promise((resolve) => void setTimeout(resolve, ms).unref());

/**
 * A killed process (SIGKILL) cannot clean up. The browser then quits by itself, because its pipe
 * closes, but the profile stays, with any sign-in made in it. The next run deletes it.
 */
export function removeStaleProfiles(folder: string): void {
  for (const name of readdirSync(folder)) {
    const pid = Number(/^performance-engine-(\d+)-\w{6}$/.exec(name)?.[1]);
    if (!pid || isRunning(pid)) continue;
    try {
      rmSync(join(folder, name), { recursive: true, force: true });
    } catch {
      // another user's, or still in use
    }
  }
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export async function startBrowser(executable: string, headless: boolean): Promise<Browser> {
  removeStaleProfiles(tmpdir());
  const profile = mkdtempSync(join(tmpdir(), `${PROFILE_PREFIX}${process.pid}-`));
  const posix = process.platform !== "win32";
  // Own process group (not on Windows): Ctrl+C reaches only us, and a kill reaches the helper processes too.
  const child = spawn(executable, chromeArgs(profile, headless), {
    stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"],
    detached: posix,
    windowsHide: headless,
  });
  const input = child.stdio[3] as Writable;
  const output = child.stdio[4] as Readable;

  let running = true;
  let failure = "";
  let log = "";
  child.stderr!.setEncoding("utf8").on("data", (text: string) => (log = (log + text).slice(-2000)));
  const exited = new Promise<void>((resolve) => {
    const end = (): void => {
      running = false;
      for (const { reject, timer } of pending.values()) {
        clearTimeout(timer);
        reject(new Error("The browser has closed."));
      }
      pending.clear();
      resolve();
    };
    child.once("exit", end);
    child.once("error", (error) => {
      failure = error.message;
      end();
    });
  });

  // ── messages: JSON separated by NUL ──
  const pending = new Map<number, { resolve: (result: Params) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  const listeners: EventListener[] = [];
  let nextId = 0;
  let buffer = "";
  // A closing browser breaks the pipe; `exited` is what reports that.
  input.on("error", () => {});
  output.on("error", () => {});
  output.setEncoding("utf8").on("data", (text: string) => {
    const parts = (buffer + text).split("\0");
    buffer = parts.pop()!;
    for (const part of parts) {
      const message = JSON.parse(part) as { id?: number; result?: Params; error?: { message: string }; method?: string; params?: Params; sessionId?: string };
      if (message.id === undefined) {
        for (const listener of listeners) listener(message.method ?? "", message.params ?? {}, message.sessionId);
        continue;
      }
      const call = pending.get(message.id);
      if (!call) continue;
      pending.delete(message.id);
      clearTimeout(call.timer);
      if (message.error) call.reject(new Error(message.error.message));
      else call.resolve(message.result ?? {});
    }
  });

  const send: Browser["send"] = (method, params = {}, sessionId, timeoutMs = COMMAND_TIMEOUT_MS) =>
    new Promise((resolve, reject) => {
      if (!running) return reject(new Error("The browser has closed."));
      const id = ++nextId;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`The browser did not answer ${method} in time.`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      input.write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
    });

  const kill = (): void => {
    // Also after the main process has gone: helpers of the group may still write to the profile.
    try {
      if (posix && child.pid) process.kill(-child.pid, "SIGKILL");
      else child.kill("SIGKILL");
    } catch {
      // already gone
    }
  };

  let closing: Promise<void> | undefined;
  const browser: Browser = {
    send,
    onEvent: (listener) => void listeners.push(listener),
    exited,
    profile,
    close: () =>
      (closing ??= (async () => {
        // Windows has no process groups: let the browser end its helpers. Elsewhere the kill does, at once.
        if (running && !posix) {
          send("Browser.close").catch(() => {});
          await Promise.race([exited, sleep(QUIT_TIMEOUT_MS)]);
        }
        kill();
        await Promise.race([exited, sleep(QUIT_TIMEOUT_MS)]);
        await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      })()),
    closeNow: () => {
      kill();
      rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    },
  };

  // Installed before the first await, so that no way out leaves a process or a folder behind.
  const onExit = (): void => {
    try {
      browser.closeNow();
    } catch {
      // nothing more to do
    }
  };
  process.once("exit", onExit);
  const close = browser.close;
  browser.close = async () => {
    await close();
    process.removeListener("exit", onExit);
  };

  try {
    await send("Browser.getVersion", {}, undefined, START_TIMEOUT_MS);
    await checkProfileInUse(profile);
    return browser;
  } catch (error) {
    await browser.close();
    const details = log.trim().split("\n").slice(-3).join("\n");
    throw new Error(`Could not start ${executable}: ${failure || (error as Error).message}${details ? `\n${details}` : ""}`);
  }
}

/** Snap and Flatpak browsers can keep the profile in a private folder, which we could not delete. */
async function checkProfileInUse(profile: string): Promise<void> {
  const deadline = Date.now() + PROFILE_TIMEOUT_MS;
  while (readdirSync(profile).length === 0) {
    if (Date.now() >= deadline) {
      throw new Error("it does not use the temporary profile folder (a Snap or Flatpak package?). Choose another browser with --chrome <path>.");
    }
    await sleep(50);
  }
}
