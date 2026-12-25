// Span waterfall of one trace, shared by the Insights and Traces views.
import { h, replaceChildren, ellipsis } from "../dom.js";
import { formatMs, niceTicks, pluralize, spanName } from "../format.js";
import { flattenSpanTree } from "../derive.js";

const TICK_MIN_PX = 64; // room for the longest tick label ("1.25 s") plus a gap

/**
 * @param trace    TraceSummary
 * @param maxRows  rows to draw; the rest is counted in a last line
 * @param animate  draw the bars once (a newly selected trace, not a data refresh)
 */
export function waterfall(trace, { maxRows = Infinity, animate = false } = {}) {
  const all = flattenSpanTree(trace.spans);
  if (all.length === 0) return h("p", { class: "caption", text: "This trace has no spans." });
  const rows = pickRows(all, maxRows);
  const start = trace.start;
  const end = Math.max(trace.end, ...all.map((r) => r.span.end));
  const total = end - start || 1;
  const pct = (t) => Math.min(100, Math.max(0, ((t - start) / total) * 100));

  const axis = h("span", { class: "wf-track" });
  const grid = h("div", { class: "wf-grid-track" });
  const el = h(
    "div",
    { class: ["waterfall", animate ? "wf-draw" : ""], role: "list", "aria-label": "Trace waterfall" },
    h("div", { class: "wf-grid", "aria-hidden": "true" }, grid),
    h("div", { class: "wf-axis", "aria-hidden": "true" }, h("span", { class: "wf-name" }), axis, h("span", { class: "wf-dur" })),
    rows.map(({ span, depth }) => {
      const left = pct(span.start);
      const dur = formatMs(span.end - span.start);
      return h(
        "div",
        { class: "wf-row", role: "listitem", title: `${spanName(span)}${span.detail ? `, ${span.detail}` : ""}, ${dur}` },
        h("span", { class: "wf-name", style: { paddingLeft: `${Math.min(depth, 5) * 8}px` } }, h("span", { class: `kind-dot kind-${span.kind}`, "aria-hidden": "true" }), ellipsis(spanName(span))),
        h("span", { class: "wf-track", "aria-hidden": "true" }, h("span", { class: `wf-bar kind-${span.kind}`, style: { left: `min(${left}%, calc(100% - 2px))`, width: `max(2px, ${pct(span.end) - left}%)` } })),
        h("span", { class: "wf-dur num", text: dur }),
      );
    }),
    rows.length < all.length ? h("p", { class: "wf-more caption", text: `${pluralize(all.length - rows.length, "more span")} in this trace` }) : null,
  );

  // As many ticks as fit: labels never touch, whatever the pane width.
  let drawn = -1;
  const drawTicks = (width) => {
    const count = Math.max(1, Math.floor(width / TICK_MIN_PX));
    if (count === drawn) return;
    drawn = count;
    let { ticks } = niceTicks(0, total, count);
    while (ticks.length > 1 && ((ticks[1] - ticks[0]) / total) * width < TICK_MIN_PX) ticks = ticks.filter((_, i) => i % 2 === 0);
    const at = (t) => `${(t / total) * 100}%`;
    // A label that would run off the right edge flips to the left of its line; without room there, the line goes too.
    const flips = (t) => width * (1 - t / total) < 48;
    const step = ticks.length > 1 ? ((ticks[1] - ticks[0]) / total) * width : 0;
    ticks = ticks.filter((t) => !flips(t) || step >= 100);
    // Too narrow for a second tick: label the end instead, so the axis always has a scale.
    if (ticks.length === 1 && width >= 72) ticks.push(total);
    replaceChildren(axis, ticks.map((t) => h("span", { class: ["wf-tick num", flips(t) ? "is-flipped" : ""], style: { left: at(t) }, text: t === 0 ? "0" : formatMs(t) })));
    replaceChildren(grid, ticks.map((t) => h("span", { style: { left: at(t) } })));
  };
  new ResizeObserver(() => axis.clientWidth && drawTicks(axis.clientWidth)).observe(axis);
  return el;
}

/** Keeps tree order; when rows must go, the shortest leaf-like spans (renders) go first. */
function pickRows(all, maxRows) {
  if (all.length <= maxRows) return all;
  const weight = (r) => (r.span.kind === "render" ? 0 : 1e9) + (r.span.end - r.span.start);
  const keep = new Set(all.slice().sort((a, b) => weight(b) - weight(a)).slice(0, maxRows));
  return all.filter((r) => keep.has(r));
}
