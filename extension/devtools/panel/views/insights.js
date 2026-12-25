import { h, icon, replaceChildren, reconcile, setText, ellipsis, emptyState, segmented, searchField, listKeyNav, copyButton } from "../dom.js";
import { insightMarkdown } from "../report.js";
import {
  humanizeIssueType,
  humanizeCategory,
  capitalize,
  confidenceText,
  delayText,
  evidenceKindLabel,
  evidenceValueText,
  insightFigures,
  insightHeadline,
  formatMs,
  formatValue,
  formatAgo,
  formatClock,
  formatWallTime,
  isNum,
  pluralize,
  shortId,
  SEVERITIES,
} from "../format.js";
import { filterInsights, evidenceEventIds } from "../derive.js";
import { waterfall } from "./waterfall.js";

const SORTS = [
  { value: "severity", label: "Severity" },
  { value: "impact", label: "Impact" },
  { value: "confidence", label: "Confidence" },
  { value: "recent", label: "Recent" },
];
const DETAIL_SPANS = 8; // rows of the trace shown inline; "Open trace" has all of them

export function createInsightsView(ctx) {
  const { store } = ctx;
  const ui = () => store.state.ui.insights;
  const setUi = (patch) => store.update((st) => Object.assign(st.ui.insights, patch), "ui:insights");

  const sevControl = segmented({
    label: "Severity filter",
    className: "seg-severity",
    value: ui().severity,
    options: [{ value: "all", label: "All" }, ...SEVERITIES.map((sv) => ({ value: sv, label: capitalize(sv) }))],
    onChange: (v) => setUi({ severity: v }),
  });
  const categorySelect = h("select", { class: "select", "aria-label": "Category filter", onChange: (e) => setUi({ category: e.target.value }) });
  const sortSelect = h(
    "select",
    { class: "select", "aria-label": "Sort insights", onChange: (e) => setUi({ sort: e.target.value }) },
    SORTS.map((o) => h("option", { value: o.value, text: `Sort: ${o.label}` })),
  );
  const search = searchField({ placeholder: "Filter insights", label: "Filter insights", value: ui().search, onInput: (v) => setUi({ search: v }) });

  const list = h("ul", { class: "item-list", role: "listbox", "aria-label": "Insights", tabIndex: -1 });
  const listWrap = h("div", { class: "pane pane-list" });
  const listStatus = h("div", { class: "list-status" });
  const detail = h("div", { class: "pane pane-detail", role: "region", "aria-label": "Selected insight" });

  listKeyNav(list, {
    itemSelector: "li[role=option]",
    onMove: (li) => setUi({ selectedId: li.dataset.id }),
    onActivate: (li) => setUi({ selectedId: li.dataset.id }),
  });

  const el = h(
    "section",
    { class: "view view-insights", "aria-label": "Insights" },
    h("div", { class: "filterbar" }, sevControl.el, search.el, categorySelect, sortSelect),
    h("div", { class: "split" }, listWrap, detail),
  );

  let lastDetailKey = "";
  let lastDetailId = null;

  function render() {
    const data = store.data;
    const u = ui();
    sevControl.set(u.severity);
    sortSelect.value = u.sort;
    search.set(u.search);

    if (!data.snapshot) {
      replaceChildren(listWrap, ctx.statusEmpty());
      replaceChildren(detail);
      lastDetailKey = "";
      return;
    }

    const all = [...data.history.values()];
    const present = all.filter((e) => e.present);
    syncCategories(present, u.category);

    // Severity segment counts.
    for (const btn of sevControl.buttons) {
      const v = btn.dataset.value;
      const n = v === "all" ? present.length : present.filter((e) => e.insight.severity === v).length;
      let badge = btn.querySelector(".segment-count");
      if (!badge) btn.appendChild((badge = h("span", { class: "segment-count" })));
      setText(badge, n);
    }

    const visible = filterInsights(present, u);
    // Something is always selected: the user's choice while it is listed (or after the engine stopped
    // reporting it), else the first item. It stays put when later updates reorder the list.
    const chosen = data.history.get(u.selectedId);
    if (!chosen || (chosen.present && !visible.includes(chosen))) u.selectedId = visible[0]?.insight.id ?? null;
    const hiddenCount = present.length - visible.length;

    if (present.length === 0) {
      replaceChildren(
        listWrap,
        store.limited && data.snapshot.engineVersion === "devtools"
          ? emptyState({
              iconName: "lightbulb",
              title: "Insights unavailable",
              body: "The analyzer bundle (vendor/perf-analyzer.mjs) couldn't be loaded, so DevTools-only data is shown without insights.",
            })
          : emptyState({
              iconName: "lightbulb",
              title: "No insights yet",
              body: store.limited
                ? "Slow interactions, long tasks, slow requests and exceeded budgets appear here. Insights about React renders need the engine."
                : "Use the page. An insight appears here when an interaction, request or render is slower than its budget.",
            }),
      );
    } else {
      if (!listWrap.contains(list)) replaceChildren(listWrap, listStatus, list);
      setText(listStatus, hiddenCount ? `${visible.length} of ${present.length} shown` : `${present.length} insight${present.length === 1 ? "" : "s"}`);
      if (visible.length === 0) {
        reconcile(list, [], () => "", () => h("li"), () => {});
        if (!listWrap.querySelector(".empty")) {
          listWrap.appendChild(
            emptyState({
              iconName: "search",
              title: "No matching insights",
              body: `Filters hide ${hiddenCount} insight${hiddenCount === 1 ? "" : "s"}.`,
              action: h("button", { type: "button", class: "btn", text: "Clear filters", onClick: () => setUi({ severity: "all", category: "all", search: "" }) }),
            }),
          );
        }
      } else {
        listWrap.querySelector(".empty")?.remove();
        const pageNow = store.pageNow();
        reconcile(
          list,
          visible,
          (e) => e.insight.id,
          (e) => createItem(e, setUi),
          (li, e) => updateItem(li, e, u.selectedId, pageNow),
        );
      }
      // Roving tabindex: the selected (or first) item is the tab stop.
      const items = list.querySelectorAll("li[role=option]");
      let hasStop = false;
      for (const li of items) {
        const stop = li.dataset.id === u.selectedId;
        li.tabIndex = stop ? 0 : -1;
        hasStop ||= stop;
      }
      if (!hasStop && items[0]) items[0].tabIndex = 0;
    }

    // Rebuilt only when its content changed, so focus and scroll survive the engine's updates.
    const entry = u.selectedId ? data.history.get(u.selectedId) : null;
    const trace = entry ? data.snapshot.tracesById.get(entry.insight.traceId) : null;
    const i = entry?.insight;
    const key = entry ? [i.id, i.severity, i.confidence, i.impact.estimatedDelayMs, i.evidence.length, entry.sig, entry.present, entry.occurrences, trace?.end, trace?.spans.length].join("|") : `none|${visible.length}`;
    if (key === lastDetailKey) return;
    lastDetailKey = key;
    const isNew = i?.id !== lastDetailId;
    lastDetailId = i?.id ?? null;
    renderDetail(entry, trace, isNew);
    if (isNew) detail.scrollTop = 0;
  }

  function syncCategories(present, selected) {
    const cats = [...new Set(present.map((e) => e.insight.category))].sort();
    if (selected !== "all" && !cats.includes(selected)) cats.push(selected);
    const want = ["all", ...cats].join("|");
    if (categorySelect.dataset.opts !== want) {
      categorySelect.dataset.opts = want;
      replaceChildren(categorySelect, h("option", { value: "all", text: "All categories" }), cats.map((c) => h("option", { value: c, text: humanizeCategory(c) })));
    }
    categorySelect.value = selected;
  }

  function renderDetail(entry, trace, isNew) {
    if (!entry) return void replaceChildren(detail);
    const i = entry.insight;
    const m = i.metadata || {};
    const canTimeline = !!(trace || isNum(m.timeWindowStart) || evidenceEventIds(i).size);
    const timelineBtn = () => h("button", { type: "button", class: "btn", disabled: !canTimeline, onClick: () => ctx.actions.showInsightInTimeline(i) }, icon("timeline", 14), h("span", { text: "Show in timeline" }));
    const copyBtn = copyButton({ label: "Copy as Markdown", title: "Copy an issue-ready Markdown report of this insight", getText: () => insightMarkdown(entry, ctx.actions.reportContext()) });

    replaceChildren(
      detail,
      h(
        "article",
        { class: "detail" },
        h(
          "header",
          { class: "detail-head" },
          h("h2", { class: "detail-title", text: i.message || humanizeIssueType(i.issueType) }),
          h(
            "p",
            { class: "detail-sub" },
            severityLabel(i.severity),
            h("span", { text: humanizeIssueType(i.issueType) }),
            insightFigures(i).map((text) => h("span", { class: "num", text })),
            entry.present ? null : h("span", { class: "tag", title: "The engine no longer reports this insight", text: "Not in the current window" }),
          ),
          m.renderCostUnknown ? note("Render cost unknown. This React build reports which components rendered but not how long they took, so the severity comes from the render count.") : null,
          h("div", { class: "detail-actions" }, trace ? null : timelineBtn(), copyBtn),
        ),
        trace
          ? h(
              "section",
              { class: "block" },
              h(
                "div",
                { class: "block-head" },
                h("h3", { text: "Trace" }),
                timelineBtn(),
                h("button", { type: "button", class: "btn", onClick: () => ctx.actions.openTrace(trace.traceId) }, icon("waterfall", 14), h("span", { text: "Open trace" })),
              ),
              waterfall(trace, { maxRows: DETAIL_SPANS, animate: isNew }),
            )
          : null,
        block("Cause", i.cause || "Not determined."),
        block("Fix", i.possibleFix || "No suggestion for this insight."),
        evidenceSection(i),
        block("Confidence", confidenceText(i.confidence)),
        contextSection(entry),
      ),
    );
  }

  function contextSection(entry) {
    const i = entry.insight;
    const m = i.metadata || {};
    const timeOrigin = store.data.snapshot?.timeOrigin ?? store.data.hello?.timeOrigin;
    return h(
      "section",
      { class: "block" },
      h("h3", { text: "Context" }),
      h(
        "dl",
        { class: "kv" },
        kv("Source", i.source, "mono"),
        kv("Category", humanizeCategory(i.category)),
        kv("Seen", entry.occurrences > 1 ? `${entry.occurrences} times, ${formatClock(entry.firstSeen)} to ${formatClock(entry.lastSeen)}` : `Once, at ${formatClock(entry.firstSeen)}`),
        isNum(m.timeWindowStart) ? kv("Window", `${formatWallTime(timeOrigin, m.timeWindowStart)}, ${formatMs((m.timeWindowEnd ?? m.timeWindowStart) - m.timeWindowStart)} long`) : null,
        m.interactionType ? kv("Interaction", m.interactionType) : null,
        isNum(m.keystrokeCount) ? kv("Keystrokes", String(m.keystrokeCount)) : null,
        m.rootComponent ? kv("Root component", m.rootComponent, "mono") : null,
        isNum(m.renderCount) ? kv("Renders", String(m.renderCount)) : null,
        i.traceId ? kv("Trace", shortId(i.traceId, 12), "mono") : null,
        kv("Insight id", i.id, "mono"),
      ),
      m.affectedComponents?.length
        ? h("div", { class: "tags" }, m.affectedComponents.slice(0, 30).map((c) => h("button", { type: "button", class: "btn mono", title: `Show insights that mention ${c}`, text: c, onClick: () => setUi({ search: c }) })))
        : null,
    );
  }

  return {
    el,
    render,
    focusSearch: () => search.input.focus(),
    clearSearch: () => setUi({ search: "" }),
  };
}

