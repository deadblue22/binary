# Transcript rendering benchmark

A benchmark for how a client renders long agent transcripts. It is defined
without reference to a UI stack, so the shipping macOS client and prototypes in
other stacks can be measured the same way and compared.

Spec version: 1.

## Parts

| Path | What |
|---|---|
| `fixtures/generate.mjs` | Writes the synthetic transcripts (seeded, same output on every machine) to `fixtures/out/` |
| `scenarios/*.json` | What to do with a fixture: scroll, click, resize, stream |
| `stacks/<stack>.json` | How to build and run one implementation (written by that implementation) |
| `run.mjs` | Runs scenarios for a stack several times and writes the medians to `results/` |
| `compare.mjs` | Compares two result files and fails on regressions |

Fixtures are synthetic. Never put real transcripts in this folder.

## Fixture

`fixtures/out/<name>.json`:

```json
{
  "spec": 1,
  "name": "mixed-5k",
  "rows": [
    {"id": "r0", "kind": "user", "text": "plain text"},
    {"id": "r1", "kind": "thinking", "text": "plain text"},
    {"id": "r2", "kind": "assistant", "text": "Markdown"},
    {"id": "r3", "kind": "tool", "name": "Bash", "input": {"command": "ls"}, "result": {"text": "…", "isError": false}},
    {"id": "r4", "kind": "system", "subtype": "interrupted", "text": "plain text"},
    {"id": "r5", "kind": "result", "durationMs": 81234, "costUsd": 0.42}
  ],
  "stream": "Markdown that a streaming scenario appends piece by piece"
}
```

`rows` is the whole conversation, oldest first. `result` of a tool row can be `null` (still running).

### What each row must show

An implementation may not render less than this, or its numbers do not count.

- `user`: a right-aligned bubble with the text, wrapped, selectable.
- `assistant`: Markdown: headings, paragraphs, bold, italic, inline code, links,
  bullet and numbered lists (nested), block quotes, fenced code blocks (monospace
  box that scrolls sideways, no syntax coloring needed), tables as a grid, rules.
  Text is selectable, and a selection can run across the paragraphs of one message.
- `thinking`: one collapsed line; a click shows the text.
- `tool`: one collapsed line with an icon, the tool name, a one-line summary of
  the input and a status mark (done, failed, running). A click opens a card with
  the input and the result in monospace, the result at most 320 pt tall and
  scrollable. A second click on the card's header closes it.
- `system`, `result`: one line.
- The column of rows is at most 820 pt wide, centered.
- Rows far from the viewport need not exist as views (virtualization is allowed
  and expected). A scroll bar shows the position in the loaded rows.

## Scenario

```json
{
  "spec": 1,
  "name": "history-scroll",
  "fixture": "mixed-5k",
  "viewport": {"width": 1100, "height": 900},
  "history": {"initialRows": 80, "pageRows": 300, "pageDelayMs": 60},
  "steps": [
    {"op": "wait", "ms": 1500},
    {"op": "scroll", "label": "first visit", "direction": "up", "velocity": 3000, "durationMs": 12000}
  ]
}
```

- `viewport`: size of the transcript's visible area in points (CSS px). The window is on screen, at the display's native scale.
- `history`: the transcript opens showing the last `initialRows` rows, scrolled to
  the end. When the top of the loaded rows comes within one viewport height of the
  visible area, the next `pageRows` older rows arrive `pageDelayMs` later and are
  put above; the rows in view must stay where they are. `{"all": true}` instead
  loads every row at once.
- `steps` run in order. A step with a `label` is a measured segment.

| `op` | Fields | Meaning |
|---|---|---|
| `wait` | `ms` | Idle. |
| `scroll` | `direction` (`up` toward older rows, `down`), `velocity` (pt/s), `durationMs` | The scroll offset follows the clock: at time `t` into the step it is `start ± velocity × t`, clamped to the content. A late frame therefore moves further; the step always takes `durationMs`. Content that grows above the view (history, measured heights) shifts `start` by the same amount, so the motion continues from where the rows are. |
| `toggle` | `count`, `intervalMs`, `close` (bool) | Click, one every `intervalMs`, the first `count` collapsed tool rows that are fully in view, from the bottom one up (rows above a clicked row do not move, so the others stay in view), with real pointer events at the row. With `close`, then click the header of each opened row in the reverse order, top one first (closing a card brings the ones below it back into view). A target that is out of view when its turn comes is scrolled into view first and counted in `extra.toggleScrolledIntoView`. The step lasts one `intervalMs` per click. |
| `resize` | `dw` (pt), `settleMs` | Change the viewport width by `dw`, then idle for `settleMs`. |
| `stream` | `chars`, `charsPerSecond`, `chunkMs` | Append the next `chars` characters of the fixture's `stream` text to a streaming assistant row at the end, a chunk every `chunkMs`. The row keeps its place in `stream` between steps. |
| `toBottom` | | Jump to the end and follow new content again. |

Driving `scroll` by setting the offset once per display refresh is the baseline
every stack must support (`"input": "offset"` in the result). A stack may also
offer scroll-wheel events through its normal event path (`"input": "events"`);
results of the two are not compared with each other.

