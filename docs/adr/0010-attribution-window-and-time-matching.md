# 0010. State which attribution is explicit and which is based on time

- Status: Accepted
- Date: 2026-12-25
- Supersedes in part: [0001](./0001-stamp-trace-at-capture.md)

## Context

ADR 0001 says that a trace is never inferred by time and that attribution is exact. The decision to stamp
events when they are captured has held up. The wording has not, for three reasons:

- An event is stamped with the trace that is live when it is captured, and a trace stays live for a
  while after its last activity. A timer that was scheduled before a click and fires 40 or 90 ms after
  it gets that click's trace id. One that fires after 150 ms does not.
- Long tasks and Event Timing entries are reported by the browser after the fact. They carry no link to
  our trace, so the engine finds one by comparing times.
- The idle clock kept running while the main thread was blocked. A render longer than 120 ms expired its
  own trace, so the slowest renders were the ones that lost their click.

Users read a finding as a statement of cause. They need to know which links are certain.

## Decision

Events are still stamped at capture and never re-tagged during analysis. There are now two named kinds
of link.

**Explicit links** carry an id from cause to effect:

- `fetch` and XHR keep the trace that started them and restore it for the response. This includes work
  after `json()` and the other body readers, and after each chunk read from the stream, also through `clone()`,
  `tee()` and `pipeThrough()`, for up to 60 s after the request started.
- React updates that commit later, such as transitions or a chunk of a streamed answer, keep the trace
  that scheduled them. The engine reads this from React's pending lanes (`core/react/laneTraces.ts`).
- `runInTrace`, `startAction` and `trackAction` name the trace in code.

**Time-based links** depend on when something happened:

- Other work joins the trace that is live when it starts. A trace ends after 120 ms without attributed
  work, or 2 s per segment. Time during which the main thread is blocked does not count.
- Long tasks and Event Timing entries are matched to the trace that was active, or triggered, at their
  time. A finding that rests on such a match says "matched by time" and gives it a low weight.

Text in the product may say "caused by" only for explicit links or synchronous work. The documentation
states the 120 ms window wherever it describes attribution.

## Consequences

- Slow renders keep their click, which is the case the tool exists for.
- An unrelated task that starts inside the window and runs for a long time is now credited to the click
  in full. Before, part of it was cut off by the clock.
- A `setTimeout` longer than the window is still missed. `runInTrace` covers it by hand.
- Streams that native code consumes, such as `new Response(response.body)`, are not followed. When a person
  types while an answer streams, React can flush both in one commit, and some renders are then credited to the
  keystroke.
- Browsers slow timers in hidden tabs, so the end of a trace is less precise there.
- Lanes are a React internal, available since React 17. Without them the engine uses the live trace only.

## Alternatives considered

- **A shorter window.** Fewer unrelated timers would be included, but frames and effects that follow a
  click on a slow machine would be lost.
- **Patching every asynchronous API**, as Zone.js does. Rejected in 0001, and still too invasive for a tool
  that runs inside someone else's app.
- **Dropping time-matched entries.** Long tasks would then never be linked to a click, although the match
  is usually right. Labelling the match keeps the information and its uncertainty.
