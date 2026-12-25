/** Text shared by the CLI and the MCP server. */

import { formatReport } from "../report/markdown.js";
import { limitReport, measuredAnything, type ReportOptions } from "../report/report.js";
import type { StoredReport } from "./validate.js";

export function setupHelp(port: number): string {
  return [
    `No page has sent a report to 127.0.0.1:${port}. This says nothing about performance.`,
    "",
    "1. Install performance-engine and make this the first import of the app's browser entry file (it only runs on localhost, in development):",
    '   import "performance-engine/auto";',
    "2. Start the development server and open the app in a browser.",
    "3. If the app was already open, reload it: a page stops trying after about 80 seconds without a listener.",
    "   An app that calls initPerfEngine() itself needs agent: true there, or no agent option when it also imports performance-engine/auto.",
    "   On any other host name than localhost, auto stays off and says so in the browser console.",
    "4. Use the slow part of the app, then ask again.",
    "",
    `Still nothing? Look for a blocked request in the browser console: a strict connect-src policy must allow http://127.0.0.1:${port}.`,
    "Guide: node_modules/performance-engine/llms.txt",
  ].join("\n");
}

function age(receivedAt: number): string {
  const seconds = Math.max(0, Math.round((Date.now() - receivedAt) / 1000));
  return seconds < 120 ? `${seconds}s ago` : `${Math.round(seconds / 60)} min ago`;
}

export function byOrigin(reports: readonly StoredReport[], origin: string | undefined): StoredReport[] {
  return origin === undefined ? reports.slice() : reports.filter((r) => r.origin === origin);
}

/** The newest report in full and the others as one line each. */
export function describeReports(reports: readonly StoredReport[], options: ReportOptions): string {
  const [newest, ...others] = reports;
  if (!newest) return "";
  const lines = [formatReport(limitReport(newest.report, options)).trimEnd(), "", `Last change: ${age(newest.receivedAt)}.`];
  if (others.length > 0) {
    lines.push("", "Other sessions (older):");
    for (const { report, receivedAt } of others) {
      const total = report.findings.length + report.omitted;
      const count = `${total} finding${total === 1 ? "" : "s"}`;
      const state = !measuredAnything(report) ? "nothing measured" : report.incomplete ? `${count}, incomplete data` : count;
      lines.push(`- \`${report.page}\`, session \`${report.sessionId}\`, ${state}, ${age(receivedAt)}`);
    }
  }
  return lines.join("\n");
}

/** Accepts an origin or any URL on it. */
export function parseOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin : null;
  } catch {
    return null;
  }
}
