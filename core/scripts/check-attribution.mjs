/**
 * Attribution on an ordinary React app, in a real browser.
 *
 * Bundles one small app (no demo code) with the engine from source, in a
 * development and a production build, drives it with Playwright and checks
 * which interaction the engine blames. Unit tests cannot cover this: event
 * order, React's scheduler and body streaming only exist in a browser.
 *
 *   node scripts/check-attribution.mjs [case ...] [--dev | --prod] [--throttle=4] [--verbose]
 *
 * React and Playwright come from ../demo/node_modules (core depends on neither).
 */
import { createRequire } from "node:module";
import http from "node:http";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const coreDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const demoDir = path.resolve(coreDir, "../demo");
const args = process.argv.slice(2);
const verbose = args.includes("--verbose");
/** CPU slowdown applied by the browser, to imitate a slow machine. */
const throttle = Number(args.find((a) => a.startsWith("--throttle="))?.split("=")[1] ?? 1);

function stop(message) {
  console.error(`check-attribution: ${message}`);
  process.exit(1);
}

const fromDemo = createRequire(path.join(demoDir, "package.json"));
let chromium;
try {
  ({ chromium } = fromDemo("playwright"));
  fromDemo.resolve("react-dom/client");
} catch {
  stop("React and Playwright are taken from demo/node_modules. Run `npm run setup` in the repository root first.");
}
if (!existsSync(chromium.executablePath())) stop("Playwright has no Chromium. Run `npm run e2e:install` in demo/ first.");

// ── The app ──────────────────────────────────────────────────────────

const APP = `
import { initPerfEngine, instrumentReact } from "ENGINE";
instrumentReact();
window.perf = initPerfEngine({ analysisIntervalMs: 200 });
const React = require("react");
const { createRoot } = require("react-dom/client");
const { useState, useTransition, useRef } = React;
const busy = (ms) => { const end = performance.now() + ms; while (performance.now() < end); };

function Row({ i, cost }) { busy(cost); return <li>{i}</li>; }
function List({ items, cost }) { return <ul>{items.map((i) => <Row key={i} i={i} cost={cost} />)}</ul>; }

function Search() {
  const [q, setQ] = useState("");
  const [items, setItems] = useState([]);
  const load = async () => setItems(await (await fetch("/api/items")).json());
  return <section><input id="q" aria-label="Search" value={q} onChange={(e) => setQ(e.target.value)} /><button id="load" onClick={load}>Load items</button><List items={items} cost={0.1} /></section>;
}
function SlowList() {
  const [items, setItems] = useState([]);
  return <section><button id="slow-list" onClick={async () => setItems(await (await fetch("/api/items")).json())}>Slow list</button><List items={items} cost={3.5} /></section>;
}
function SlowBody() {
  const [items, setItems] = useState([]);
  return <section><button id="slow-body" onClick={async () => { const r = await fetch("/api/slow-body"); setItems(await r.json()); }}>Slow body</button><List items={items} cost={0} /></section>;
}
function Debounced() {
  const [text, setText] = useState("");
  const timer = useRef(0);
  return <section><button id="debounce" onClick={() => { clearTimeout(timer.current); timer.current = setTimeout(() => setText("saved"), 100); }}>Debounced</button><Status text={text} /></section>;
}
function Status({ text }) { return <i>{text}</i>; }
function Chat({ id, read }) {
  const [text, setText] = useState("");
  const [draft, setDraft] = useState("");
  const send = async () => { let all = ""; await read(await fetch("/api/chat"), (part) => { all += part; setText(all); }); };
  return <section><button id={id} onClick={send}>Send</button><input id={id + "-draft"} value={draft} onChange={(e) => setDraft(e.target.value)} /><Message id={id} text={text} /></section>;
}
const Message = React.memo(function Message({ id, text }) { return <p id={id + "-text"}>{text}</p>; });
async function readRaw(response, onPart) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  for (;;) { const { done, value } = await reader.read(); if (done) return; onPart(decoder.decode(value)); }
}
async function readPiped(response, onPart) {
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  for (;;) { const { done, value } = await reader.read(); if (done) return; onPart(value); }
}
function Filter() {
  const [shown, setShown] = useState(0);
  const [pending, start] = useTransition();
  return <section><button id="transition" onClick={() => start(() => setShown(shown + 1))}>{pending ? "…" : "Filter"}</button><SlowTree shown={shown} /></section>;
}
const SlowTree = React.memo(function SlowTree({ shown }) { return <ul id="tree" data-shown={shown}>{shown > 0 && Array.from({ length: 120 }, (_, i) => <Row key={i} i={i} cost={3} />)}</ul>; });
function Big() {
  const [open, setOpen] = useState(false);
  return <section><button id="big" onClick={() => setOpen(true)}>Open</button><ul>{open && Array.from({ length: 2500 }, (_, i) => <Row key={i} i={i} cost={0} />)}</ul></section>;
}
function Clock() {
  const [n, setN] = useState(0);
  window.tick = () => setN((v) => v + 1);
  return <b id="clock">{n}</b>;
}
createRoot(document.getElementById("root")).render(<main><Search /><SlowList /><SlowBody /><Debounced /><Chat id="chat" read={readRaw} /><Chat id="piped" read={readPiped} /><Filter /><Big /><Clock /></main>);
`;

