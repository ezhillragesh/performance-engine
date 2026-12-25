/**
 * `performance-engine <url>`: opens the page in an installed browser, puts the
 * engine in before the page's own scripts, and collects its reports while a
 * person uses the page. If the app runs its own engine, that one reports
 * (docs/PROTOCOL.md, "Handoff between two engine copies").
 */

import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { ENGINE_GLOBAL_KEY } from "../runtime/engineGlobal.js";
import { isUnfinished, MAX_REPORT_LIMIT, measuredAnything } from "../report/report.js";
import { cleanText } from "../report/text.js";
import { startBrowser, type Browser, type Params } from "./launchBrowser.js";
import { findChrome } from "./launchChrome.js";
import { isHttpOrigin, readReport, type StoredReport } from "./validate.js";

export const DEFAULT_LAUNCH_WAIT_S = 60;
export const DEFAULT_HEADLESS_WAIT_S = 10;
export const EXIT_NO_BROWSER = 3;
/** Even with a terminal, nobody waits forever. */
const MAX_OPEN_MS = 3600_000;
const POLL_MS = 1000;
/** Lets the browser deliver the last interaction's timings. */
const SETTLE_MS = 500;
/** After Enter: how long to wait for a request that a click started, or for a page that is busy. */
const FINISH_MS = 30_000;
const NAVIGATION_TIMEOUT_MS = 30_000;
const MAX_REPORT_CHARS = 2_000_000;
const MAX_SESSIONS = 20;

const PAGE_LEFT = "The page was closed or left before the final reading, so its last second may be missing.";
const PAGE_BUSY = "The page did not answer the final reading: it was still busy. This is what it reported before, and the slow part may be missing.";

export interface LaunchOptions {
  url: URL;
  headless: boolean;
  /** Seconds; without it a terminal waits for Enter. */
  wait?: number;
  chrome?: string;
}

export class LaunchError extends Error {
  constructor(
    message: string,
    readonly exitCode = 1,
  ) {
    super(message);
  }
}

/** Does not keep Node alive: the running browser does that, and nothing should once it has gone. */
const sleep = (ms: number): Promise<void> => new Promise((resolve) => void setTimeout(resolve, ms).unref());

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function chooseBrowser(options: LaunchOptions): string {
  if (options.chrome !== undefined) {
    if (isExecutable(options.chrome)) return options.chrome;
    throw new LaunchError(`--chrome: ${options.chrome} is not a program that can be run.`, EXIT_NO_BROWSER);
  }
  const found = findChrome({ platform: process.platform, env: process.env, home: homedir() }, isExecutable);
  if (found) return found;
  throw new LaunchError(
    "No Chrome, Chromium or Edge found. Install one, or pass its program file with --chrome <path>. Nothing was downloaded.",
    EXIT_NO_BROWSER,
  );
}

/** Top document only: the script also runs in same-process iframes. */
function pageScript(): string {
  const engine = readFileSync(new URL("./page-engine.js", import.meta.url), "utf8");
  return `if (window === window.top) {\n${engine}\n}`;
}

const READ_REPORT = `(() => {
  const engine = globalThis[${JSON.stringify(ENGINE_GLOBAL_KEY)}];
  if (!engine) return null;
  if (typeof engine.report !== "function") return JSON.stringify({ outdated: String(engine.engineVersion) });
  return JSON.stringify({ origin: location.origin, report: engine.report("json", { limit: ${MAX_REPORT_LIMIT} }) });
})()`;

/** Pages of the browser (the first window, new tabs, sign-in popups) and the latest report of each session. */
class Pages {
  private readonly open = new Set<string>();
  private readonly reports = new Map<string, StoredReport>();
  private polling: Promise<void> | undefined;
  private resolveFirst!: (sessionId: string) => void;
  private resolveClosed!: () => void;
  readonly first = new Promise<string>((resolve) => (this.resolveFirst = resolve));
  /** All windows closed. On macOS the browser itself keeps running. */
  readonly closed = new Promise<void>((resolve) => (this.resolveClosed = resolve));
  /** Report sessions that answered the latest poll. The others may have done more since. */
  private answered = new Set<string>();
  /** A page that is open did not answer the latest poll. */
  busy = false;
  outdated: string | undefined;
  crashed = false;

  constructor(
    private readonly browser: Browser,
    private readonly script: string,
    private readonly headless: boolean,
  ) {
    browser.onEvent((method, params, sessionId) => this.onEvent(method, params, sessionId));
  }

