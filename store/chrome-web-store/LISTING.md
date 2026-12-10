# Chrome Web Store listing kit

Everything the Chrome Web Store developer dashboard asks for, ready to paste. Upload the zip from `npm run package:extension` (`dist-extension/perf-intelligence-devtools-<version>.zip`).

## Store listing tab

**Name** (from the manifest): Perf Intelligence DevTools

**Summary** (manifest `description`, max 132 chars):

> Explains slow clicks: causal traces from interaction to requests and React renders, insights, Web Vitals, a11y audit.

**Category:** Developer Tools  **Language:** English

**Description:**

```text
Know why a click was slow, not just that it was.

Perf Intelligence adds a panel to Chrome DevTools that follows each user interaction through everything it caused: the event handler, long tasks, network requests and the React renders that followed. Ten rules read those causal traces and tell you what went wrong, with the evidence and a suggested fix.

Example: "MessageList waited 1091 ms for GET /api/folders/inbox before rendering results. Cause: the list only renders after the request resolves. Fix: render cached results immediately and revalidate, or show a skeleton." Confidence 74%, with the request and the render commit as evidence.

WHAT YOU GET
• Insights: slow interactions, slow interaction-to-render latency, network blocking render, render bursts, keystroke render loops, state thrashing, wasted renders, slow components, long main-thread tasks and budget breaches. Each one has a severity, a cause, evidence and a fix.
• Traces: a waterfall for each click or keystroke, from the handler to the requests and the React commits they triggered.
• Timeline: interactions, the main thread, the network and per-component renders on one zoomable axis.
• Components: render counts, wasted renders and self time per React component.
• Web Vitals: LCP, INP, CLS, FCP and TTFB, with the element or interaction responsible.
• Budgets: set limits for interaction latency, long tasks, render cost and renders per interaction.
• Accessibility: a WCAG 2.2 audit of the page (174 rules), grouped by rule or by WCAG criterion, with how to fix each finding.
• Copy any insight as Markdown for a bug report or PR, or export the whole session as JSON.

THREE WAYS TO USE IT
1. Any site, no setup: open DevTools and the panel reads Chrome's own performance data (long tasks, event timing, layout shifts, network).
2. One click per site: "Enable on this site" injects the engine for full causal traces and React render data. Chrome asks for access to that one site only, and you can remove it any time.
3. In your own app: add the open-source npm package "performance-engine" and the panel connects to it automatically, on localhost, staging or production.

PRIVATE BY DESIGN
No account, no server, no analytics. Nothing you measure leaves your browser unless you export or copy it. Form values, input text, cookies and request bodies are never read. URLs are reduced to origin and path.

Open source (MIT): https://github.com/ezhillragesh/performance-engine
Live demo app to try it on: https://ezhillragesh.github.io/performance-engine/
```

**Graphic assets** (all in this folder):

| Field | File | Size |
|-------|------|------|
| Store icon | `icon-128.png` | 128×128 (96×96 artwork, transparent padding) |
| Screenshots (up to 5) | `screenshot-1-overview.png` … `screenshot-5-accessibility.png` | 1280×800 |
| Small promo tile | `promo-small-440x280.png` | 440×280 |
| Marquee promo tile (optional) | `promo-marquee-1400x560.png` | 1400×560 |

**Official URL / Homepage:** https://github.com/ezhillragesh/performance-engine
**Support URL:** https://github.com/ezhillragesh/performance-engine/issues

## Privacy practices tab

**Single purpose:**

> Shows web developers why interactions on the page they are inspecting are slow (causal traces, insights, Web Vitals and an accessibility audit) in a Chrome DevTools panel.

**Permission justifications:**

| Permission | Justification |
|------------|---------------|
| `storage` | Keeps each inspected tab's latest performance snapshot in session storage so the DevTools panel survives service-worker restarts, and stores the user's performance budgets and the list of sites where they enabled the engine. |
| `scripting` | Registers the extension's packaged performance engine as a content script, only on sites where the user clicked "Enable on this site" and granted access. |
| Host permission (`optional_host_permissions: <all_urls>`) | Optional. It is requested at runtime for one site at a time, only when the user clicks "Enable on this site", so the engine can be injected there. The user can revoke it from the panel, the toolbar popup or chrome://extensions. |
| Content script on all URLs | A small relay with no UI. It forwards messages from a performance engine the page's own developer bundled (npm package "performance-engine") to the DevTools panel. This lets developers use the panel on localhost and staging hosts without granting site access first. It reads nothing on the page except the origin and title, which it sends only when the user opens the toolbar popup. It injects nothing and changes nothing. |

**Remote code:** No, I am not using remote code. All scripts, including the accessibility engines in `vendor/`, are packaged in the extension.

**Data usage:** tick none of the data categories. The extension collects and transmits no user data. Certify all three statements: no sale to third parties, no use unrelated to the single purpose, and no use for creditworthiness or lending.

**Privacy policy URL:** https://github.com/ezhillragesh/performance-engine/blob/main/docs/PRIVACY.md

## Distribution tab

Public, all regions, free.

## Before each submission

1. Bump the version (manifest, `core/package.json`, `ENGINE_VERSION`), run `npm run check` and `npm run package:extension`.
2. Upload the new zip under Package. The listing text and images only need changing when the UI changes. To regenerate the screenshots, serve `extension/` and capture `dev/preview.html?mode=app` at 1280×800.
3. Keep `docs/PRIVACY.md` and the justifications above true whenever the extension reads or stores something new.