async function bundle(mode) {
  const result = await build({
    stdin: { contents: APP.replace("ENGINE", path.join(coreDir, "index.ts").replaceAll("\\", "/")), loader: "jsx", resolveDir: demoDir },
    bundle: true,
    write: false,
    format: "iife",
    minify: mode === "production",
    // Component names must survive so the assertions can read them.
    keepNames: true,
    define: { "process.env.NODE_ENV": JSON.stringify(mode) },
    logLevel: "error",
  });
  return result.outputFiles[0].text;
}

// ── The server ───────────────────────────────────────────────────────

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const CHUNKS = 32;
const CHUNK_GAP_MS = 90;

async function handle(scripts, req, res) {
  const { pathname } = new URL(req.url, "http://localhost");
  if (pathname in scripts) return void res.setHeader("content-type", "text/javascript").end(scripts[pathname]);
  if (pathname === "/api/items") {
    await wait(600);
    return void res.setHeader("content-type", "application/json").end(JSON.stringify(Array.from({ length: 60 }, (_, i) => i)));
  }
  if (pathname === "/api/slow-body") {
    res.writeHead(200, { "content-type": "application/json" }).write("[");
    await wait(700);
    return void res.end("1,2,3]");
  }
  if (pathname === "/api/race") {
    let body = "";
    for await (const chunk of req) body += chunk;
    res.writeHead(200, { "content-type": "text/plain" }).flushHeaders();
    await wait(Number(body));
    return void res.end("done");
  }
  if (pathname === "/api/chat") {
    res.writeHead(200, { "content-type": "text/plain" }).flushHeaders();
    for (let i = 0; i < CHUNKS; i += 1) {
      await wait(CHUNK_GAP_MS);
      res.write(`w${i} `);
    }
    return void res.end();
  }
  const name = pathname === "/production" ? "/production.js" : "/development.js";
  res.setHeader("content-type", "text/html").end(`<!doctype html><div id="root"></div><script src="${name}"></script>`);
}

// ── Cases ────────────────────────────────────────────────────────────

const renders = (s, name) => s.events.filter((e) => e.type === "render" && e.componentName === name);
const trigger = (s, traceId) => {
  const t = s.traces.find((x) => x.traceId === traceId)?.trigger;
  return t ? `${t.eventType} ${t.target}` : "none";
};
/** Every render of `name` is blamed on `expected`. */
function allFrom(s, name, expected) {
  const list = renders(s, name);
  if (list.length === 0) return `${name} never rendered`;
  const got = {};
  for (const r of list) got[trigger(s, r.traceId)] = (got[trigger(s, r.traceId)] ?? 0) + 1;
  return Object.keys(got).length === 1 && got[expected] ? null : `renders of ${name}: expected ${expected}, got ${JSON.stringify(got)}`;
}
const has = (s, type) => (s.insights.some((i) => i.issueType === type) ? null : `no ${type} insight`);
const hasNot = (s, type) => {
  const hit = s.insights.find((i) => i.issueType === type);
  return hit ? `unexpected ${type}: ${hit.message}` : null;
};
const lastChunk = (id) => (page) => page.waitForFunction(([sel, end]) => document.querySelector(sel).textContent.includes(end), [`#${id}-text`, `w${CHUNKS - 1} `]);