  async start(): Promise<void> {
    const filter = [{ type: "page" }, { exclude: true }];
    await this.browser.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter });
  }

  private onEvent(method: string, params: Params, sessionId: string | undefined): void {
    if (method === "Target.attachedToTarget") void this.attach(String(params["sessionId"]));
    else if (method === "Target.detachedFromTarget") {
      if (this.open.delete(String(params["sessionId"])) && this.open.size === 0) this.resolveClosed();
    } else if (method === "Inspector.targetCrashed") {
      this.crashed = true;
      this.resolveClosed();
    } else if (method === "Page.javascriptDialogOpening" && this.headless) {
      // Nobody can answer it, and it blocks the page.
      this.browser.send("Page.handleJavaScriptDialog", { accept: false }, sessionId).catch(() => {});
    }
  }

  private async attach(sessionId: string): Promise<void> {
    this.open.add(sessionId);
    try {
      await this.browser.send("Page.enable", {}, sessionId);
      await this.browser.send("Page.addScriptToEvaluateOnNewDocument", { source: this.script }, sessionId);
      await this.browser.send("Runtime.runIfWaitingForDebugger", {}, sessionId);
      this.resolveFirst(sessionId);
    } catch {
      // closed again already
    }
  }

  get isOpen(): boolean {
    return this.open.size > 0;
  }

  /** Reads every open page once. A page that is busy or gone keeps its previous report. */
  poll(): Promise<void> {
    return (this.polling ??= this.readAll().finally(() => {
      this.polling = undefined;
    }));
  }

  private async readAll(): Promise<void> {
    const answered = new Set<string>();
    let busy = false;
    const read = async (id: string): Promise<void> => {
      try {
        const session = await this.read(id);
        if (session !== undefined) answered.add(session);
      } catch {
        if (this.open.has(id)) busy = true;
      }
    };
    await Promise.all(Array.from(this.open, read));
    this.answered = answered;
    this.busy = busy;
  }

  /** Returns the report's session. */
  private async read(sessionId: string): Promise<string | undefined> {
    const reply = await this.browser.send("Runtime.evaluate", { expression: READ_REPORT, returnByValue: true }, sessionId);
    const text = (reply["result"] as { value?: unknown } | undefined)?.value;
    if (typeof text !== "string" || text.length > MAX_REPORT_CHARS) return undefined;
    const value = JSON.parse(text) as { outdated?: unknown; origin?: unknown; report?: unknown } | null;
    if (!value) return undefined;
    if (value.outdated !== undefined) {
      this.outdated = cleanText(value.outdated, 40);
      return undefined;
    }
    if (typeof value.origin !== "string" || !isHttpOrigin(value.origin)) return undefined;
    const report = readReport(value.report, value.origin);
    if (!report) return undefined;
    const previous = this.reports.get(report.sessionId)?.report;
    // "Received" means: when this page last did something.
    const changed = !previous || JSON.stringify([previous.totals, previous.findings]) !== JSON.stringify([report.totals, report.findings]);
    if (!changed && previous) {
      Object.assign(previous, report);
      return report.sessionId;
    }
    this.reports.delete(report.sessionId);
    this.reports.set(report.sessionId, { origin: value.origin, receivedAt: Date.now(), report });
    if (this.reports.size > MAX_SESSIONS) this.reports.delete(this.reports.keys().next().value!);
    return report.sessionId;
  }

  /** An old reading must not pass for a complete one: like every other gap, it has a note and no score. */
  private withGaps(stored: StoredReport): StoredReport {
    if (this.answered.has(stored.report.sessionId)) return stored;
    const note = this.busy ? PAGE_BUSY : PAGE_LEFT;
    return { ...stored, report: { ...stored.report, score: null, incomplete: true, notes: [note, ...stored.report.notes] } };
  }

  /** The page that was asked for and used comes first; pages that measured nothing only count when all did. */
  result(origin: string): StoredReport[] {
    const all = Array.from(this.reports.values(), (stored) => this.withGaps(stored)).reverse();
    const measured = all.filter((r) => measuredAnything(r.report));
    if (measured.length === 0) return all.slice(0, 1);
    const rank = (r: StoredReport): number => (r.report.totals.interactions > 0 ? 2 : 0) + (r.origin === origin ? 1 : 0);
    return measured.sort((a, b) => rank(b) - rank(a) || b.receivedAt - a.receivedAt);
  }
}

function instructions(options: LaunchOptions, seconds: number | undefined): string {
  const address = `${options.url.origin}${options.url.pathname}`;
  if (options.headless) {
    return `Recording ${address} without a window for ${seconds}s. Nobody clicks in it, so this only covers loading the page.\n`;
  }
  const end =
    seconds === undefined
      ? "Do the slow thing in the window, then press Enter here."
      : `Do the slow thing in the window within ${seconds}s. ${process.stdin.isTTY ? "Press Enter here" : "Close the window"} to finish sooner.`;
  return [
    `Opened ${address} in a new browser window with a temporary profile.`,
    "- If the app needs a sign-in, sign in there. The profile is deleted at the end.",
    "- Use a development build if you can: React production builds have no render timings.",
    "",
    end,
    "",
  ].join("\n");
}