## Measurements

Per measured segment. A "frame" is one display refresh callback on the UI
thread (`CADisplayLink`, `requestAnimationFrame`). `period` is 1000 / refresh rate.
The callback must fire on every refresh for the whole run, also while nothing
changes; an engine that skips callbacks when idle has to be kept awake. It must
follow the display the window is on: an app that is not active can be handed
the main display's clock instead, which reads as dropped frames on any other
display.

These frames are what the UI thread delivered, not what reached the glass:
work in other threads and processes (rasterizing, compositing, the window
server) is not seen, and neither is its CPU time. Compare stacks with that in
mind.

| Field | Definition |
|---|---|
| `durationMs`, `frames` | Wall time of the segment and the callbacks in it |
| `frameIntervalMs` | `p50`, `p95`, `p99`, `max` of the time between callbacks |
| `droppedFrames` | Sum over intervals of `max(0, round(interval / period) - 1)` |
| `hitchMsPerS` | Sum of `interval - period` over intervals longer than `1.5 × period`, divided by the segment's seconds |
| `mainBusyMs` | CPU time of the UI thread during the segment |
| `rowsEntered` | Rows that came into the viewport during the segment |
| `overlapFrames`, `worstOverlapPt` | Frames in which a visible row's content was taller than the space it had (it covers its neighbors or is cut off), and the largest excess |
| `blankFrames`, `worstBlankPt` | Frames in which a visible row had no content, or content shorter than its space by more than 2 pt, and the largest gap |
| `jumpFrames`, `worstJumpPt` | Frames in which a row that stayed in view moved on screen by more than 2 pt beyond the change of the scroll offset in that frame (not counting the shift applied on purpose when content grew above the view). During `stream` while scrolled away from the end, and during `toggle` for rows above the clicked one, that means no movement; during `stream` while following the end, rows move up by what the content grew. Not checked during `resize`, where every row reflows |
| `settledBad` | Rows still overlapping or blank 700 ms after the segment ended, or just before the next step that is not a `wait` if that comes sooner. Checked by measuring the rows in view afresh. Must be 0 |
| `clickToSettledMs` | `toggle` only: `p50` and `max` time from a click to the first frame after which the clicked row's height no longer changes |

Per run: `openMs` (from starting to load the fixture to the first frame with the
last row laid out) and `memoryMb` (physical footprint of all of the app's
processes at the end).

Overlap, blank and jump are checked on every frame, after layout, against what
is about to be shown. They are what a reader sees as rows covering each other,
empty areas and content jerking.

### A run counts only if

- the window was visible (not covered, not minimized) for the whole run;
- in the first idle second the median frame interval was within 10% of `period`
  (otherwise the display callback is being throttled);
- the fixture's SHA-256 matches the one in the result.

A run that does not count exits non-zero and writes `"valid": false` with the reason.

### Display

The refresh rate differs between displays, and with it every frame number. The
environment variable `BENCH_DISPLAY` picks where the window goes: `internal` (the
built-in panel), `main` (default) or a 0-based index. `env.refreshHz` is that
display's rate and `env.display` its name. Results are compared only at the
same refresh rate.

## Result

`--out` file of one run:

```json
{
  "spec": 1,
  "stack": "binary-macos",
  "variant": "table+swiftui rows",
  "rev": "<git sha>",
  "valid": true,
  "input": "offset",
  "env": {"os": "macOS 26.0.1", "machine": "Mac16,7", "display": "Built-in Retina Display", "refreshHz": 120, "scale": 2},
  "scenario": "history-scroll",
  "fixture": {"name": "mixed-5k", "sha256": "…"},
  "openMs": 180,
  "memoryMb": 410,
  "segments": [
    {"label": "first visit", "durationMs": 12000, "frames": 1432,
     "frameIntervalMs": {"p50": 8.3, "p95": 9.1, "p99": 16.7, "max": 41.6},
     "droppedFrames": 12, "hitchMsPerS": 3.1, "mainBusyMs": 5210, "rowsEntered": 2100,
     "overlapFrames": 0, "worstOverlapPt": 0, "blankFrames": 0, "worstBlankPt": 0,
     "jumpFrames": 0, "worstJumpPt": 0, "settledBad": 0}
  ],
  "extra": {}
}
```

Anything an implementation measures beyond this goes under `extra`.

## Running a stack

Each implementation provides `stacks/<stack>.json`:

```json
{
  "stack": "binary-macos",
  "build": "…shell command, run from the repository root…",
  "run": "…shell command with {scenario} {fixture} {out} placeholders…"
}
```

The `run` command shows a window, plays the scenario, writes the result to
`{out}` and exits. It must not read the user's settings, connect to a server, or
need the app to be frontmost.

```
node bench/fixtures/generate.mjs
node bench/run.mjs --stack binary-macos [--scenario history-scroll] [--runs 3]
node bench/compare.mjs bench/results/a.json bench/results/b.json
```

Run one stack at a time on an otherwise idle machine; numbers taken while
something else is rendering or compiling are for checking that a scenario works,
not for comparing.