const CASES = {
  "type then click": {
    async run(page) {
      await page.click("#q");
      await page.keyboard.type("abc", { delay: 30 });
      await wait(200);
      await page.click("#load");
      await page.waitForSelector("section li");
    },
    check: (s) => [allFrom(s, "Row", "click button#load"), has(s, "network-blocking-render"), hasNot(s, "keystroke-render-loop")],
  },
  "200 ms render after a response": {
    async run(page) {
      await page.click("#slow-list");
      await page.waitForSelector("section li");
    },
    check: (s) => [
      allFrom(s, "Row", "click button#slow-list"),
      has(s, "network-blocking-render"),
      s.insights.some((i) => i.issueType === "long-task" && i.source === "React rendering of SlowList") ? null : "long task not named after SlowList",
    ],
  },
  "slow json body": {
    async run(page) {
      await page.click("#slow-body");
      await page.waitForSelector("section li");
    },
    check: (s) => [allFrom(s, "Row", "click button#slow-body"), has(s, "network-blocking-render")],
  },
  "debounced update": {
    async run(page) {
      await page.click("#debounce");
      await page.waitForFunction(() => document.body.textContent.includes("saved"));
    },
    check: (s) => [s.insights.some((i) => /Synchronous work/.test(i.cause)) ? "the handler is blamed for the timer" : null],
  },
  "streamed answer": {
    async run(page) {
      await page.click("#chat");
      await lastChunk("chat")(page);
    },
    check: (s) => [allFrom(s, "Message", "click button#chat"), hasNot(s, "network-blocking-render"), hasNot(s, "budget-exceeded")],
  },
  "streamed answer through a decoder, while typing": {
    async run(page) {
      await page.click("#piped");
      await wait(400);
      await page.click("#piped-draft");
      await page.keyboard.type("next question", { delay: 100 });
      await lastChunk("piped")(page);
    },
    check: (s) => {
      const own = renders(s, "Message").filter((r) => trigger(s, r.traceId) === "click button#piped").length;
      const all = renders(s, "Message").length;
      return [own >= all * 0.8 ? null : `${own} of ${all} Message renders belong to the click that asked`, hasNot(s, "network-blocking-render")];
    },
  },
  "time-sliced transition": {
    async run(page) {
      await page.click("#transition");
      await page.waitForSelector("#tree li");
    },
    check: (s) => [allFrom(s, "Row", "click button#transition")],
  },
  "background update during a transition": {
    async run(page) {
      // Timed inside the page: 125 ms after the click's own commit (the window is 120 ms), from a
      // message task. Timers are made 40 ms late, as on a busy machine, so that the engine's own
      // idle timer has not run yet.
      await page.evaluate(() => {
        const setTimer = window.setTimeout;
        window.setTimeout = (run, ms = 0, ...args) => setTimer(run, ms + 40, ...args);
        document.addEventListener("click", () => {
          const channel = new MessageChannel();
          let from = 0;
          channel.port1.onmessage = () => {
            const now = performance.now();
            from ||= now;
            if (now - from < 125) return channel.port2.postMessage(0);
            window.tickedDuringTransition = document.querySelector("#tree li") === null;
            window.tick();
          };
          channel.port2.postMessage(0);
        }, { once: true });
      });
      await page.click("#transition");
      await page.waitForSelector("#tree li");
      await page.waitForFunction(() => window.tickedDuringTransition !== undefined);
      if (!(await page.evaluate(() => window.tickedDuringTransition))) {
        throw new Error("the transition ended before the background update: nothing was tested");
      }
    },
    check: (s) => [allFrom(s, "Row", "click button#transition"), allFrom(s, "Clock", "none")],
  },
  "overlapping requests to one URL": {
    // The first request ends last: timings must not be swapped.
    async run(page) {
      await page.evaluate(async () => {
        const viaFetch = (ms) => fetch("/api/race", { method: "POST", body: String(ms) }).then((r) => r.text());
        const viaXhr = (ms) =>
          new Promise((resolve) => {
            const xhr = new XMLHttpRequest();
            xhr.open("POST", "/api/race");
            xhr.onloadend = resolve;
            xhr.send(String(ms));
          });
        for (const send of [viaFetch, viaXhr]) {
          const slow = send(500);
          await new Promise((resolve) => setTimeout(resolve, 60));
          await Promise.all([slow, send(100)]);
        }
      });
    },
    check: (s) => {
      const got = s.events.filter((e) => e.type === "network").map((e) => Math.round(e.duration));
      const ok = got.length === 4 && [500, 100, 500, 100].every((ms, i) => got[i] >= ms - 5 && got[i] < ms + 90);
      return [ok ? null : `durations should be about 500, 100, 500, 100; got ${got.join(", ")}`];
    },
  },
  "2,500-row mount": {
    async run(page) {
      await page.click("#big");
      await page.waitForSelector("section li");
    },
    check: (s) => [allFrom(s, "Row", "click button#big"), hasNot(s, "budget-exceeded")],
  },
};

