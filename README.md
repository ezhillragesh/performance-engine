# performance-engine

[![npm](https://img.shields.io/npm/v/performance-engine)](https://www.npmjs.com/package/performance-engine)
[![CI](https://github.com/ezhillragesh/performance-engine/actions/workflows/ci.yml/badge.svg)](https://github.com/ezhillragesh/performance-engine/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

**Find out which click made your React app slow, and why.** It links each interaction to the requests,
long tasks and renders that followed, and explains the delay with measurements.

![Demo page: a click on Load invoices took 921 ms, because GET /api/invoices took 904 ms and four renders waited for it](./docs/images/hero.png)

## For you

**Try it on your app.** Start your dev server, then run this with your address:

```sh
npx performance-engine http://localhost:5173
```

Chrome opens. Do the slow thing, press Enter in the terminal and read what caused the delay. Your code does
not change. You need Node 18+ and Chrome, Chromium or Edge. Tested on macOS; Windows and Linux are untested.

No app at hand? [Use the demo](https://ezhillragesh.github.io/performance-engine/).

**Keep it in your app.** Install it:

```sh
npm install -D performance-engine
```

```ts
// First line of your browser entry file (src/main.tsx in Vite), above the React imports
import "performance-engine/auto";
```

It runs only on localhost, and Vite leaves it out of production builds.

**See it in Chrome DevTools.** Unzip the extension from the
[latest release](https://github.com/ezhillragesh/performance-engine/releases/latest). In `chrome://extensions`,
turn on **Developer mode**, click **Load unpacked** and pick the folder. Then open the **performance-engine**
tab in DevTools. [Extension guide](./docs/EXTENSION.md)

## For your coding agent

Paste this into your `AGENTS.md` or `CLAUDE.md`, with your address:

```md
## Slow UI
- Measure before editing: run `npx -y performance-engine http://localhost:5173 --wait 60` and ask me to do the slow thing in the window that opens.
- Read the notes in the report first. An empty report does not mean the page is fast.
- Confirm the cause in the code, make one change, then run it again with the same interaction. It worked if that finding's `key` is gone or its delay is lower.
```

If the app has the import above, an MCP server can read each session. In Claude Code:

```sh
claude mcp add performance-engine -- npx -y performance-engine mcp
```

Reload the app after connecting. [Other clients, JSON output and exit codes](./core/README.md#use-it-with-a-coding-agent)

## What you get

Part of the report for a button that loads invoices from an endpoint with a 900 ms delay:

> **First render after click on button#load-invoices took 919 ms.** (critical, confidence 0.87)
>
> **Cause:** The UI waited for /api/invoices?limit (902 ms) before Invoices could render.
>
> **Fix:** Render optimistic/pending UI immediately, prefetch or cache /api/invoices?limit, or move the
> request off the critical path.
>
> **Timeline:** `click button#load-invoices` → `GET /api/invoices?limit 902 ms` → `render Invoices` →
> `render InvoiceTable` → `render InvoiceRow x8`

[Ten rules](./core/README.md#what-it-finds) also cover long tasks, typing lag, wasted renders and slow
components. They have not seen your source code, so treat a fix as a lead.

## Limits

- Requests and React updates are followed to the click that started them. Other work that starts within
  120 ms of an interaction is credited to it, so an unrelated timer can be caught too.
- Long tasks are matched to clicks by time, and the report says so.
- Render tracking needs React, and render times need a development or profiling build.

There is no server and no telemetry. Form values, request bodies and query values are not recorded; URL paths
and component names are. An agent sends what it reads to its model provider. [Privacy](./docs/PRIVACY.md)

## More

- [Package guide](./core/README.md) · [API](./docs/CORE_API.md) · [Guide for agents](./core/llms.txt)
- [How attribution works](./docs/ARCHITECTURE.md#5-trace-model-and-causality) · [All docs](./docs/README.md) · [Changelog](./CHANGELOG.md)
- [When to use React Profiler, React Scan or Chrome DevTools MCP instead](./docs/COMPARISON.md)
- [The story behind it](https://medium.com/@ezhillragesh/i-knew-what-rendered-i-wanted-to-know-which-click-caused-it-fe4c3f85dd6b),
  written when the project was called Perf Intelligence

[MIT](./LICENSE) © 2026 Ezhill Ragesh · [Third-party notices](./THIRD_PARTY_NOTICES.md)
