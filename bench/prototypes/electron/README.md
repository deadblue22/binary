# Electron prototype for the transcript benchmark

An Electron app that renders a benchmark fixture per `bench/SPEC.md`, plays a
scenario and writes the SPEC result JSON. It exists to answer one question:
how fast can a Chromium renderer show and scroll very long agent transcripts.

## Run

```
cd bench/prototypes/electron && npm ci && npm run build      # stacks/electron.json "build"
node bench/fixtures/generate.mjs
bench/prototypes/electron/node_modules/.bin/electron bench/prototypes/electron \
  --scenario bench/scenarios/fling.json --fixture bench/fixtures/out/mixed-5k.json --out /tmp/fling.json
```

Options (defaults first): `--display main|internal|<0-based index>` (or
`BENCH_DISPLAY`; reported as `env.display`, the display's name), `--input offset|events`, `--checks on|off`,
`--premeasure on|off`, `--keepalive on|off`, `--overscan 1` (viewports),
`--renderer virtual|cv`, and for debugging `--shots <dir>` (screenshots after
each segment), `--slow-frames` (long intervals in `extra`), `--fault
measure|anchor` (breaks the renderer on purpose to show the checks catch it).

The window opens on the chosen display without activating the app (accessory
activation policy, `showInactive()`, always on top so it is not covered),
`backgroundThrottling: false` plus the renderer/occlusion backgrounding
switches off. `env.refreshHz` is the window's display rate from Electron.

## Design

- **No framework.** One class (`src/renderer/transcript.js`) owns the DOM.
- **Own virtualization.** Rows near the viewport (1 viewport of overscan each
  side, unmounted beyond 2) exist as absolutely positioned elements moved
  with `transform`. Each row's slot (height + gap below) lives in a Fenwick
  tree indexed by fixture position, so offsets and "row at offset" are
  O(log n), and prepending history fills slots above without re-indexing.
- **Heights.** Collapsed tool/thinking/system/result rows have a fixed CSS
  height (24 px) and are never measured. Markdown and user rows start with an
  estimate computed in the worker from markdown-it's block tokens, and are
  measured once (cached until the column width changes). With
  `--premeasure on` (default), idle time (`requestIdleCallback`, one row per
  layout, at most 30 000 px from the view) measures rows in an invisible
  container, so the scroll path rarely measures anything.
- **One read/write pass per frame.** In `requestAnimationFrame`: requested
  changes (toggle, stream), mount, one batched height read, then scroll
  correction, then the writes of positions and `scrollTop`. No
  ResizeObserver feedback loop.
- **Anchoring.** The row at the top of the view is the anchor; any height
  change above it (history pages, estimates replaced by measurements, idle
  measurements) moves `scrollTop` by the same amount in the same frame, and
  the scroll driver's start moves with it (SPEC). Rows above a toggled row
  stay put. When pinned to the end, the view follows the end.
  `overflow-anchor` is off: Chromium's anchoring cannot see virtualized rows.
- **Worker.** `src/renderer/worker.js` reads and parses the fixture and
  prepares rows (Markdown parsed once to HTML with markdown-it, summaries,
  estimates). Heavy text comes back as one transferred UTF-8 ArrayBuffer per
  batch and is decoded only when a row is mounted or opened. When every row
  has been handed over the worker drops its copy.
- **Streaming.** `src/renderer/stream.js`: finished top-level blocks are
  parsed and turned into DOM once; only the open last block is re-parsed and
  replaced per chunk.

### What was tried

| Variant | Result (back to back, same machine, noisy) |
|---|---|
| `content-visibility: auto` with all rows in flow and native scroll anchoring (`--renderer cv`) | mixed-5k fling: 4–5× the main-thread time (≈3.3 s vs ≈0.55 s per 5 s segment), 57k DOM nodes; mixed-20k: 50 ms frames throughout, 230k nodes, +500 MB renderer memory. Rejected. |
| Own virtualizer, measure on mount only (`--premeasure off`) | offset input: no difference in validity; events input: 1–2 jump frames (50–80 pt) per fling, because a measurement correction written to `scrollTop` on the main thread races the compositor's scroll. |
| Own virtualizer + idle pre-measurement (default) | no jumps in either input mode; same frame intervals. |

## Measurements

- Frame intervals from `requestAnimationFrame` timestamps; `mainBusyMs` is
  the renderer main thread's CPU time (`ThreadTime` of CDP
  `Performance.getMetrics`), with `TaskDuration`, layout, style and script
  time under `extra`.
- `memoryMb`: sum of `phys_footprint` (`/usr/bin/footprint`) over every
  process of the app (browser, GPU, utility, renderer), per type in `extra`.
- `openMs`: from creating the loader worker (before the fixture is fetched)
  to the end of the first frame that has the last row mounted, measured and
  the view at the end.
- Overlap / blank / jump: each frame after the frame's DOM work, with
  `getBoundingClientRect` on the rows in view and the next row (no layout of
  anything else). A row's space is the distance to the next row's top minus
  the gap. Jump: a row in view in two consecutive frames moved by more than
  2 pt beyond `-(Δ scrollTop − anchor shift)`, plus the size change of a
  toggled/streamed row above it. Cost: ≈0.05 ms per frame (p95 0.1 ms),
  ≈50 ms per history-scroll run.
- `toggle` uses real input through CDP `Input.dispatchMouseEvent`;
  `clickToSettledMs` runs from the click event's `timeStamp` to the end of
  the frame after which the row's measured height no longer changes.
- `resize` is `BrowserWindow.setContentSize`.
- `--input events` uses CDP `Input.synthesizeScrollGesture` (mouse wheel,
  compositor-thread scrolling); reported separately. The per-frame checks
  then only see main-thread frames; checkerboarding on compositor-only
  frames would need a trace (not implemented).

## Deviations and harness choices

- **Keepalive (default on, as SPEC requires).** With nothing changing,
  Chromium on macOS delivers `requestAnimationFrame` only on every other
  vsync (seen at 100, 120 and 144 Hz). A 1 px compositor-thread opacity
  animation keeps every vsync damaged; it costs ≈5–10 ms/s of main-thread
  time. `--keepalive off` shows the raw behavior.
- **Toggle** opens targets from the bottom one up and closes them top one
  first (SPEC); a target out of
  view at its turn is scrolled into view first (`extra.toggleScrolledIntoView`).
- Tool input boxes are capped at 320 pt and scroll, like the result.
- The fixture's user rows are shown as plain wrapped text (SPEC: "the text").

## Not implemented

- Trace-based compositor frame stats (presented/dropped frames,
  checkerboarding) for `--input events`.
- Detecting partial occlusion of the window (only hidden/minimized/page
  visibility are checked; the window is kept on top instead).
- `--renderer cv` supports scroll/wait only and no checks.
