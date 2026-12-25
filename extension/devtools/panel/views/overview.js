import { h, s, replaceChildren, ellipsis, copyButton } from "../dom.js";
import { formatMs, formatPct, formatCount, formatValue, gradeLabel, isNum, pluralize, SEVERITIES, shortUrl, safeMax } from "../format.js";
import { activitySeries, mergeComponentStats, renderTimingMissing } from "../derive.js";
import { sessionMarkdown } from "../report.js";
import { VITALS, rateVital, formatVital, vitalThresholds } from "../vitals.js";

// Budgets that can only be measured with render data from the engine.
const RENDER_BUDGETS = new Set(["componentRenderMs", "rendersPerInteraction", "wastedRenderPct"]);
const NEEDS_ENGINE = "Needs the engine: React renders are recorded inside the page.";
const BUDGET_STATUS = { pass: "Within limit", warn: "Close to limit", fail: "Over limit", "no-data": "No data" };
const VITAL_RATING = { good: "Good", "needs-improvement": "Needs work", poor: "Poor" };

export function createOverviewView(ctx) {
  const el = h("section", { class: "view view-overview", "aria-label": "Overview" });

  function render() {
    const snap = ctx.store.data.snapshot;
    if (!snap) return void replaceChildren(el, ctx.statusEmpty());
    const sum = snap.summary;
    const limited = ctx.store.limited;
    const untimed = renderTimingMissing(snap.events);
    replaceChildren(
      el,
      h(
        "div",
        { class: "overview" },
        h(
          "div",
          { class: "overview-head" },
          scoreLine(sum, limited),
          h("span", { class: "spacer" }),
          copyButton({ label: "Copy summary", title: "Copy a Markdown performance report (score, vitals, budgets, top insights) for an issue or PR", getText: () => sessionMarkdown(ctx.store.data.snapshot, { ...ctx.actions.reportContext(), vitals: ctx.store.vitals }) }),
        ),
        countTiles(sum, ctx, limited),
        vitalsCard(ctx.store.vitals, ctx.store.state.imported, ctx),
        h("div", { class: "overview-grid" }, budgetsCard(sum.budgets, ctx, limited), h("div", { class: "overview-col" }, limited ? needsEngineCard(ctx) : topComponentsCard(mergeComponentStats(sum.topComponents, snap.events).slice(0, 6), ctx, untimed), topRequestsCard(sum.topRequests.slice(0, 6), ctx))),
        activityCard(snap),
      ),
    );
  }

  return { el, render };
}

function scoreLine(sum, limited) {
  const score = isNum(sum.score) ? Math.round(sum.score) : null;
  const tone = { good: "text-good", "needs-improvement": "text-warn", poor: "text-bad" }[sum.grade];
  return h(
    "p",
    { class: "score", title: "Weighted from insights and budgets in this session" },
    h("span", { text: "Health score " }),
    h("strong", { class: "num", text: score === null ? "—" : String(score) }),
    score === null ? null : h("span", { text: " of 100, " }),
    score === null ? null : h("span", { class: tone, text: gradeLabel(sum.grade).toLowerCase() }),
    limited ? h("span", { title: "Scored without render data or causal traces.", text: " (limited data)" }) : null,
  );
}

/** One count: neutral number, with `failing` (the part that is over a limit) coloured on its own. */
function tile({ label, value, sub, failing, tone = "bad", onClick, title }) {
  return h(
    onClick ? "button" : "div",
    { class: "tile", type: onClick ? "button" : undefined, onClick, title },
    h("span", { class: "tile-label", text: label }),
    h("span", { class: "tile-value num", text: value }),
    h("span", { class: ["tile-sub num", failing ? `text-${tone}` : ""], text: failing || sub }),
  );
}

