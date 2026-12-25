import { h, icon, replaceChildren, reconcile, setText, ellipsis, emptyState, sortHeader, listKeyNav } from "../dom.js";
import { formatMs, formatWallTime, humanizeIssueType, severityRank, isNum } from "../format.js";
import { waterfall } from "./waterfall.js";
import { severityLabel } from "./insights.js";

// `className` doubles as the drop order: narrow panes lose whole columns, never digits (panel.css).
const COLUMNS = [
  { key: "trigger", label: "Trigger", defaultDir: "asc", className: "c-name" },
  { key: "start", label: "Time", className: "c-time drop-2" },
  { key: "durationMs", label: "Duration", className: "r c-num" },
  { key: "latencyMs", label: "Latency", className: "r c-num" },
  { key: "renderCount", label: "Renders", className: "r c-num" },
  { key: "networkCount", label: "Requests", className: "r c-num drop-1" },
  { key: "longTaskMs", label: "Long tasks", className: "r c-num drop-2" },
  { key: "components", label: "Components", sortable: false, className: "c-text drop-1" },
];

function sortValue(t, key) {
  if (key === "trigger") return `${t.trigger.label || t.trigger.target}`.toLowerCase();
  if (key === "latencyMs") return t.latencyMs ?? -1;
  return t[key];
}

export function createTracesView(ctx) {
  const { store } = ctx;
  const ui = () => store.state.ui.traces;
  const setUi = (patch) => store.update((st) => Object.assign(st.ui.traces, patch), "ui:traces");

  const table = h("table", { class: "data-table", "aria-label": "Traces" });
  const tbody = h("tbody");
  const tableWrap = h("div", { class: "pane pane-table" }, table);
  const detail = h("div", { class: "pane pane-detail", role: "region", "aria-label": "Selected trace" });
  const split = h("div", { class: "split split-table" }, tableWrap, detail);
  const el = h("section", { class: "view view-traces", "aria-label": "Traces" });

  listKeyNav(tbody, {
    itemSelector: "tr",
    onMove: (tr) => setUi({ selectedId: tr.dataset.id }),
    onActivate: (tr) => setUi({ selectedId: tr.dataset.id }),
  });

  let lastDetail = "";

  function render(topic) {
    const snap = store.data.snapshot;
    if (!snap) {
      replaceChildren(el, ctx.statusEmpty());
      lastDetail = "";
      return;
    }
    if (store.limited) {
      replaceChildren(
        el,
        ctx.siteAccess.engineEmptyState({
          iconName: "waterfall",
          title: "Causal traces need the engine",
          body: "A trace links each click or keystroke to the long tasks, requests and React renders it caused. DevTools APIs can't observe that link; the engine records it inside the page.",
          bullets: ["Span waterfall per interaction", "Requests and renders attributed to their trigger", "Insights linked to the trace that caused them"],
        }),
      );
      lastDetail = "";
      return;
    }
    if (snap.traces.length === 0) {
      replaceChildren(el, emptyState({ iconName: "waterfall", title: "No traces yet", body: "A trace is captured for each user interaction and the long tasks, requests and renders it causes." }));
      lastDetail = "";
      return;
    }
    if (!el.contains(split)) replaceChildren(el, split);
    const u = ui();
    replaceChildren(table, sortHeader(COLUMNS, u.sort, (key, dir) => setUi({ sort: { key, dir } })), tbody);
    const dir = u.sort.dir === "asc" ? 1 : -1;
    const rows = snap.traces.slice().sort((a, b) => {
      const va = sortValue(a, u.sort.key);
      const vb = sortValue(b, u.sort.key);
      return (va < vb ? -1 : va > vb ? 1 : 0) * dir;
    });
    // The newest trace is selected until the user picks one; a trace that was trimmed falls back too.
    if (!snap.tracesById.has(u.selectedId)) u.selectedId = rows[0].traceId;
    reconcile(
      tbody,
      rows,
      (t) => t.traceId,
      (t) => {
        const tr = h("tr", { class: "clickable", dataset: { id: t.traceId }, tabIndex: -1, onClick: () => setUi({ selectedId: t.traceId }) });
        for (let i = 0; i < COLUMNS.length; i++) tr.appendChild(h("td", { class: COLUMNS[i].className }));
        return tr;
      },
      (tr, t) => updateRow(tr, t, snap, u.selectedId),
    );
    const trace = snap.tracesById.get(u.selectedId);
    const key = `${trace.traceId}|${trace.spans.length}|${trace.end}|${(snap.insightsByTrace.get(trace.traceId) || []).map((i) => i.id).join()}`;
    if (key === lastDetail) return;
    const isNew = !lastDetail.startsWith(`${trace.traceId}|`);
    lastDetail = key;
    renderDetail(trace, snap, isNew);
    if (isNew) detail.scrollTop = 0;
  }

  function renderDetail(trace, snap, isNew) {
    const insights = (snap.insightsByTrace.get(trace.traceId) || []).slice().sort((a, b) => severityRank(a.severity) - severityRank(b.severity));
    const facts = [trace.trigger.eventType, formatWallTime(snap.timeOrigin, trace.start), `${formatMs(trace.durationMs)} total`];
    if (isNum(trace.latencyMs)) facts.push(`${formatMs(trace.latencyMs)} latency`);
    if (trace.action && trace.action !== trace.trigger.target) facts.push(`action ${trace.action}`);
    replaceChildren(
      detail,
      h(
        "article",
        { class: "detail" },
        h(
          "header",
          { class: "detail-head" },
          h("h2", { class: "detail-title", text: trace.trigger.label || trace.trigger.target }),
          h("p", { class: "detail-sub num" }, facts.map((f) => h("span", { text: f }))),
          h("div", { class: "detail-actions" }, h("button", { type: "button", class: "btn", onClick: () => ctx.actions.showTraceInTimeline(trace.traceId) }, icon("timeline", 14), h("span", { text: "Show in timeline" }))),
        ),
        h("section", { class: "block" }, h("h3", { text: `Waterfall, ${trace.spans.length} span${trace.spans.length === 1 ? "" : "s"}` }), waterfall(trace, { animate: isNew })),
        h(
          "section",
          { class: "block" },
          h("h3", { text: "Insights about this trace" }),
          insights.length
            ? h(
                "ul",
                { class: "link-list" },
                insights.map((i) =>
                  h(
                    "li",
                    null,
                    h("button", { type: "button", class: "link-row", title: i.message, onClick: () => ctx.actions.goToInsight(i.id) }, severityLabel(i.severity), ellipsis(humanizeIssueType(i.issueType), "link-title"), icon("arrowRight", 14)),
                  ),
                ),
              )
            : h("p", { class: "caption", text: "None." }),
        ),
        trace.components.length
          ? h("section", { class: "block" }, h("h3", { text: "Components" }), h("div", { class: "tags" }, trace.components.slice(0, 40).map((c) => h("span", { class: "tag mono", text: c }))))
          : null,
      ),
    );
  }

  return { el, render };
}