/** Resolves on Enter or at the end of input. Never used without a terminal. */
function pressEnter(): { pressed: Promise<void>; stop: () => void } {
  let done!: () => void;
  const pressed = new Promise<void>((resolve) => (done = resolve));
  process.stdin.once("data", done).once("end", done).resume();
  return {
    pressed,
    stop: () => {
      process.stdin.removeListener("data", done).removeListener("end", done);
      process.stdin.pause();
    },
  };
}

const SIGNALS = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 } as const;

/** Opens the page, waits for the person or the clock, returns the reports, the most useful one first. */
export async function launch(options: LaunchOptions): Promise<StoredReport[]> {
  const executable = chooseBrowser(options);
  if (process.platform === "linux" && !options.headless && !process.env["DISPLAY"] && !process.env["WAYLAND_DISPLAY"]) {
    throw new LaunchError("There is no display to open a window on. Use --headless to measure loading only.");
  }

  let interrupt!: (error: LaunchError) => void;
  const interrupted = new Promise<never>((_, reject) => (interrupt = reject));
  interrupted.catch(() => {});
  const handlers = Object.entries(SIGNALS).map(([signal, code]) => {
    let seen = false;
    const handler = (): void => {
      // Asked twice: leave at once. The exit handler of the browser still cleans up.
      if (seen) process.exit(code);
      seen = true;
      interrupt(new LaunchError("Stopped.", code));
    };
    process.on(signal, handler);
    return () => process.removeListener(signal, handler);
  });

  const starting = startBrowser(executable, options.headless);
  try {
    const browser = await Promise.race([starting, interrupted]);
    return await Promise.race([record(browser, options), interrupted]);
  } finally {
    // An interrupt can arrive while the browser is still starting.
    await starting.then(
      (browser) => browser.close(),
      () => {},
    );
    for (const remove of handlers) remove();
  }
}

async function record(browser: Browser, options: LaunchOptions): Promise<StoredReport[]> {
  const pages = new Pages(browser, pageScript(), options.headless);
  const gone = Promise.race([pages.closed, browser.exited]);
  await pages.start();
  const page = await Promise.race([pages.first, gone, sleep(NAVIGATION_TIMEOUT_MS)]);
  if (!page) throw new LaunchError("The browser window closed before the page opened.");
  const opened = await browser.send("Page.navigate", { url: options.url.href }, page, NAVIGATION_TIMEOUT_MS);
  if (typeof opened["errorText"] === "string") {
    throw new LaunchError(`Could not open ${options.url.origin}${options.url.pathname}: ${cleanText(opened["errorText"], 200)}. Is the server running?`);
  }

  const seconds = options.wait ?? (options.headless ? DEFAULT_HEADLESS_WAIT_S : process.stdin.isTTY ? undefined : DEFAULT_LAUNCH_WAIT_S);
  process.stderr.write(instructions(options, seconds));
  const origin = options.url.origin;
  const canPressEnter = process.stdin.isTTY && !options.headless;
  const deadline = seconds === undefined ? undefined : Date.now() + seconds * 1000;

  /** Polls until Enter, the end of the browser, the time limit or `done()`. */
  const recordUntil = async (limit: number, done: () => boolean): Promise<void> => {
    const enter = canPressEnter ? pressEnter() : undefined;
    let finished = false;
    const end = Promise.race([gone, sleep(Math.max(0, limit - Date.now())), ...(enter ? [enter.pressed] : [])]).then(() => {
      finished = true;
    });
    try {
      while (!finished) {
        await Promise.race([end, sleep(POLL_MS)]);
        if (!finished) await Promise.race([end, pages.poll()]);
        if (!finished && done()) return;
      }
    } finally {
      enter?.stop();
    }
  };
  /** One poll may have started before the last event, so the second one counts. */
  const readFinal = async (): Promise<void> => {
    await Promise.race([gone, sleep(SETTLE_MS)]);
    await pages.poll();
    await pages.poll();
  };
  const unfinished = (): boolean => {
    const top = pages.result(origin)[0];
    return pages.busy || (top !== undefined && isUnfinished(top.report));
  };

  await recordUntil(deadline ?? Date.now() + MAX_OPEN_MS, () => false);
  await readFinal();
  const limit = deadline ?? Date.now() + FINISH_MS;
  if (unfinished() && limit > Date.now() && pages.isOpen) {
    const what = pages.busy ? "The page is still busy" : "A request from your last interaction is still pending";
    const left = Math.ceil((limit - Date.now()) / 1000);
    process.stderr.write(`${what}. Waiting up to ${left}s for it.${canPressEnter ? " Press Enter again to print the report now." : ""}\n`);
    await recordUntil(limit, () => !unfinished());
    await readFinal();
  }

  if (pages.crashed) process.stderr.write("The page crashed. This is what was recorded before that.\n");
  const reports = pages.result(origin);
  if (reports.length === 0 && pages.outdated !== undefined) {
    throw new LaunchError(`The page runs its own performance-engine ${pages.outdated}, which cannot report here. Update it to 0.5.0 or later.`);
  }
  return reports;
}
