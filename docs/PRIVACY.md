# Privacy policy: performance-engine

Applies to the Chrome extension "performance-engine DevTools" (called "Perf Intelligence DevTools" before 0.5.0) and the npm package `performance-engine`, version 0.5.0 and later. Last updated: 2026-12-25.

## Summary

performance-engine is a developer tool. The extension keeps what it measures in your browser. There is no server, account, analytics, telemetry or advertising. Data leaves your machine only when you share it: a file you export, text you copy, or, if you set up the npm package for a coding agent, the reports that agent reads.

The sections below describe the extension. The package is covered in [The npm package and coding agents](#the-npm-package-and-coding-agents).

## What the extension reads

Only while you use it, and only on the tab you inspect:

| Source | What | When |
|--------|------|------|
| The engine inside the page (your app's own copy, or the one you injected on a site you enabled) | Performance events: interactions (CSS-like target descriptors such as `button#save`, short labels), long tasks with script attribution, network requests (sanitized URL: path plus query parameter **names**, no values), React render timings and component names, Web Vitals, computed insights | Streamed only while the performance-engine panel is open for that tab |
| Chrome DevTools APIs (`chrome.devtools.network`, `chrome.devtools.inspectedWindow`) | Request timings and sizes, Performance API entries (long tasks / frames, event timing, paints, layout shifts), page origin, URL and title | Only while the panel is open |
| The page DOM, for the accessibility audit | Element tag names, ids, ARIA attributes, a CSS path, a redacted opening tag, a ≤ 60-character text preview of non-form elements | Only when you run or enable the audit in the Accessibility tab |
| The relay content script | `location.origin` and `document.title` of the active tab | Only when you open the toolbar popup |

The extension never reads form field values, input text, contenteditable content, cookies, storage of the page, request or response bodies, or request headers. URL paths, element ids and component names are kept as they are, so a path such as `/users/jane` shows that name. A failed request keeps only its kind (`aborted`, `timeout`, `network error` or the HTTP status), not the error text. Page URLs in reports and exports are reduced to origin and path (no query string or fragment).

## What is stored, where, and for how long

All storage is local to your Chrome profile (`chrome.storage`, the panel's own `localStorage`). Nothing is synced.

| Storage | Content | Lifetime |
|---------|---------|----------|
| `chrome.storage.session` | Per tab: the engine's last HELLO and snapshot (trimmed), page URL (origin and path), so the panel survives the background service worker restarting. Pending "Enable on this site" requests (origin, tab id) for at most 5 minutes | Cleared when the tab closes or navigates, and when Chrome exits |
| `chrome.storage.local` | Your performance budgets, which sites have the injected engine enabled (origins only), whether you have seen the "Getting started" guide | Until you change them or remove the extension |
| Panel `localStorage` | Your chosen accessibility standard (for example WCAG 2.2 AA) | Until you remove the extension |

## What leaves your browser

Nothing, unless you do it:

- **Export** writes a JSON file to your disk (snapshot, insight history, Web Vitals, last accessibility audit). It contains the same sanitized data the panel shows. Review it before sharing.
- **Copy as Markdown / Copy summary** puts a text report on your clipboard (insight details, metrics, page origin and path).

The extension makes no network requests of its own. It loads only its own packaged files.

## The npm package and coding agents

The package runs inside your own app. It records the performance events described above in the page's memory and has no server to send them to. Your code can read them and forward them wherever you choose.

### `performance-engine <url>`

This command opens the address you give it in your installed Chrome, Chromium or Edge and prints a report in your terminal. The report never passes through a server.

- The browser gets a new, temporary profile. It does not use your own profile, cookies or keychain. If you sign in to the app there, that sign-in is stored in the temporary profile.
- The profile is in your system's temporary folder, in a folder named `performance-engine-…`, and is deleted when the command ends, also after Ctrl+C. If the process is killed with `kill -9`, the profile stays until the next time you run the command.
- The command talks to the browser over a private pipe. No port is opened.
- The command itself makes no network requests. The page does what it always does. `npx` downloads the package from npm.

### Agent reports from your app

These are on if you import `performance-engine/auto` (localhost only) or pass `agent: true` to `initPerfEngine`.

| Step | What happens |
|------|--------------|
| Page to your machine | The page posts a report to `127.0.0.1:4777`. Only addresses on your machine are allowed. If no agent server is running, nothing receives it |
| What a report holds | Findings, timings, component names, element descriptors such as `button#save`, names you gave to actions, and URLs with query parameter names but no values |
| What it leaves out | Button labels, the page title, raw error text, query values and everything the engine never reads |
| On your machine | `performance-engine mcp` and `performance-engine report` keep the last 20 sessions in memory until they exit. Nothing is written to disk. Other programs on your machine could read the reports while the server runs |
| Agent to its model provider | A coding agent sends what it reads to the company that runs its model, under that company's terms. This is the one automatic way for the data to leave your machine, and it happens only if you connect an agent |

Leave out the import and the `agent` option to keep this off.

## Permissions and why they are needed

| Permission | Why |
|------------|-----|
| `storage` | Keep per-tab state across service-worker restarts, your budgets and the list of sites you enabled (see above) |
| `scripting` | Register the injected engine (`vendor/perf-engine.inject.js`) as a content script, only on sites you enable |
| `optional_host_permissions: <all_urls>` | Requested **per site** at runtime, only when you click "Enable on this site". Chrome asks you first, for that one site. You can remove it from Site settings in the panel, from the toolbar popup, or from `chrome://extensions` |
| Content script on all pages (`contentScript.js`) | A ~70-line relay. It forwards messages that an engine already running in the page posts with `source: "perf-engine"` to the panel, forwards panel commands back, and answers the toolbar popup with the page's origin and title. It reads nothing else, injects nothing and changes nothing on the page. Chrome lists it as "Read and change your data on all websites" at install |

### Why the relay is declared for all pages

Apps that bundle the engine through the npm package (app mode) must work on any origin, including `localhost` and staging hosts, without asking for site access first. Messages from the page reach an extension only through a content script, and Chrome runs content scripts, static or registered at runtime, only where the extension has host access. So the alternatives cost the same warning or break app mode:

- Registering the relay only for granted sites removes the warning but makes app mode require a per-site grant, the friction the npm integration exists to avoid.
- `externally_connectable` can't match all sites, and the page would need to know the extension id.
- Reading the engine through `chrome.devtools.inspectedWindow.eval` polling (no content script at all) would work while DevTools is open, but it needs an engine API and protocol change. It is a candidate for a later version, after which the relay and the broad install warning could go.

The relay does nothing until a page engine talks to it, and engine data only streams while a panel is attached.

## Children, sale of data, contact

The extension is a developer tool, not directed at children. The project receives no data, so none is sold or shared with third parties. Questions or reports: open an issue at <https://github.com/ezhillragesh/performance-engine/issues> (security issues: see `SECURITY.md`).