function updateRow(tr, t, snap, selectedId) {
  const selected = t.traceId === selectedId;
  tr.setAttribute("aria-selected", selected ? "true" : "false");
  tr.classList.toggle("selected", selected);
  tr.tabIndex = selected ? 0 : -1;
  const insights = snap.insightsByTrace.get(t.traceId) || [];
  const worst = insights.slice().sort((a, b) => severityRank(a.severity) - severityRank(b.severity))[0];
  const cells = tr.children;
  // An action named with startAction()/trackAction() describes the trace better than its DOM target.
  const label = t.action && t.trigger.eventType !== "action" ? `${t.action} · ${t.trigger.label || t.trigger.target}` : t.trigger.label || t.trigger.target;
  replaceChildren(
    cells[0],
    h("span", { class: "cell-row" }, h("span", { class: ["dot", worst ? `sev-${worst.severity}` : "sev-none"], title: worst ? `Worst insight: ${worst.severity}` : "No insights" }), ellipsis(label), h("span", { class: "cell-kind", text: t.trigger.eventType })),
  );
  setText(cells[1], formatWallTime(snap.timeOrigin, t.start));
  setText(cells[2], formatMs(t.durationMs));
  setText(cells[3], formatMs(t.latencyMs));
  setText(cells[4], String(t.renderCount));
  setText(cells[5], String(t.networkCount));
  setText(cells[6], t.longTaskMs ? formatMs(t.longTaskMs) : "—");
  replaceChildren(cells[7], ellipsis(t.components.join(", ")));
}
