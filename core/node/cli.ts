#!/usr/bin/env node
/** `npx performance-engine`: `<url>` opens a page and reports on it; the `mcp` server; the one-shot `report`. */

import { DEFAULT_AGENT_PORT } from "../report/loopback.js";
import { isUnfinished } from "../report/report.js";
import { ENGINE_VERSION } from "../types/protocol.js";
import { DEFAULT_HEADLESS_WAIT_S, DEFAULT_LAUNCH_WAIT_S, EXIT_NO_BROWSER, launch, LaunchError, type LaunchOptions } from "./launch.js";
import { serveMcp } from "./mcp.js";
import { createReportSource, type ReportSource } from "./source.js";
import { byOrigin, describeReports, parseOrigin, setupHelp } from "./text.js";
import { isHttpOrigin, type StoredReport } from "./validate.js";

const DEFAULT_WAIT_S = 30;
const MAX_WAIT_S = 3600;
const POLL_MS = 250;
/** The page analyses every 2 s: wait for one quiet round, so that a finding is complete. */
const SETTLE_MS = 2500;

const EXIT_OK = 0;
const EXIT_FAILED = 1;
const EXIT_NOTHING_ARRIVED = 2;
/** The report was printed, but a request that an interaction started was still open. 3 is EXIT_NO_BROWSER. */
const EXIT_UNFINISHED = 4;

const HELP = `performance-engine ${ENGINE_VERSION}
Explains slow interactions in a web app.

Usage:
  performance-engine <url> [options]    Open the page in Chrome, use it, get the report. No install needed
  performance-engine report [options]   Wait for an interaction, print the report, exit
  performance-engine mcp [options]      MCP server for coding agents (stdio)

<url>, for example http://localhost:5173:
  --wait <seconds>         Finish after this time (without a terminal: ${DEFAULT_LAUNCH_WAIT_S}, headless: ${DEFAULT_HEADLESS_WAIT_S})
  --headless               No window. Nobody clicks, so this only covers loading the page
  --json                   Print the report as JSON
  --chrome <path>          Program file of the Chrome, Chromium or Edge to use
  It gets a temporary profile, so sign in there if the app needs it.
  React production builds have no render timings; use a development build for those.

report and mcp read reports that the app sends when its browser entry file starts with:
  import "performance-engine/auto";

report:
  --wait <seconds>         How long to wait for an interaction (default ${DEFAULT_WAIT_S}, 0 = do not wait)
  --json                   Print the report as JSON
  --origin <origin>        Only this app, e.g. http://localhost:5173

report and mcp:
  --port <port>            Port on 127.0.0.1 (default ${DEFAULT_AGENT_PORT})
  --allow-origin <origin>  Also accept reports from this origin (repeatable)

  --help, --version

Exit codes: 0 report printed, 1 error, 2 no report arrived, ${EXIT_NO_BROWSER} no browser found,
${EXIT_UNFINISHED} report printed but a request was still pending. 0 does not mean that the page is fast: read the report.
Reports stay in memory on this machine. Guide for agents: node_modules/performance-engine/llms.txt
`;

class UsageError extends Error {}

interface Options {
  wait: number;
  json: boolean;
  origin?: string;
  port: number;
  allowOrigins: string[];
}

function wholeNumber(name: string, value: string, min: number, max: number): number {
  const number = /^\d{1,6}$/.test(value) ? Number(value) : NaN;
  if (!(number >= min && number <= max)) throw new UsageError(`${name} must be a whole number from ${min} to ${max}.`);
  return number;
}

/** `--name=value` as two arguments. */
function splitArgs(args: readonly string[]): string[] {
  return args.flatMap((arg) => {
    const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
    return eq < 0 ? [arg] : [arg.slice(0, eq), arg.slice(eq + 1)];
  });
}

/** Anything with a scheme, a port, a path or a dot is meant as an address. */
const looksLikeAddress = (arg: string): boolean => !arg.startsWith("-") && /[:/.]/.test(arg);

function parsePageUrl(value: string): URL {
  let url: URL | undefined;
  try {
    url = new URL(value);
  } catch {
    // reported below
  }
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) {
    throw new UsageError(`${value} is not an http:// or https:// address. Example: http://localhost:5173`);
  }
  return url;
}

function parseLaunch(args: readonly string[]): LaunchOptions & { json: boolean } {
  const rest = splitArgs(args);
  let url: URL | undefined;
  const options: Omit<LaunchOptions, "url"> & { json: boolean } = { headless: false, json: false };
  while (rest.length > 0) {
    const name = rest.shift()!;
    if (name === "--json") options.json = true;
    else if (name === "--headless") options.headless = true;
    else if (name === "--wait" || name === "--chrome") {
      const value = rest.shift();
      if (value === undefined || value.startsWith("--")) throw new UsageError(`${name} needs a value.`);
      if (name === "--wait") options.wait = wholeNumber(name, value, 1, MAX_WAIT_S);
      else options.chrome = value;
    } else if (name.startsWith("-")) throw new UsageError(`Unknown option: ${name}`);
    else if (url) throw new UsageError("Only one address at a time.");
    else url = parsePageUrl(name);
  }
  if (!url) throw new UsageError("An address is missing. Example: http://localhost:5173");
  return { ...options, url };
}

