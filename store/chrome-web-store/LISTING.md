# Chrome Web Store listing kit

Everything the Chrome Web Store developer dashboard asks for, ready to paste. Upload the zip from `npm run package:extension` (`dist-extension/performance-engine-devtools-<version>.zip`).

## Store listing tab

**Name** (from the manifest, max 75 chars): performance-engine DevTools

**Summary** (manifest `description`, max 132 chars):

> Explains slow clicks: traces from interaction to requests and React renders, with cause and fix. Web Vitals, accessibility audit.

**Category:** Developer Tools  **Language:** English

**Description:**

```text
Find out which click was slow, and why.

performance-engine adds a panel to Chrome DevTools. It links each interaction to the requests, long tasks and React renders that followed it, and explains the delay with the measurements behind it.

Example, from a page with a 900 ms endpoint:
"First render after click on button#load-invoices took 919 ms. Cause: The UI waited for /api/invoices?limit (902 ms) before Invoices could render."

WHAT IT SHOWS
• Insights: ten rules for slow interactions, requests that hold up rendering, long tasks, typing lag, render bursts, wasted renders, slow components, state thrashing and failed budgets. Each finding has a severity, a cause, evidence and a standard suggestion for fixing it.
• Traces and Timeline: the requests, long tasks and renders of each interaction on a time axis.
• Components: render counts, wasted renders and render time per React component.
• Network and Web Vitals: LCP, INP, CLS, FCP and TTFB, with the element or interaction responsible.
• Accessibility: automated checks for WCAG 2.0, 2.1 and 2.2, with how to fix each finding. Automated checks find only part of all accessibility problems.
• Copy a finding as Markdown, or export the session as JSON.

HOW TO USE IT
1. On any site: open DevTools and pick the performance-engine tab. You get requests, long tasks, Web Vitals and the accessibility audit.
2. For traces and React renders on a site: click "Enable on this site". Chrome asks for access to that site only, and you can remove it at any time.
3. In your own app: install the npm package "performance-engine", and the panel connects to it.

GOOD TO KNOW
• React reports render times in development and profiling builds only. On production sites you see render counts.
• Work that starts within about 120 ms of a click can be credited to it even if it is unrelated.
• Render tracking works with React only. Apps inside iframes are not inspected.
• Chrome says the extension can read data on all websites, because a small relay script connects apps that use the npm package to the panel. The privacy policy explains what it does.

PRIVACY
No account, server or analytics. The extension sends nothing anywhere. It does not read form values, cookies, or request and response bodies, and it removes query values from URLs. Data leaves your browser only if you export or copy it.

Open source (MIT): https://github.com/ezhillragesh/performance-engine
Demo page: https://ezhillragesh.github.io/performance-engine/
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

> Shows web developers why interactions on the page they are inspecting are slow (traces, insights, Web Vitals and an accessibility audit) in a Chrome DevTools panel.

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
