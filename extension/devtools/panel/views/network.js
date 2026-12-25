import { h, replaceChildren, reconcile, ellipsis, emptyState, sortHeader, searchField, listKeyNav } from "../dom.js";
import { formatMs, formatBytes, formatWallTime, pluralize, safeMax, shortUrl, timeToHeaders } from "../format.js";
import { isFailedRequest } from "../derive.js";

// `className` doubles as the drop order: narrow panes lose whole columns, never digits (panel.css).
const HEADERS_COLUMN = { key: "headers", label: "To headers", className: "r c-num drop-1" };
const COLUMNS = [
  { key: "method", label: "Method", defaultDir: "asc", className: "c-method" },
  { key: "url", label: "URL", defaultDir: "asc", className: "c-name" },
  { key: "status", label: "Status", className: "r c-status" },
  { key: "timestamp", label: "Start", className: "c-time drop-1" },
  { key: "duration", label: "Duration", className: "r c-bar" },
  { key: "responseSize", label: "Size", className: "r c-num drop-2" },
  { key: "initiator", label: "Initiator", className: "c-num drop-1", defaultDir: "asc" },
  { key: "traceId", label: "Trace", sortable: false, className: "c-trace" },
];

export function createNetworkView(ctx) {
  const { store } = ctx;
  const ui = () => store.state.ui.network;
  const setUi = (patch) => store.update((st) => Object.assign(st.ui.network, patch), "ui:network");

  const search = searchField({ placeholder: "Filter URL, method, status", onInput: (v) => setUi({ search: v }) });
  const failedToggle = h("button", { type: "button", class: "btn btn-toggle", "aria-pressed": "false", onClick: () => setUi({ failedOnly: !ui().failedOnly }) }, h("span", { text: "Failed only" }));
  const count = h("span", { class: "caption num" });
  const table = h("table", { class: "data-table", "aria-label": "Network requests" });
  const tbody = h("tbody");
  const content = h("div", { class: "view-body" }, h("div", { class: "filterbar" }, search.el, failedToggle, count), h("div", { class: "pane pane-table full" }, table));
  const el = h("section", { class: "view view-network", "aria-label": "Network" });

  listKeyNav(tbody, { itemSelector: "tr", onActivate: (tr) => tr.querySelector("button")?.click() });

  function render() {
    const snap = store.data.snapshot;
    if (!snap) return replaceChildren(el, ctx.statusEmpty());
    const all = snap.events.filter((e) => e.type === "network");
    if (all.length === 0) {
      return replaceChildren(el, emptyState({ iconName: "globe", title: "No requests recorded", body: "fetch and XMLHttpRequest calls made by the page show up here." }));
    }
    if (!el.contains(content)) replaceChildren(el, content);
    const u = ui();
    search.set(u.search);
    failedToggle.setAttribute("aria-pressed", u.failedOnly ? "true" : "false");
    const q = u.search.trim().toLowerCase();
    const filtered = all.filter((e) => {
      if (u.failedOnly && !isFailedRequest(e)) return false;
      return !q || `${e.method} ${e.url} ${e.status}`.toLowerCase().includes(q);
    });
    const failed = all.filter(isFailedRequest).length;
    replaceChildren(count, `${filtered.length === all.length ? all.length : `${filtered.length} of ${all.length}`} request${all.length === 1 ? "" : "s"}`, failed ? [", ", h("span", { class: "text-bad", text: `${failed} failed` })] : null);
    const dir = u.sort.dir === "asc" ? 1 : -1;
    const k = u.sort.key;
    const rows = filtered.slice().sort((a, b) => {
      const va = (k === "headers" ? timeToHeaders(a) : a[k]) ?? -1;
      const vb = (k === "headers" ? timeToHeaders(b) : b[k]) ?? -1;
      return (va < vb ? -1 : va > vb ? 1 : 0) * dir;
    });
    const max = safeMax(filtered.map((e) => e.duration), 1) || 1;
    // Only newer engines record when the response headers arrived.
    const withHeaders = all.some((e) => timeToHeaders(e) !== null);
    const columns = withHeaders ? [...COLUMNS.slice(0, 5), HEADERS_COLUMN, ...COLUMNS.slice(5)] : COLUMNS;
    replaceChildren(table, sortHeader(columns, u.sort, (key, d) => setUi({ sort: { key, dir: d } })), tbody);
    if (rows.length === 0) {
      replaceChildren(tbody, h("tr", null, h("td", { colspan: columns.length, class: "cell-empty" }, `Filters hide ${pluralize(all.length, "request")}. `, h("button", { type: "button", class: "btn-link", text: "Clear filters", onClick: () => setUi({ search: "", failedOnly: false }) }))));
      return;
    }
    reconcile(
      tbody,
      rows.slice(0, 1000),
      (e) => e.eventId,
      (e) => h("tr", { dataset: { id: e.eventId }, tabIndex: 0 }),
      (tr, e) => {
        const failedReq = isFailedRequest(e);
        const trace = e.traceId && snap.tracesById.get(e.traceId);
        const statusText = e.status ? String(e.status) : e.error === "aborted" ? "Aborted" : "Failed";
        const cell = (column, ...children) => h("td", { class: column.className }, children);
        const col = Object.fromEntries(columns.map((c) => [c.key, c]));
        replaceChildren(
          tr,
          cell(col.method, h("span", { class: "mono", text: e.method })),
          cell(col.url, h("div", { class: "cell-url" }, ellipsis(shortUrl(e.url, 300), "mono"), e.progressive ? h("span", { class: "caption", title: "The page rendered this response while it was still arriving", text: "streamed" }) : null)),
          h("td", { class: [col.status.className, failedReq ? "text-bad" : ""], title: e.error || null, text: statusText }),
          cell(col.timestamp, formatWallTime(snap.timeOrigin, e.timestamp)),
          cell(col.duration, h("span", { class: ["cell-bar", failedReq ? "is-bad" : e.fromCache ? "is-cached" : ""], style: { width: `${(e.duration / max) * 100}%` } }), h("span", { text: formatMs(e.duration) })),
          withHeaders ? cell(col.headers, formatMs(timeToHeaders(e))) : null,
          cell(col.responseSize, e.fromCache ? "cached" : formatBytes(e.responseSize)),
          cell(col.initiator, e.initiator || "—"),
          cell(col.traceId, trace ? h("button", { type: "button", class: "btn-link", title: "Show this trace in the timeline", onClick: () => ctx.actions.showTraceInTimeline(trace.traceId, [e.eventId]), text: trace.trigger.eventType }) : "—"),
        );
      },
    );
  }

  return { el, render, focusSearch: () => search.input.focus(), clearSearch: () => setUi({ search: "" }) };
}