function parseOptions(command: "mcp" | "report", args: readonly string[]): Options {
  const options: Options = { wait: DEFAULT_WAIT_S, json: false, port: DEFAULT_AGENT_PORT, allowOrigins: [] };
  const rest = splitArgs(args);
  while (rest.length > 0) {
    const name = rest.shift()!;
    const value = (): string => {
      const next = rest.shift();
      if (next === undefined || next.startsWith("--")) throw new UsageError(`${name} needs a value.`);
      return next;
    };
    if (name === "--port") options.port = wholeNumber(name, value(), 1, 65535);
    else if (name === "--allow-origin") {
      const origin = value();
      if (!isHttpOrigin(origin)) throw new UsageError("--allow-origin must be an exact origin such as https://staging.example.com.");
      options.allowOrigins.push(origin);
    } else if (command === "report" && name === "--json") options.json = true;
    else if (command === "report" && name === "--wait") {
      // `--wait` alone means the default.
      if (rest[0] !== undefined && !rest[0].startsWith("--")) options.wait = wholeNumber(name, value(), 0, MAX_WAIT_S);
    } else if (command === "report" && name === "--origin") {
      const origin = parseOrigin(value());
      if (!origin) throw new UsageError("--origin must be an address such as http://localhost:5173.");
      options.origin = origin;
    } else throw new UsageError(`Unknown option for ${command}: ${name}`);
  }
  return options;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Returns once the newest session has an interaction and went quiet, or when time is up. */
async function waitForReports(source: ReportSource, options: Options): Promise<StoredReport[]> {
  const deadline = Date.now() + options.wait * 1000;
  for (;;) {
    const reports = byOrigin(await source.list(), options.origin);
    const newest = reports[0];
    const ready = newest !== undefined && newest.report.totals.interactions > 0 && !isUnfinished(newest.report) && Date.now() - newest.receivedAt >= SETTLE_MS;
    const left = deadline - Date.now();
    if (ready || left <= 0) return reports;
    await sleep(Math.min(POLL_MS, left));
  }
}

async function runReport(source: ReportSource, options: Options): Promise<number> {
  if (options.wait > 0) process.stderr.write(`Waiting up to ${options.wait}s for an interaction in the page (127.0.0.1:${options.port})...\n`);
  const reports = await waitForReports(source, options);
  const newest = reports[0];
  if (!newest) {
    process.stderr.write(`${options.origin ? `Nothing arrived from ${options.origin}.\n` : ""}${setupHelp(options.port)}\n`);
    return EXIT_NOTHING_ARRIVED;
  }
  process.stdout.write(`${options.json ? JSON.stringify(newest.report, null, 2) : describeReports(reports, {})}\n`);
  return isUnfinished(newest.report) ? EXIT_UNFINISHED : EXIT_OK;
}

async function runLaunch({ json, ...options }: LaunchOptions & { json: boolean }): Promise<number> {
  const reports = await launch(options);
  const newest = reports[0];
  if (!newest) {
    process.stderr.write("The page sent no report. It may have been closed too early, or it never finished loading.\n");
    return EXIT_NOTHING_ARRIVED;
  }
  process.stdout.write(`${json ? JSON.stringify(newest.report, null, 2) : describeReports(reports, {})}\n`);
  return isUnfinished(newest.report) ? EXIT_UNFINISHED : EXIT_OK;
}

async function main(argv: readonly string[]): Promise<number> {
  const [command, ...args] = argv;
  if (command === "--version" || command === "-v") {
    process.stdout.write(`${ENGINE_VERSION}\n`);
    return EXIT_OK;
  }
  if (command === undefined || argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(HELP);
    return command === undefined ? EXIT_FAILED : EXIT_OK;
  }
  if (command !== "mcp" && command !== "report" && argv.some(looksLikeAddress)) return runLaunch(parseLaunch(argv));
  if (command !== "mcp" && command !== "report") throw new UsageError(`Unknown command: ${command}`);

  const options = parseOptions(command, args);
  const source = createReportSource(options.port, options.allowOrigins);
  try {
    if (command === "report") return await runReport(source, options);
    await serveMcp({ source, port: options.port, input: process.stdin, output: process.stdout });
    return EXIT_OK;
  } finally {
    source.close();
  }
}

// The reader went away (`| head`, a closed client): nothing left to do.
process.stdout.on("error", () => process.exit(EXIT_OK));

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`performance-engine: ${message}\n${error instanceof UsageError ? "Run performance-engine --help for usage.\n" : ""}`);
    process.exitCode = error instanceof LaunchError ? error.exitCode : EXIT_FAILED;
  },
);
