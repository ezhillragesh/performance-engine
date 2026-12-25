import { h, icon, replaceChildren, reconcile, ellipsis, emptyState, sortHeader, searchField, listKeyNav } from "../dom.js";
import { formatMs, formatPct, pluralize, safeMax } from "../format.js";
import { mergeComponentStats, renderTimingMissing } from "../derive.js";

// `className` doubles as the drop order: narrow panes lose whole columns, never digits (panel.css).
const COLUMNS = [
  { key: "name", label: "Component", defaultDir: "asc", className: "c-name" },
  { key: "renders", label: "Renders", className: "r c-num" },
  { key: "mounts", label: "Mounts", className: "r c-num drop-2" },
  { key: "wasted", label: "Wasted", className: "r c-bar" },
  { key: "totalMs", label: "Total", className: "r c-bar" },
  { key: "avgMs", label: "Average", className: "r c-num drop-2" },
  { key: "maxMs", label: "Slowest", className: "r c-num" },
];

export function createComponentsView(ctx) {
  const { store } = ctx;
  const ui = () => store.state.ui.components;
  const setUi = (patch) => store.update((st) => Object.assign(st.ui.components, patch), "ui:components");

  const search = searchField({ placeholder: "Filter components", onInput: (v) => setUi({ search: v }) });
  const count = h("span", { class: "caption num" });
  const table = h("table", { class: "data-table", "aria-label": "Components" });
  const tbody = h("tbody");
  const tableWrap = h("div", { class: "pane pane-table full" }, table);
  const prodNote = h(
    "p",
    { class: "note note-bar", role: "note", hidden: true },
    icon("info", 14),
    h("span", { text: "Render time is unknown. This production React build reports renders and wasted renders but doesn't time them, and component names are usually minified. Use a development or profiling build to see render cost." }),
  );
  const content = h("div", { class: "view-body" }, h("div", { class: "filterbar" }, search.el, count), prodNote, tableWrap);
  const el = h("section", { class: "view view-components", "aria-label": "Components" });

  listKeyNav(tbody, { itemSelector: "tr", onActivate: (tr) => ctx.actions.filterInsightsBy(tr.dataset.id) });

  function render() {
    const snap = store.data.snapshot;
    if (!snap) return replaceChildren(el, ctx.statusEmpty());
    if (store.limited) {
      return replaceChildren(
        el,
        ctx.siteAccess.engineEmptyState({
          iconName: "cube",
          title: "Component stats need the engine",
          body: "Render counts, mounts, wasted renders and render cost per component come from the engine's React instrumentation, which DevTools APIs can't see.",
          bullets: ["Renders and wasted renders per component", "Self time, average and worst render", "Click-through to the insights they cause"],
        }),
      );
    }
    const all = mergeComponentStats(snap.summary.topComponents, snap.events);
    if (all.length === 0) {
      return replaceChildren(el, emptyState({ iconName: "cube", title: "No component renders recorded", body: "Render tracking needs the React integration or manual trackRender() instrumentation." }));
    }
    if (!el.contains(content)) replaceChildren(el, content);
    const untimed = renderTimingMissing(snap.events);
    prodNote.hidden = !untimed;
    const limits = store.budgets();
    const ms = (v) => (untimed ? "—" : formatMs(v));
    const u = ui();
    search.set(u.search);
    const q = u.search.trim().toLowerCase();
    const filtered = q ? all.filter((c) => c.name.toLowerCase().includes(q)) : all;
    count.textContent = filtered.length === all.length ? pluralize(all.length, "component") : `${filtered.length} of ${all.length}`;
    const dir = u.sort.dir === "asc" ? 1 : -1;
    const rows = filtered.slice().sort((a, b) => {
      const va = u.sort.key === "name" ? a.name.toLowerCase() : a[u.sort.key];
      const vb = u.sort.key === "name" ? b.name.toLowerCase() : b[u.sort.key];
      return (va < vb ? -1 : va > vb ? 1 : 0) * dir;
    });
    const max = safeMax(all.map((c) => c.totalMs), 1) || 1;
    replaceChildren(table, sortHeader(COLUMNS, u.sort, (key, d) => setUi({ sort: { key, dir: d } })), tbody);
    if (rows.length === 0) {
      replaceChildren(tbody, h("tr", null, h("td", { colspan: COLUMNS.length, class: "cell-empty", text: `The filter hides ${all.length === 1 ? "the only component" : `all ${all.length} components`}.` })));
      return;
    }
    reconcile(
      tbody,
      rows,
      (c) => c.name,
      (c) => h("tr", { class: "clickable", tabIndex: 0, dataset: { id: c.name }, title: `Show insights that mention ${c.name}`, onClick: () => ctx.actions.filterInsightsBy(c.name) }),
      (tr, c) => {
        const wastedPct = c.renders ? (c.wasted / c.renders) * 100 : 0;
        replaceChildren(
          tr,
          h("td", { class: COLUMNS[0].className }, ellipsis(c.name, "mono")),
          h("td", { class: COLUMNS[1].className, text: String(c.renders) }),
          h("td", { class: COLUMNS[2].className, text: String(c.mounts) }),
          h("td", { class: COLUMNS[3].className }, String(c.wasted), c.wasted ? h("span", { class: wastedPct > limits.wastedRenderPct ? "text-warn" : "", text: ` (${formatPct(wastedPct)})` }) : null),
          h("td", { class: COLUMNS[4].className }, h("span", { class: "cell-bar is-render", style: { width: untimed ? "0" : `${(c.totalMs / max) * 100}%` } }), h("span", { text: ms(c.totalMs) })),
          h("td", { class: COLUMNS[5].className, text: ms(c.avgMs) }),
          h("td", { class: [COLUMNS[6].className, !untimed && c.maxMs > limits.componentRenderMs ? "text-warn" : ""], text: ms(c.maxMs) }),
        );
      },
    );
  }

  return { el, render, focusSearch: () => search.input.focus(), clearSearch: () => setUi({ search: "" }) };
}