// ── Run ──────────────────────────────────────────────────────────────

const wanted = args.filter((a) => !a.startsWith("--"));
for (const name of wanted) if (!(name in CASES)) stop(`unknown case "${name}". Cases: ${Object.keys(CASES).join(", ")}`);
const modes = ["development", "production"].filter((m) => !(args.includes("--dev") && m !== "development") && !(args.includes("--prod") && m !== "production"));
const started = Date.now();
const scripts = Object.fromEntries(await Promise.all(modes.map(async (m) => [`/${m}.js`, await bundle(m)])));
const server = http.createServer((req, res) => {
  handle(scripts, req, res).catch(() => res.destroy());
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch();
let failed = 0;
try {
  for (const mode of modes) {
    for (const [name, { run, check }] of Object.entries(CASES)) {
      if (wanted.length > 0 && !wanted.includes(name)) continue;
      const page = await browser.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(`page error: ${error.message}`));
      let problems;
      try {
        if (throttle > 1) {
          const cdp = await page.context().newCDPSession(page);
          await cdp.send("Emulation.setCPUThrottlingRate", { rate: throttle });
        }
        await page.goto(`${origin}/${mode}`);
        await page.waitForSelector("#clock");
        await wait(250); // let the first render settle outside every trace
        await page.evaluate(() => window.perf.clear());
        page.setDefaultTimeout(15_000);
        await run(page);
        await wait(350); // long tasks and resource timings arrive after the frame
        const snapshot = await page.evaluate(() => window.perf.getSnapshot());
        problems = [...check(snapshot).filter(Boolean), ...errors];
        if (verbose) for (const i of snapshot.insights) console.log(`       ${i.severity} ${i.confidence} ${i.issueType}: ${i.message} ${i.cause}`);
      } catch (error) {
        problems = [String(error?.message ?? error), ...errors];
      }
      if (problems.length > 0) failed += 1;
      console.log(`  ${problems.length > 0 ? "FAIL" : "ok  "} ${mode.padEnd(11)} ${name}`);
      for (const p of problems) console.log(`         ${p}`);
      await page.close();
    }
  }
} finally {
  await browser.close();
  server.close();
}
console.log(failed > 0 ? `check-attribution: ${failed} failed.` : `check-attribution: all passed in ${Math.round((Date.now() - started) / 1000)} s.`);
process.exit(failed > 0 ? 1 : 0);
