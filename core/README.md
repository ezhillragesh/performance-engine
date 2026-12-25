# performance-engine

[![npm version](https://img.shields.io/npm/v/performance-engine)](https://www.npmjs.com/package/performance-engine) [![types](https://img.shields.io/npm/types/performance-engine)](https://www.npmjs.com/package/performance-engine) [![license](https://img.shields.io/npm/l/performance-engine)](https://github.com/ezhillragesh/performance-engine/blob/main/core/LICENSE)

**Find out which click made your React app slow, and why.** It links each interaction to the requests,
long tasks and renders that followed, and explains the delay with measurements. No runtime dependencies.

[Live demo](https://ezhillragesh.github.io/performance-engine/) · [API reference](https://github.com/ezhillragesh/performance-engine/blob/main/docs/CORE_API.md) · [DevTools extension](https://github.com/ezhillragesh/performance-engine/blob/main/docs/EXTENSION.md) · [Changelog](https://github.com/ezhillragesh/performance-engine/blob/main/CHANGELOG.md)

![Demo page: a click on Load invoices took 921 ms, because GET /api/invoices took 904 ms and four renders waited for it](https://raw.githubusercontent.com/ezhillragesh/performance-engine/main/docs/images/hero.png)

## Try it without installing

Start your dev server, then run this with your address:

```sh
npx performance-engine http://localhost:5173
```

Your installed Chrome, Chromium or Edge opens the page with a temporary profile. Do the slow thing, press Enter
in the terminal and read the report. Your code does not change. If the app needs a sign-in, sign in there; the
profile is deleted at the end. You need Node 18 or later. Tested on macOS; Windows and Linux are untested.

## Add it to your app

```sh
npm install -D performance-engine
```

```ts
// First line of your browser entry file (src/main.tsx in Vite), above the React imports
import "performance-engine/auto";
```

For Next.js, put the import in `instrumentation-client.ts` in the project root (or in `src/`, if you use it).

The [DevTools extension](https://github.com/ezhillragesh/performance-engine/blob/main/docs/EXTENSION.md) and
coding agents can now read each session. The import runs only on localhost. Under the `production` export
condition, which Vite, webpack and Turbopack apply to production builds, it resolves to an empty module. The
package is ESM only.

## Use it with a coding agent

Paste this into your `AGENTS.md` or `CLAUDE.md`, with your address. It needs nothing installed:

```md
## Slow UI
- Measure before editing: run `npx -y performance-engine http://localhost:5173 --wait 60` and ask me to do the slow thing in the window that opens.
- Read the notes in the report first. An empty report does not mean the page is fast.
- Confirm the cause in the code, make one change, then run it again with the same interaction. It worked if that finding's `key` is gone or its delay is lower.
```

Without a terminal, the command stops after 60 seconds, or after `--wait <seconds>`. Other options:

- `--json` prints the report as JSON.
- `--headless` opens no window. Nobody clicks, so it covers loading the page only.
- `--chrome <path>` picks the browser.

| Exit code | Meaning |
| --- | --- |
| 0 | Report printed. This does not mean that the page is fast |
| 1 | Error |
| 2 | No report arrived |
| 3 | No browser found |
| 4 | Report printed, but a request was still pending |

### MCP server

With `performance-engine/auto` in the app, an agent can read your normal browser session. For Claude Code:

```sh
claude mcp add performance-engine -- npx -y performance-engine mcp
```

For other MCP clients:

```json
{
  "mcpServers": {
    "performance-engine": { "command": "npx", "args": ["-y", "performance-engine", "mcp"] }
  }
}
```

Reload your app, do the slow thing and ask the agent why it was slow. `get_performance_report` lists the
findings, and `get_performance_finding` returns one of them as JSON. Both only read.

The same report is available in a terminal and in the page. Start the command first, then reload the app and
do the slow thing while it waits:

```sh
npx performance-engine report --wait 60
```

```js
__PERF_ENGINE_GLOBAL__.report("markdown")        // browser console, or any tool that can run script
```

A page looks for a listener when it loads, tries again after 5, 15 and 60 seconds, and then stops until you
reload. The failed requests show in the console. A strict `connect-src` policy must allow
`http://127.0.0.1:4777`.

### Read a report

One finding, for a button that loads invoices from an endpoint with a 900 ms delay:

```md
## 1. critical: interaction-render-latency in `button#load-invoices`

- Problem: First render after click on button#load-invoices took 919 ms.
- Delay: 919 ms, confidence 0.87
- Cause: The UI waited for /api/invoices?limit (902 ms) before Invoices could render.
- Fix: Render optimistic/pending UI immediately, prefetch or cache /api/invoices?limit, or move the request off the critical path.
- Evidence: Input to first render (from browser event time): 918.5 ms (threshold 50 ms); traced from the trigger, not matched by time; Request /api/invoices?limit finished before the first render: 902.4 ms
- Timeline: `click button#load-invoices` → `GET /api/invoices?limit 902 ms` → `render Invoices` → `render InvoiceTable` → `render InvoiceRow x8`
- Key: `interaction-render-latency|button#load-invoices|button#load-invoices`
```

- `key` stays the same after a reload, so you can compare before and after.
- `notes` say what is missing, and `pending` lists requests that had not finished.
- `score` is `null` when the data has a gap (`incomplete: true`) or when renders are not tracked. A page
  without React says "No problems found in what was measured".

The package includes a longer guide for agents, `node_modules/performance-engine/llms.txt`.

## Manual setup

Use this instead of `auto` to set budgets, handle results in code, sample production traffic or skip
React. Install it as a normal dependency if it runs in production.

```ts
// src/perf.ts: import this file first in src/main.tsx, above the React imports
import { explainInsight, initPerfEngine, instrumentReact } from "performance-engine";

instrumentReact(); // leave this out if you don't use React
export const perf = initPerfEngine({
  agent: import.meta.env.DEV, // off by default; import.meta.env is Vite's
  budgets: { interactionLatencyMs: 200 },
  onInsights: (insights) => insights.forEach((insight) => console.log(explainInsight(insight))),
});
```

| Option | Default | Purpose |
| --- | --- | --- |
| `agent` | `false` | Send reports to the agent server; addresses on this machine only |
| `budgets` | see below | Limits that decide what counts as slow |
| `sampleRate` | `1` | Share of page loads to record; the others install nothing |
| `maxEvents` | `2000` | Events kept in memory; the oldest go first |
| `analysisIntervalMs` | `2000` | How often new events are analysed |
| `customRules` | `[]` | Your own rules, next to the built-in ones |
| `devtools` | `true` | Connection to the extension |
| `onInsights` | none | Called with the full list when it changes |

Default budgets: interaction latency 200 ms (p75), long task 50 ms, component render 16 ms, 25 renders
per interaction, request 1000 ms, 30% wasted renders. Renders per interaction counts re-renders in the busiest
second and ignores first mounts. The
[API reference](https://github.com/ezhillragesh/performance-engine/blob/main/docs/CORE_API.md) lists every
option, including how to turn off each tracker.

### Read results

```ts
perf.getReport();                     // the short report, as an object
perf.getInsights();                   // every finding with its evidence and event ids
perf.getWebVitals();                  // LCP, INP, CLS, FCP and TTFB with attribution
perf.subscribe((snapshot) => { /* after each analysis with new data */ });
```

`formatReport(report)` returns Markdown. `analyzeEvents(events)` is pure, so it also runs in Node on
exported events.

### Name work that has no click

Route changes, socket messages and timers do not open a trace by themselves:

```ts
import { trackAction } from "performance-engine";

trackAction("open invoice", () => router.push("/invoices/42"));
```

Names appear in DevTools and in reports, so don't put user data in them.

### Other frameworks

Requests, input, long tasks and Web Vitals work without React. Report renders yourself with
`trackRender("ProductGrid", durationMs)`.

## What it finds

| Rule | Reports |
| --- | --- |
| `interaction-render-latency` | 50 ms or more between the input and the first render |
| `slow-interaction` | Latency over budget, as measured by the browser |
| `network-blocking-render` | Renders that waited for a request of 500 ms or more |
| `long-task` | A blocked main thread |
| `interaction-induced-render-burst` | One interaction re-rendering many components |
| `keystroke-render-loop` | Typing that re-renders much of the tree, one finding per typing run |
| `wasted-render` | Re-renders with no change in props, state or context |
| `slow-component` | A component over its render budget |
| `state-thrashing` | State set repeatedly in quick succession |
| `budget-exceeded` | A failed budget that no other finding explains |

Confidence is calculated from the evidence. The suggested fix is the rule's standard advice with your
component and URL filled in.

There is also an accessibility audit, `runA11yAudit(document)`, with 89 rules. It is bundled only if you
import it.

## Limits

- Requests, the responses they return and the React updates an interaction schedules are followed to that
  interaction. Other work that starts within 120 ms of its last activity is credited to it, so an unrelated
  timer can be caught too. A longer `setTimeout` in your handler is missed unless it leads to a followed update.
- Long tasks and browser latency entries are matched to interactions by time, and the evidence says so.
- A streamed response keeps its interaction for 60 seconds. If you type while an answer streams, some renders
  can be credited to the keystroke. Streams rebuilt by hand, such as `new Response(response.body)`, are not
  followed.
- React reports render times in development and profiling builds only. Production builds give counts, and
  render findings are capped at medium severity.
- Metrics that a browser does not support stay `null`. Chromium supports all of them.

## Cost and privacy

`initPerfEngine` with `instrumentReact` is 105 kB minified and 37 kB gzipped (0.5.0, esbuild). Recording and
analysis run while the session is active, whether or not DevTools is open; snapshots are sent to DevTools only
while a panel is open. Memory use is capped, and importing the main entry does nothing until you call it.

There is no server and no telemetry. Form values, request bodies and query values are not recorded; URL paths,
component names and short button labels are. Reports leave the labels out. An agent sends what it reads to its
model provider. See
[PRIVACY.md](https://github.com/ezhillragesh/performance-engine/blob/main/docs/PRIVACY.md).

## License

[MIT](https://github.com/ezhillragesh/performance-engine/blob/main/core/LICENSE) © 2026 Ezhill Ragesh.
The accessibility rules are ported from BarrierBreak eslint-plugin-a11yinspect (MIT); see
`dist/THIRD_PARTY_NOTICES.md`.
