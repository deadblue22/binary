# Transcript rendering benchmark

A benchmark for how a client renders long agent transcripts. It is defined
without reference to a UI stack, so the shipping client and prototypes in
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
| `glass/` | Watches the window from outside the app and adds what reached the screen to a run's result ("Glass") |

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
server) is not seen here. "Glass" below measures what was shown, the same way
for every stack; `appCpuMs` and `windowServerCpuMs` count the CPU time beyond
the UI thread.

| Field | Definition |
|---|---|
| `durationMs`, `frames` | Wall time of the segment and the callbacks in it |
| `frameIntervalMs` | `p50`, `p95`, `p99`, `max` of the time between callbacks |
| `droppedFrames` | Sum over intervals of `max(0, round(interval / period) - 1)` |
| `hitchMsPerS` | Sum of `interval - period` over intervals longer than `1.5 × period`, divided by the segment's seconds |
| `span` | `start`, `end` of the segment in seconds of the host's monotonic clock (`mach_absolute_time`, the clock of CVDisplayLink, `CACurrentMediaTime` and Chromium's `TimeTicks`), for tools outside the app; `stoppedAt` when a `scroll` reached the end of the content and stopped |
| `mainBusyMs` | CPU time of the UI thread during the segment |
| `appCpuMs` | CPU time of all threads of all of the app's processes during the segment (an Electron app's browser, renderer, GPU and utility processes: `app.getAppMetrics()` `cumulativeCPUUsage`; a single-process app: `proc_pid_rusage`). A harness that leaves its own per-frame checks out of `mainBusyMs` leaves them out here too, so `appCpuMs - mainBusyMs` is the work off the UI thread |
| `windowServerCpuMs` | CPU time of the WindowServer process during the segment. A native app's compositing lands there, but so does everything else on screen (other apps, the glass capture): context, not the app's cost alone. The WindowServer runs as another user, whose `proc_pid_rusage` is refused without privileges, so harnesses read it with `ps -o time= -p <pid>` (setuid root) at the segment's start and end, off the UI thread: 10 ms resolution, and the two readings land within a few ms of the boundaries |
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
  "stack": "electron-app",
  "variant": "own virtualizer",
  "rev": "<git sha>",
  "valid": true,
  "input": "offset",
  "env": {"os": "macOS 26.0.1", "machine": "Mac16,7", "display": "Built-in Retina Display", "refreshHz": 120, "scale": 2},
  "scenario": "history-scroll",
  "fixture": {"name": "mixed-5k", "sha256": "…"},
  "openMs": 180,
  "memoryMb": 410,
  "segments": [
    {"label": "first visit", "span": {"start": 2351601.3148, "end": 2351613.3152}, "durationMs": 12000, "frames": 1432,
     "frameIntervalMs": {"p50": 8.3, "p95": 9.1, "p99": 16.7, "max": 41.6},
     "droppedFrames": 12, "hitchMsPerS": 3.1, "mainBusyMs": 5210, "appCpuMs": 6420, "windowServerCpuMs": 4100,
     "rowsEntered": 2100,
     "overlapFrames": 0, "worstOverlapPt": 0, "blankFrames": 0, "worstBlankPt": 0,
     "jumpFrames": 0, "worstJumpPt": 0, "settledBad": 0,
     "glass": {"refreshes": 1440, "frames": 1391, "frameIntervalMs": {"p50": 8.3, "p95": 16.7, "p99": 16.7, "max": 33.3},
               "coverage": 0.99, "uncapturedRefreshes": 9, "droppedFrames": 38, "paceErrorFrames": 4, "worstPaceErrorPt": 25,
               "unmatchedFrames": 0, "blankFrames": 0, "worstBlankPt": 0}}
  ],
  "glass": {"measured": true, "api": "…", "refreshHz": 120, "scale": 2, "toolCpuMsPerS": 95, "…": "…"},
  "extra": {}
}
```

Anything an implementation measures beyond this goes under `extra`. The
`glass` objects are added by the glass tool, not by the implementation.

## Glass

What reached the screen, refresh by refresh, measured from outside the app
and the same way for every stack: `glass/` (Swift, ScreenCaptureKit, no other
dependencies). `run.mjs` starts it next to each run when the process may
record the screen (`CGPreflightScreenCaptureAccess()`; it never asks), and
`--no-glass` skips it.

### How it captures

- **Handshake.** The runner sets `BENCH_GLASS=<dir>` for the run command and
  starts `glass --dir <dir> --scenario <file> --result <out>`. Once the
  transcript has opened, the harness writes `<dir>/window.json`: `pid`,
  `windowId` (CGWindowID), `content` (the transcript's visible area in points
  from the window's top left corner, title bar included), `scale`,
  `refreshHz`. The tool starts capturing and writes `<dir>/ready`, or
  `<dir>/failed` with the reason; the harness waits for one of the two, at
  most 10 s, before its first step. Every harness must do this.
- **Stream.** An `SCStream` of the window's display with a content filter that
  includes only the benchmark's window (nothing else on screen is drawn into
  it), cropped (`sourceRect`) to the rows' column: at most 820 pt wide,
  centered, clear of an overlay scroll bar, the viewport's height, at the
  display's scale; `minimumFrameInterval` half a refresh period, BGRA. A
  display stream calls back on the display's refreshes with each frame's
  `displayTime` (mach time of the refresh) and status: `complete` with the
  composited picture, or `idle` when nothing changed. Under load it skips
  some refreshes; the ones it skips are refreshes without a new picture (see
  below). (A desktop-independent window filter was tried and dropped: its
  frames come on the capture's own clock, 4–17 ms apart, so pictures that
  were on screen are skipped or repeated.)
- **Reduced as it arrives.** Each picture is reduced to a 64-bit hash per pixel
  row and a flag per pixel row that is exactly the background color (the most
  common pixel of the first picture, the opened transcript at rest), and then
  dropped. Only the pixel rows inside the frame's dirty rectangles are read;
  the others keep the previous picture's values. A picture is new when its
  hash differs from the previous one's. The vertical movement between two new
  pictures is the most common offset between rows whose hashes occur once in
  both (at least 12 rows agreeing).
- **Segments** are taken from the result: a segment's pictures are those with
  a display time in its `span` (plus four refreshes at the end, for what the
  last callbacks asked for); `op`, `velocity` and `direction` come from the
  scenario.

### Fields

Added to each segment with a `span` as `glass`:

| Field | Definition |
|---|---|
| `refreshes` | Refreshes of the display in the segment, `durationMs / period` |
| `frames` | New pictures of the rows' column shown in the segment |
| `frameIntervalMs` | `p50`, `p95`, `p99`, `max` of the time between new pictures |
| `coverage` | Callbacks per refresh in the segment |
| `uncapturedRefreshes` | Refreshes the capture skipped (no callback). They are counted as refreshes without a new picture |
| `droppedFrames` | `scroll` only: refreshes without a new picture between the first and the last new picture of the motion, `Σ max(0, round(interval / period) - 1)` over the intervals between new pictures, although the scroll asks for a new position on every refresh |
| `paceErrorFrames`, `worstPaceErrorPt` | `scroll` only: new pictures that moved by more than `max(2 pt, 0.3 × velocity × period)` away from `velocity × (time since the previous new picture)`, and the largest such error. The scroll follows the clock, so a picture that comes late but shows where the rows should be is not one; a picture that shows an old position (no movement, then a double step at the next refresh), or one that moved the wrong amount, is |
| `unmatchedFrames` | `scroll` only: new pictures whose movement could not be measured (too few distinctive rows in common: blank, or a different picture) |
| `blankFrames`, `worstBlankPt` | `scroll` only: new pictures with a band of rows of the column, at least 24 pt tall, that are all exactly the background color while a later picture (within 1 s) shows content at the same place in the transcript (followed by the measured movement), and the tallest such band |

The result also gets a top-level `glass`: `measured` (false with a `reason`
when there was no permission, the window was not found or the capture could
not start), the capture's settings, `restLongestBlankPt` (the tallest band of
background in the pictures before the first segment, for calibrating what a
natural gap is), `toolCpuMsPerS` and `scanMs` (the tool's own cost).

### How it relates to the UI-thread frames

`frames`, `droppedFrames` and `frameIntervalMs` of a segment count callbacks
the UI thread got; `glass.frames` and `glass.droppedFrames` count pictures that
reached the screen. A UI thread that is on time every refresh can still show
fewer pictures: the commit to the render server, rasterizing or compositing in
another process can miss a refresh. A stack whose callbacks are late usually
also drops on the glass. Glass numbers depend on everything else the window
server composites, so take them from a quiet machine.

### What it cannot see, and what it costs

Measured on an M4 Pro (macOS 26.0.1) with a 100 Hz main display, the 120 Hz
built-in panel and a 144 Hz display, with `glass-test` (below):

- **Rates.** Callbacks arrive on every refresh at 100, 120 and 144 Hz while
  nothing changes. Against a Metal layer that records when each drawable was
  presented (Core Animation's presented handler), the new pictures the tool
  counted matched the drawables presented within 1–4 per segment of 300–430
  refreshes, and
  its `droppedFrames` matched the refreshes without a new drawable (33/31,
  37/37, 5/5, 4/4 at 100 Hz), skipped refreshes included; individual
  pictures are placed one refresh away from the presented time in about 10%
  of cases. That check could only go as high as the compositor actually
  went: about 96, 110 and 103 new pictures per second at 100, 120 and 144 Hz
  (the window server did not show more of this window on that machine). On
  the 120 Hz built-in panel a scroll view moved by its main thread on a
  CVDisplayLink showed a new picture only on every other refresh, the
  callbacks in between `idle`, while its UI thread got every refresh: the
  panel ran that window at 60 Hz, which only the glass numbers show.
- **Skipped refreshes.** Under load the capture skips refreshes (no
  callback): 0–10% for the test window, up to 20% while a heavy transcript
  scrolls on a busy machine. In every Metal check the tool's count of new
  pictures stayed at or above the drawables presented, so the skipped
  refreshes were ones without a new picture, and they are counted so. That
  was checked with a light window only; `compare.mjs` notes segments where
  more than 5% were skipped.
- **Pixels only.** It sees the rows' column, not the scroll bar or the rest of
  the window. A picture that differs only outside the column is not new. A
  blank band is found only while scrolling, only when a later picture shows
  content at that place, and only at least 24 pt tall: a gap that the content
  really has, a row that is drawn late but never blank, or a band at the end
  of the motion are not counted. Content that changes while scrolling (a
  height estimate replaced by a measurement) can make a place look blank and
  then filled.
- **Movement** is measured to the pixel from rows whose hash occurs once in a
  picture; pictures with few such rows are `unmatched` and their movement is
  taken from the velocity for the blank check.
- **Cost.** The tool itself uses 70–130 ms of CPU per second at 100 Hz
  (`toolCpuMsPerS`); capturing adds about 50 ms/s to the WindowServer and
  20 ms/s to `replayd`, and no GPU time measurable in the WindowServer's
  accumulated GPU time (the test window scrolling, with and without the tool,
  three runs each).
- **Watching changes the app's CPU numbers.** In interleaved runs with and
  without the tool (Electron `fling`, 14 runs without, 17 with; the former
  native macOS client's `stream` and `fling`, 3 pairs) `appCpuMs` and
  `mainBusyMs` were 15–25% higher while the window was captured, in almost every pair. It is the
  capture, not the tool's work: it stays with the scanning turned off, with a
  60 pt strip instead of the column and with a shorter queue, and a process
  burning as much CPU as the tool does not cause it. Frame intervals and the
  UI thread's dropped frames did not change beyond the noise. So compare CPU
  numbers only between results with the same setting (`compare.mjs` notes
  when one side was watched and the other not), and take CPU numbers from
  `--no-glass` runs when they matter.

`glass-test --scenario glass/test-scenario.json --out <file>` is a window with
known defects for checking the tool: `--drop <n>` skips the scroll update on
every n-th refresh (the UI thread stays on time), `--freeze <ms>` blocks the
main thread once a second, `--blank <pt>` covers a band with background for
six refreshes once a second, `--metal` draws with Metal and records presented
times, `--reference` scrolls with a Core Animation animation. `glass/validate.mjs`
runs it with each defect and compares what the tool reports with where the
defects were, against a control at times between the defects. On a busy
machine (100 Hz, two runs): of the refreshes whose update was skipped, the
tool saw nothing new on 69–87% within a refresh (control 0–21%); after each
50 ms freeze its longest time without a new picture equalled the UI thread's
longest interval (110–200 ms; control 10–30 ms); a 200 pt band shown for 6
refreshes three times gave 12–18 blank pictures of at most 18 (clean runs:
0–1); and the Metal check above. The defects in the UI thread's own numbers
show only the freeze: the skipped updates and the blank band are invisible
to them.

## Running a stack

Each implementation provides `stacks/<stack>.json`:

```json
{
  "stack": "electron-app",
  "build": "…shell command, run from the repository root…",
  "run": "…shell command with {scenario} {fixture} {out} placeholders…"
}
```

The `run` command shows a window, plays the scenario, writes the result to
`{out}` and exits. It must not read the user's settings, connect to a server, or
need the app to be frontmost.

```
node bench/fixtures/generate.mjs
node bench/run.mjs --stack electron-app [--scenario history-scroll] [--runs 3] [--no-glass]
node bench/compare.mjs bench/results/a.json bench/results/b.json
```

`run.mjs` builds `glass/` with the stack and watches every run unless
`--no-glass` is given or the process may not record the screen (it says so
and goes on without). The tool needs the screen recording permission of the
terminal that starts the runner; it never asks for it.

Run one stack at a time on an otherwise idle machine; numbers taken while
something else is rendering or compiling are for checking that a scenario works,
not for comparing.