function countTiles(sum, ctx, limited) {
  const budgets = ctx.store.budgets();
  const go = (view) => () => ctx.actions.setView(view);
  const wastedPct = sum.renders ? (sum.wastedRenders / sum.renders) * 100 : 0;
  const slow = isNum(sum.interactionP75Ms) && sum.interactionP75Ms > budgets.interactionLatencyMs;
  const counts = sum.insightCounts;
  const total = SEVERITIES.reduce((a, k) => a + (counts[k] || 0), 0);
  const worst = SEVERITIES.find((k) => counts[k]);
  return h(
    "div",
    { class: "tiles" },
    tile({ label: "Insights", value: String(total), sub: worst ? `${counts[worst]} ${worst}` : "none", failing: worst === "critical" || worst === "high" ? `${counts[worst]} ${worst}` : "", tone: worst === "critical" ? "bad" : "warn", onClick: go("insights") }),
    tile({ label: "Interaction p75", value: formatMs(sum.interactionP75Ms), sub: sum.interactions ? `${formatCount(sum.interactions)} measured` : "none measured", failing: slow ? `over ${formatMs(budgets.interactionLatencyMs)}` : "", onClick: go("timeline"), title: `Slowest ${formatMs(sum.interactionMaxMs)}` }),
    limited
      ? tile({ label: "Renders", value: "—", sub: "needs the engine", title: NEEDS_ENGINE })
      : tile({ label: "Renders", value: formatCount(sum.renders), sub: sum.renders ? `${formatPct(wastedPct)} wasted` : "none", failing: wastedPct > budgets.wastedRenderPct ? `${formatPct(wastedPct)} wasted` : "", tone: "warn", onClick: go("components") }),
    tile({ label: "Long tasks", value: formatCount(sum.longTasks), sub: `${formatMs(sum.totalBlockingMs)} blocking`, failing: sum.totalBlockingMs > 300 ? `${formatMs(sum.totalBlockingMs)} blocking` : "", onClick: go("timeline") }),
    tile({ label: "Requests", value: formatCount(sum.requests), sub: "none failed", failing: sum.failedRequests ? `${sum.failedRequests} failed` : "", onClick: go("network") }),
  );
}

function card(title, note, action, ...body) {
  return h("section", { class: "card" }, h("div", { class: "card-head" }, h("h2", { text: title }), note, h("span", { class: "spacer" }), action), body);
}

function activityCard(snap) {
  const series = activitySeries(snap.events, 60);
  const note = `${pluralize(snap.events.length, "event")}${snap.droppedEvents ? `, ${formatCount(snap.droppedEvents)} older ones dropped` : ""}`;
  if (series.length < 2) return card("Activity", null, null, h("p", { class: "caption", text: "No events yet." }));
  const w = 300;
  const hgt = 40;
  const max = safeMax(series, 1) || 1;
  const line = series.map((v, i) => `${i ? "L" : "M"}${((i / (series.length - 1)) * w).toFixed(1)} ${(hgt - 1 - (v / max) * (hgt - 4)).toFixed(1)}`).join(" ");
  return card(
    "Activity",
    h("span", { class: "caption num", text: `${note}, peak ${Math.round(max)} per second` }),
    null,
    s("svg", { class: "sparkline", viewBox: `0 0 ${w} ${hgt}`, preserveAspectRatio: "none", role: "img", "aria-label": `Activity over time, peak ${Math.round(max)} events per second` }, s("path", { d: line, fill: "none", "vector-effect": "non-scaling-stroke" })),
  );
}

function budgetsCard(budgets, ctx, limited) {
  return card(
    "Budgets",
    null,
    ctx.store.readOnly ? null : h("button", { type: "button", class: "btn", onClick: (e) => ctx.actions.openBudgets(e.currentTarget), text: "Edit" }),
    budgets.length
      ? h(
          "ul",
          { class: "budget-list" },
          budgets.map((b) => {
            const na = limited && RENDER_BUDGETS.has(b.key);
            const status = na ? "no-data" : b.status;
            const ratio = !na && isNum(b.actual) && b.limit > 0 ? Math.min(1, b.actual / b.limit) : 0;
            return h(
              "li",
              { class: `budget budget-${status}`, title: na ? NEEDS_ENGINE : b.samples ? `${b.violations} of ${b.samples} over the limit` : null },
              h("span", { class: "budget-label", text: b.label }),
              h("span", { class: "budget-value num" }, h("strong", { text: na ? "—" : formatValue(b.actual, b.unit) }), ` of ${formatValue(b.limit, b.unit)}`),
              h("span", { class: "bar", role: "meter", "aria-valuemin": 0, "aria-valuemax": 100, "aria-valuenow": Math.round(ratio * 100), "aria-label": b.label }, h("span", { style: { width: `${ratio * 100}%` } })),
              h("span", { class: "budget-status", text: na ? "Needs the engine" : BUDGET_STATUS[b.status] || "No data" }),
            );
          }),
        )
      : h("p", { class: "caption", text: "No budget results in this snapshot." }),
  );
}