function createItem(entry, setUi) {
  const li = h(
    "li",
    { role: "option", class: "list-item", dataset: { id: entry.insight.id } },
    h("div", { class: "item-row" }, h("span", { class: "item-title ellipsis" }), h("span", { class: "item-value num" })),
    h("div", { class: "item-row item-sub" }, h("span", { class: "item-sev" }), h("span", { class: "item-source ellipsis mono" }), h("span", { class: "item-meta num" })),
  );
  li.addEventListener("click", () => setUi({ selectedId: li.dataset.id }));
  return li;
}

function updateItem(li, entry, selectedId, pageNow) {
  const i = entry.insight;
  li.setAttribute("aria-selected", i.id === selectedId ? "true" : "false");
  const title = li.querySelector(".item-title");
  setText(title, humanizeIssueType(i.issueType));
  title.title = i.message || humanizeIssueType(i.issueType);
  const value = li.querySelector(".item-value");
  setText(value, insightHeadline(i)?.text ?? delayText(i));
  value.title = insightFigures(i).join(", ");
  const sev = li.querySelector(".item-sev");
  if (sev.dataset.sev !== i.severity) {
    sev.dataset.sev = i.severity;
    replaceChildren(sev, severityLabel(i.severity));
  }
  const src = li.querySelector(".item-source");
  setText(src, i.source);
  src.title = i.source;
  const end = i.metadata?.timeWindowEnd;
  const when = isNum(end) && isNum(pageNow) ? formatAgo(pageNow - end) : formatAgo(Date.now() - entry.lastSeen);
  setText(li.querySelector(".item-meta"), when);
  li.setAttribute("aria-label", `${capitalize(i.severity)}: ${humanizeIssueType(i.issueType)}, ${i.source}, ${insightFigures(i).join(", ")}`);
}

