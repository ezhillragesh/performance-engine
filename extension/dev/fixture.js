// Dev-only: generates realistic protocol-v2 HELLO / SNAPSHOT payloads (and DevTools-layer HAR +
// collector data for ?mode=devtools) for dev/preview.html.
// Classic script; exposes window.PerfFixture. Not referenced by manifest.json.
(function () {
  "use strict";

  // Pretend the page has been running for a minute so seeded history has positive timestamps.
  var OFFSET = 60000;
  var now = function () { return performance.now() + OFFSET; };
  var timeOrigin = performance.timeOrigin - OFFSET;

  var DEFAULT_BUDGETS = {
    interactionLatencyMs: 200,
    longTaskMs: 50,
    componentRenderMs: 16,
    rendersPerInteraction: 25,
    networkRequestMs: 1000,
    wastedRenderPct: 30,
  };

  // Seeded, so two loads of the preview show the same session (?seed= picks another one).
  var state = Number(new URLSearchParams(location.search).get("seed")) || 7;
  // ?timings=none: a production React build, which reports renders without their duration.
  var timings = new URLSearchParams(location.search).get("timings") !== "none";
  function random() {
    state = (state + 0x6d2b79f5) | 0;
    var t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  function rand(a, b) { return a + random() * (b - a); }
  function pick(arr) { return arr[Math.floor(random() * arr.length)]; }
  function round(n, d) { var m = Math.pow(10, d || 1); return Math.round(n * m) / m; }

  function create() {
    var sessionId = "sess-" + Math.random().toString(36).slice(2, 10);
    var seq = 0;
    var commit = 0;
    var events = [];
    var dropped = 0;
    var paused = false;
    var budgets = Object.assign({}, DEFAULT_BUDGETS);
    var lastTraceAt = 0;
    var capturedAt = now();

    function id(prefix) { seq += 1; return prefix + "-" + seq.toString(36); }

    function push(ev) {
      ev.sessionId = sessionId;
      events.push(ev);
      return ev;
    }

    var TRIGGERS = [
      { eventType: "click", target: "button#search.primary", label: "Search", action: "search-messages" }, // trackAction() name
      { eventType: "click", target: "button.star", label: "Star message" },
      { eventType: "click", target: "input#sync[type=checkbox]", label: "Toggle sync", action: "toggle-sync" },
      { eventType: "click", target: "a.nav-item", label: "Inbox" },
    ];
    var FIELD = { eventType: "keydown", target: "input#q", label: "Search" };
    var ENDPOINTS = ["/api/messages?q", "/api/messages/star", "/api/search?q", "/api/sync", "/api/folders/inbox"];

    function render(t, traceId, name, ms, extra) {
      return push(Object.assign({ type: "render", eventId: id("r"), traceId: traceId, timestamp: t, componentName: name, durationMs: timings ? round(ms, 2) : 0, phase: "update", source: "react-profiler", commitId: commit }, extra));
    }

    /** One commit of the list: MessageList, its rows and Sidebar. Returns when it ends. */
    function listCommit(t, traceId, rows, listMs) {
      commit += 1;
      render(t, traceId, "MessageList", listMs, { changedProps: ["messages"], stateChanged: true });
      for (var i = 0; i < rows; i++) {
        t += rand(0.2, 1.1);
        var wasted = random() < 0.2;
        render(t, traceId, "MessageRow", rand(0.3, 2.4), { instanceId: "row-" + i, phase: i > rows - 3 ? "mount" : "update", parentComponent: "MessageList", wasted: wasted, changedProps: wasted ? [] : ["message"] });
      }
      render(t + 1, traceId, "Sidebar", rand(1, 4), { parentComponent: "MessageList", wasted: true, changedProps: [] });
      return t + 6;
    }

    function uiEvent(t, traceId, trig, extra) {
      push(Object.assign({ type: "ui", eventId: id("ui"), traceId: traceId, timestamp: t, eventType: trig.eventType, target: trig.target, label: trig.label, domTimestamp: t - rand(1, 8), startsTrace: true }, extra));
    }

    function interaction(t, traceId, trig, name, latency, processing) {
      var delay = round(rand(2, 10));
      push({ type: "interaction", eventId: id("int"), traceId: traceId, timestamp: t, name: name, interactionId: seq, duration: Math.round(latency), inputDelay: delay, processingMs: round(processing), presentationDelay: round(latency - processing - delay), target: trig.target });
    }

    /** A click: handler, optimistic commit, request, list commit. `o` pins values for the seeded examples. */
    function click(t, o) {
      o = o || {};
      var trig = o.trigger || pick(TRIGGERS);
      var traceId = id("trace");
      var task = o.task || rand(52, 95);
      var latency = o.latency || task + rand(20, 60);
      uiEvent(t, traceId, trig);
      if (trig.action) push({ type: "ui", eventId: id("ui"), traceId: traceId, timestamp: t + 0.2, eventType: "action", target: trig.action });
      interaction(t, traceId, trig, "pointerup", latency, task * 0.8);
      push({
        type: "longtask", eventId: id("lt"), traceId: traceId, timestamp: t + 2, duration: round(task), blockingDuration: round(Math.max(0, task - 50)), api: "long-animation-frame",
        // What Chrome reports in a React app: React's own root listener.
        scripts: [{ invoker: "DIV#root.onclick", sourceURL: "http://localhost:5173/node_modules/.vite/deps/react-dom_client.js", sourceFunctionName: "dispatchDiscreteEvent", duration: round(task * 0.75) }],
      });
      commit += 1;
      var at = t + 4 + task * 0.6;
      render(at, traceId, "MessageList", rand(5, 9), { changedProps: ["selected"], stateChanged: true });
      render(at + 1, traceId, "Header", rand(0.5, 1.1), { wasted: true, changedProps: [] });

      var failed = !o.trigger && random() < 0.12;
      var start = t + 2 + task * 0.3;
      var dur = o.request || (failed ? rand(300, 480) : rand(90, 450));
      var status = failed ? pick([500, 503, 0, 404]) : 200;
      var url = o.url || pick(ENDPOINTS);
      push({
        type: "network", eventId: id("net"), traceId: traceId, timestamp: start, url: url, method: url.indexOf("star") >= 0 ? "POST" : "GET",
        duration: round(dur), endTime: start + dur, status: status, fromCache: false, responseSize: status === 200 ? Math.round(rand(800, 64000)) : undefined,
        initiator: "fetch", error: status === 0 ? "network error" : undefined, responseStart: status === 0 ? undefined : start + dur * 0.8,
      });
      if (!failed) listCommit(start + dur + 3, traceId, o.rows || Math.round(rand(2, 4)), o.listMs || rand(4, 12));
      return start + dur;
    }

    /** Four keystrokes in the search field, each re-rendering the list; the last one starts a streamed search. */
    function typing(t) {
      var run = id("run");
      for (var k = 0; k < 4; k++) {
        var traceId = id("trace");
        uiEvent(t, traceId, FIELD, { editable: true, typingRun: run });
        interaction(t, traceId, FIELD, "keydown", rand(56, 88), rand(28, 44));
        listCommit(t + 6, traceId, 12 + k * 4, rand(5, 9));
        if (k === 3) {
          var start = t + 10, end = start + 620;
          push({ type: "network", eventId: id("net"), traceId: traceId, timestamp: start, url: "/api/search?q", method: "GET", duration: 620, endTime: end, status: 200, fromCache: false, responseSize: 18400, initiator: "fetch", responseStart: start + 140, progressive: true });
          [180, 360, 540].forEach(function (at) {
            commit += 1;
            render(start + at, traceId, "SearchResults", rand(1, 3), { changedProps: ["results"], stateChanged: true });
          });
        }
        t += rand(190, 260);
      }
    }

    function background(t, churn) {
      // Auto-refresh with no trace: Clock ticks; for a while Sidebar re-renders along with it.
      commit += 1;
      render(t, undefined, "Clock", rand(0.2, 0.8), { stateChanged: true, changedProps: [] });
      if (churn) render(t + 0.6, undefined, "Sidebar", rand(1, 3), { wasted: true, changedProps: [] });
      if (random() < 0.25) {
        var d = rand(40, 180);
        push({ type: "network", eventId: id("net"), timestamp: t + 2, url: "/api/poll", method: "GET", duration: round(d), endTime: t + 2 + d, status: 200, fromCache: random() < 0.3, responseSize: 312, initiator: "xhr" });
      }
    }

    function trim() {
      events.sort(function (a, b) { return a.timestamp - b.timestamp; });
      if (events.length > 1500) {
        dropped += events.length - 1500;
        events = events.slice(-1500);
      }
    }

    function seed() {
      var start = now() - 45000;
      for (var i = 0; start + i * 1200 < now() - 1500; i++) background(start + i * 1200, i < 11);
      click(start + 2100);
      typing(start + 6200);
      click(start + 11300, { trigger: TRIGGERS[2], url: "/api/sync", task: 88, request: 900, rows: 4 });
      click(start + 15100);
      click(start + 19000);
      click(start + 23400, { trigger: TRIGGERS[1], url: "/api/messages/star", listMs: 24 });
      click(start + 27200);
      click(start + 31500, { trigger: TRIGGERS[3], url: "/api/folders/inbox", task: 200, latency: 278, request: 420, rows: 24, listMs: 28 });
      click(start + 35600);
      click(start + 39400);
      lastTraceAt = now();
      trim();
    }

    function tick() {
      if (paused) return false;
      var t = now() - 1400;
      background(t, false);
      if (now() - lastTraceAt > 2500 && random() < 0.55) {
        click(t - 50);
        lastTraceAt = now();
      }
      trim();
      capturedAt = now();
      return true;
    }

    // ── Insights, traces and summary: the real analyzer ─────────────
    // preview.html loads vendor/perf-analyzer.mjs as window.PerfAnalyzer, so every sentence,
    // number and weight is one the engine produces for these events.

    /** The worst finding of each kind: a short list that still shows every row type. */
    function insights(analyzer) {
      var seen = {};
      return analyzer.analyzeEvents(events, { budgets: budgets }).filter(function (i) {
        if (seen[i.issueType]) return false;
        seen[i.issueType] = true;
        return true;
      });
    }

    /** Engine Web Vitals with attribution: INP points at the slowest interaction. */
    function engineVitals() {
      var ints = events.filter(function (e) { return e.type === "interaction"; });
      var inp = ints.reduce(function (a, e) { return !a || e.duration > a.duration ? e : a; }, null);
      return {
        lcp: 2860, lcpTarget: "img.hero-image", cls: 0.08, inp: inp ? inp.duration : null, fcp: 1240, ttfb: 420, interactions: ints.length,
        attribution: {
          lcp: { target: "img.hero-image", url: "cdn.example.com/img/hero.avif", startTime: 2860 },
          cls: { target: "div.banner", startTime: 3100, value: 0.05 },
          inp: inp ? { name: inp.name, target: inp.target, interactionId: inp.interactionId, startTime: inp.timestamp, inputDelay: inp.inputDelay, processingMs: inp.processingMs, presentationDelay: inp.presentationDelay, traceId: inp.traceId } : undefined,
        },
      };
    }

    seed();

    return {
      hello: function (mode) {
        return {
          source: "perf-engine", version: 2, type: "HELLO", timestamp: now(),
          payload: { sessionId: sessionId, engineVersion: "0.5.0", url: "http://localhost:5173/inbox", title: "Example inbox", timeOrigin: timeOrigin,
            config: { trackEvents: true, trackNetwork: true, trackRenders: true, trackLongTasks: true, trackInteractions: true, react: true, mode: mode === "injected" ? "injected" : "app" } },
        };
      },
      snapshot: function () {
        var A = window.PerfAnalyzer;
        var ins = insights(A);
        var context = A.buildAnalysisContext(events);
        return {
          source: "perf-engine", version: 2, type: "SNAPSHOT", timestamp: now(),
          payload: {
            sessionId: sessionId, engineVersion: "0.5.0", capturedAt: capturedAt, timeOrigin: timeOrigin, paused: paused,
            insights: ins, events: events.slice(), droppedEvents: dropped, traces: A.buildTraceSummaries(context, ins, 100), summary: A.computeSummary(context, ins, budgets), budgets: Object.assign({}, budgets),
            vitals: engineVitals(),
          },
        };
      },
      reset: function () {
        return { source: "perf-engine", version: 2, type: "RESET", timestamp: now(), payload: { sessionId: sessionId } };
      },
      tick: tick,
      setPaused: function (p) { paused = p; },
      clear: function () { events = []; dropped = 0; lastTraceAt = 0; capturedAt = now(); },
      setBudgets: function (b) { Object.keys(DEFAULT_BUDGETS).forEach(function (k) { if (b && typeof b[k] === "number") budgets[k] = b[k]; }); },
    };
  }


  // ── DevTools-only layer data (HAR entries + page collector) ────────
  // Mimics chrome.devtools.network HAR entries and window.__PERF_INTEL_COLLECTOR__.read(cursor)
  // so dev/preview.html?mode=devtools exercises the real panel-side mapping code.

  function createDevtools() {
    var ORIGIN = "http://localhost:5173";
    var har = [];
    var entries = [];
    var seq = 0;
    var interactionId = 1000;
    var longest = [];
    var interactions = 0;
    var vitals = { lcp: 2860, lcpTarget: "img.hero-image", cls: 0.08, inp: null, fcp: 1240, ttfb: 420, interactions: 0 };

    function iso(t) { return new Date(timeOrigin + t).toISOString(); }

    function harEntry(t, url, opts) {
      opts = opts || {};
      var status = opts.status === undefined ? 200 : opts.status;
      var e = {
        startedDateTime: iso(t),
        time: round(opts.time || rand(30, 400)),
        request: { method: opts.method || "GET", url: (opts.cross ? "https://cdn.example.com" : ORIGIN) + url },
        response: { status: status, bodySize: status === 200 ? Math.round(rand(400, 90000)) : 0, _transferSize: opts.cache ? 0 : Math.round(rand(600, 92000)), _error: opts.error || undefined },
        _resourceType: opts.type || "fetch",
        _fromCache: opts.cache ? "memory" : undefined,
      };
      har.push(e);
      return e;
    }

    function push(item) { seq += 1; item.seq = seq; entries.push(item); if (entries.length > 1500) entries.shift(); return item; }

    function recordInp(d) {
      interactions += 1;
      longest.push(d);
      longest.sort(function (a, b) { return b - a; });
      if (longest.length > 10) longest.length = 10;
      vitals.inp = longest[Math.min(longest.length - 1, Math.floor(interactions / 50))];
      vitals.interactions = interactions;
    }

    var TARGETS = ["button#search.primary", "button.star", "input#q", "a.nav-item", "li.message-row.unread"];
    var APIS = ["/api/messages?q&page", "/api/search?q", "/api/folders/inbox", "/api/sync", "/api/messages/star"];

    function interaction(t) {
      interactionId += 7;
      var heavy = random() < 0.4;
      var proc = heavy ? rand(140, 320) : rand(20, 90);
      var inputDelay = rand(2, 24);
      var pres = rand(8, 40);
      var dur = Math.round(inputDelay + proc + pres);
      var target = pick(TARGETS);
      var name = target.indexOf("input") === 0 ? "keydown" : "pointerup";
      push({ kind: "event", name: name, interactionId: interactionId, startTime: t, duration: dur, inputDelay: round(inputDelay), processingMs: round(proc), presentationDelay: round(pres), target: target });
      recordInp(dur);
      if (proc > 50) {
        var ld = proc + rand(10, 30);
        push({
          kind: "loaf", startTime: t + inputDelay - 2, duration: round(ld), blockingDuration: round(Math.max(0, proc - 50)),
          scripts: [{ invoker: target.split(".")[0].toUpperCase() + ".on" + (name === "keydown" ? "keydown" : "click"), sourceURL: ORIGIN + "/assets/index-4f2a.js", sourceFunctionName: "handle" + (name === "keydown" ? "Search" : "Click"), duration: round(proc * 0.9) }],
        });
      }
      var failed = random() < 0.12;
      var status = failed ? pick([500, 503, 0]) : 200;
      harEntry(t + inputDelay + proc * 0.3, pick(APIS), { time: failed ? rand(300, 1400) : rand(80, heavy ? 1300 : 450), status: status, error: status === 0 ? "net::ERR_CONNECTION_RESET" : undefined, method: random() < 0.2 ? "POST" : "GET" });
    }

    function seedPage() {
      var t0 = now() - 48000;
      // Page load: document, scripts, styles, images, fonts.
      harEntry(t0 - 2, "/inbox", { type: "document", time: 460 });
      harEntry(t0 + 470, "/assets/index-4f2a.js", { type: "script", time: 380 });
      harEntry(t0 + 472, "/assets/index-91cc.css", { type: "stylesheet", time: 120, cache: true });
      harEntry(t0 + 880, "/img/hero.avif", { type: "image", time: 1650, cross: true });
      harEntry(t0 + 900, "/fonts/inter.woff2", { type: "font", time: 210, cross: true });
      harEntry(t0 + 1100, "/api/folders", { time: 240 });
      harEntry(t0 + 1120, "/api/messages?folder&page", { time: 780 });
      harEntry(t0 + 1300, "/api/avatar/42", { time: 90, status: 404 });
      push({ kind: "loaf", startTime: t0 + 860, duration: 184, blockingDuration: 118, scripts: [{ invoker: "Window.onload", sourceURL: ORIGIN + "/assets/index-4f2a.js", sourceFunctionName: "bootstrap", duration: 150 }] });
      push({ kind: "loaf", startTime: t0 + 2200, duration: 72, blockingDuration: 0, scripts: [] });
      var t = t0 + 3500;
      while (t < now() - 1500) {
        if (random() < 0.55) interaction(t);
        if (random() < 0.3) harEntry(t + 400, "/api/poll", { type: "xhr", time: rand(40, 160), cache: random() < 0.3 });
        t += rand(1800, 3600);
      }
    }

    seedPage();
    var harCursor = har.length;

    return {
      origin: ORIGIN,
      getHAR: function () { return { entries: har.slice() }; },
      /** New HAR entries since the last call (for onRequestFinished). */
      tick: function () {
        if (random() < 0.6) interaction(now() - 300);
        if (random() < 0.3) harEntry(now() - 200, "/api/poll", { type: "xhr", time: rand(40, 160) });
        var out = har.slice(harCursor);
        harCursor = har.length;
        return out;
      },
      read: function (cursor) {
        return JSON.parse(JSON.stringify({
          v: 2, cursor: seq, entries: entries.filter(function (e) { return e.seq > cursor; }), dropped: 0, vitals: vitals,
          supported: { loaf: true, event: true, lcp: true, cls: true, paint: true, navigation: true, longtask: true },
          timeOrigin: timeOrigin, now: now(), href: ORIGIN + "/inbox", origin: ORIGIN, title: "Example inbox",
        }));
      },
    };
  }

  window.PerfFixture = { create: create, createDevtools: createDevtools };
})();