function topComponentsCard(rows, ctx, untimed) {
  return card(
    "Top components",
    null,
    h("button", { type: "button", class: "btn", onClick: () => ctx.actions.setView("components"), text: "Show all" }),
    untimed ? h("p", { class: "caption", title: "React production builds report renders but not how long they took.", text: "Render time is unknown in this production React build." }) : null,
    rows.length
      ? h(
          "table",
          { class: "mini-table" },
          h("thead", null, h("tr", null, h("th", { scope: "col", text: "Component" }), h("th", { scope: "col", class: "r", text: "Renders" }), h("th", { scope: "col", class: "r", text: "Total" }))),
          h(
            "tbody",
            null,
            rows.map((r) => h("tr", null, h("td", null, h("button", { type: "button", class: "btn-link mono ellipsis", title: `Show insights that mention ${r.name}`, onClick: () => ctx.actions.filterInsightsBy(r.name), text: r.name })), h("td", { class: "r num", text: String(r.renders) }), h("td", { class: "r num", text: untimed ? "—" : formatMs(r.totalMs) }))),
          ),
        )
      : h("p", { class: "caption", text: "No renders recorded." }),
  );
}

function topRequestsCard(rows, ctx) {
  return card(
    "Top requests",
    null,
    h("button", { type: "button", class: "btn", onClick: () => ctx.actions.setView("network"), text: "Show all" }),
    rows.length
      ? h(
          "table",
          { class: "mini-table" },
          h("thead", null, h("tr", null, h("th", { scope: "col", text: "Request" }), h("th", { scope: "col", class: "r", text: "Count" }), h("th", { scope: "col", class: "r", text: "Slowest" }))),
          h("tbody", null, rows.map((r) => h("tr", null, h("td", null, ellipsis(`${r.method} ${shortUrl(r.url, 200)}`, "mono")), h("td", { class: "r num" }, String(r.count), r.errors ? h("span", { class: "text-bad", text: `, ${r.errors} failed` }) : null), h("td", { class: "r num", text: formatMs(r.maxMs) })))),
        )
      : h("p", { class: "caption", text: "No requests recorded." }),
  );
}

function vitalsCard(vitals, imported, ctx) {
  const v = vitals || {};
  const inpAttr = v.attribution?.inp;
  const inpTrace = inpAttr?.traceId && ctx.store.data.snapshot?.tracesById.has(inpAttr.traceId) ? inpAttr.traceId : null;
  const rows = VITALS.map((meta) => {
    const value = v[meta.key];
    const rating = rateVital(meta, value);
    const noInp = meta.key === "inp" && value == null && v.interactions > 0;
    return h(
      "div",
      { class: "vital", title: `${meta.name}: ${vitalThresholds(meta)}` },
      h("span", { class: "tile-label", text: meta.label }),
      h("span", { class: "tile-value num", text: formatVital(meta, value) }),
      h("span", { class: ["tile-sub", rating ? { good: "text-good", "needs-improvement": "text-warn", poor: "text-bad" }[rating] : ""], text: noInp ? "all under 16 ms" : rating ? VITAL_RATING[rating] : "not measured" }),
    );
  });
  const notes = [];
  if (v.lcpTarget) notes.push(`LCP element ${v.lcpTarget}`);
  if (inpAttr) notes.push(`INP from ${inpAttr.name} on ${inpAttr.target}`);
  else if (v.interactions) notes.push(`INP from ${pluralize(v.interactions, "interaction")}`);
  return card(
    "Web Vitals",
    ellipsis(vitals ? notes.join(", ") || "This page load" : imported ? "Not included in this bundle" : "Waiting for the page", "caption"),
    inpTrace ? h("button", { type: "button", class: "btn", title: "Open the trace of the slowest interaction", onClick: () => ctx.actions.openTrace(inpTrace), text: "Open INP trace" }) : null,
    h("div", { class: "vitals" }, rows),
  );
}

function needsEngineCard(ctx) {
  return card(
    "Top components",
    null,
    null,
    h("p", { class: "caption", text: "Render counts, wasted renders and render cost come from the engine's React instrumentation." }),
    ctx.store.readOnly ? null : h("div", { class: "actions" }, ctx.siteAccess.enableButton(), h("button", { type: "button", class: "btn", onClick: () => ctx.actions.openInstall(), text: "How to install" })),
  );
}