/** Severity as a dot plus its word (never colour alone). */
export function severityLabel(severity) {
  return h("span", { class: `sev sev-${severity}` }, h("span", { class: "dot", "aria-hidden": "true" }), h("span", { text: capitalize(severity) }));
}

function note(text) {
  return h("p", { class: "note" }, icon("info", 14), h("span", { text }));
}

function block(title, text) {
  return h("section", { class: "block" }, h("h3", { text: title }), h("p", { text }));
}

function kv(k, v, className = "") {
  return [h("dt", { text: k }), h("dd", { title: v }, ellipsis(v, className))];
}

function evidenceSection(insight) {
  const items = insight.evidence.slice().sort((a, b) => b.weight - a.weight);
  return h(
    "section",
    { class: "block" },
    h("h3", { text: "Evidence" }),
    items.length
      ? h(
          "ul",
          { class: "evidence-list" },
          items.map((ev) => {
            const limited = isNum(ev.value) && isNum(ev.threshold) && ev.threshold > 0;
            const over = limited && ev.value > ev.threshold;
            const facts = [evidenceKindLabel(ev), ev.eventIds?.length ? pluralize(ev.eventIds.length, "event") : null].filter(Boolean);
            return h(
              "li",
              { class: "evidence" },
              h("span", { class: "ev-label", text: ev.label }),
              h("span", { class: ["ev-value num", over ? "text-bad" : ""], text: evidenceValueText(ev) }),
              h("span", { class: "ev-facts", text: facts.join(", ") }),
              h("span", { class: "ev-limit num", text: limited ? `limit ${formatValue(ev.threshold, ev.unit)}` : "" }),
            );
          }),
        )
      : h("p", { class: "caption", text: "The engine did not attach evidence to this insight." }),
  );
}
