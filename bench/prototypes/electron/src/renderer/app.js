// Scenario player: loads the fixture through the worker, drives the
// transcript once per requestAnimationFrame, plays the steps of the scenario
// and collects the SPEC measurements.

import { Transcript } from "./transcript.js";
import { Checker, quantiles } from "./metrics.js";
import { CvTranscript } from "./cv.js";

const host = window.host;
const scroller = document.getElementById("scroller");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const r1 = (x) => Math.round(x * 10) / 10;

const cfg = await host.config();
const sc = cfg.scenario;
const period = 1000 / cfg.refreshHz;
if (cfg.renderer === "cv") cfg.checks = false;
const tr = new (cfg.renderer === "cv" ? CvTranscript : Transcript)(scroller, { overscan: cfg.overscan, fault: cfg.fault });
const checker = new Checker(tr, scroller);
const invalid = [];
const extra = { frameWorkMs: null, checkMs: null, pages: 0, toggleScrolledIntoView: 0, notes: [] };

// ---- loading ---------------------------------------------------------------

const openStart = performance.now();
const worker = new Worker("worker.js", { type: "module" });
let reqId = 0;
const pending = new Map();
worker.onmessage = (e) => {
  const m = e.data;
  if (m.type === "meta") pending.get("meta")?.(m);
  else if (m.type === "rows") {
    pending.get(m.req)?.(m);
    pending.delete(m.req);
  }
};
const prepare = (from, to) =>
  new Promise((resolve) => {
    const id = ++reqId;
    pending.set(id, resolve);
    worker.postMessage({ type: "prepare", req: id, from, to });
  });

const meta = await new Promise((resolve) => {
  pending.set("meta", resolve);
  worker.postMessage({ type: "load", url: cfg.fixtureUrl, colWidth: tr.colWidth });
});
const N = meta.count;
tr.init(N);
const all = !!sc.history?.all;
const initialRows = all ? Math.min(N, 400) : Math.min(N, sc.history.initialRows);
{
  const m = await prepare(N - initialRows, N);
  tr.insert(m.from, m.to, m.meta, m.packed, m.offsets);
}
let openMs = null;

// History pages. With {"all": true} the rest arrives at once (in a few
// batches from the end, so the view can show before all rows are prepared).
let pageInFlight = false;
async function loadAllRest() {
  let to = tr.lo;
  while (to > 0) {
    const from = Math.max(0, to - 4000);
    const m = await prepare(from, to);
    tr.insert(m.from, m.to, m.meta, m.packed, m.offsets);
    to = from;
  }
}
function maybeRequestPage() {
  if (all || pageInFlight || tr.lo === 0) return;
  if (tr.top >= tr.vh) return; // top of the loaded rows not within one viewport
  pageInFlight = true;
  const to = tr.lo;
  const from = Math.max(0, to - sc.history.pageRows);
  setTimeout(async () => {
    const m = await prepare(from, to);
    tr.insert(m.from, m.to, m.meta, m.packed, m.offsets);
    extra.pages++;
    pageInFlight = false;
  }, sc.history.pageDelayMs);
}

// ---- frame loop -----------------------------------------------------------

let driver = null; // {desired(ts) -> offset|null}
let seg = null; // the measured segment in progress
let lastTs = 0;
const frameWork = [];
const checkWork = [];
let idleProbe = null; // frame intervals of the first idle second
let settleChecks = []; // {seg, at}
let tracked = []; // toggle clicks: {i, t0, samples: [[t, h]]}
const frameWaiters = [];

const keepalive = cfg.keepalive ? document.createElement("div") : null;
if (keepalive) {
  keepalive.className = "keepalive";
  document.body.appendChild(keepalive);
}
let tick = 0;

function onFrame(ts) {
  requestAnimationFrame(onFrame);
  const interval = lastTs ? ts - lastTs : 0;
  lastTs = ts;
  const desired = driver ? driver.desired(ts) : null;
  const st = tr.frame(desired);
  const tAfter = performance.now();
  frameWork.push(st.ms);
  maybeRequestPage();

  if (openMs == null && tr.els[N - 1] && tr.measured[N - 1] && Math.abs(tr.top - tr.maxTop()) < 1) {
    openMs = tAfter - openStart;
    if (all) loadAllRest();
  }

  // Checks against the DOM about to be shown.
  let res = null;
  if (cfg.checks && (seg || settleChecks.length)) {
    const c0 = performance.now();
    res = checker.run(!!seg && seg.frames > 0);
    checkWork.push(performance.now() - c0);
  } else {
    checker.advance();
  }
  if (idleProbe && idleProbe.until > ts) {
    if (interval) idleProbe.intervals.push(interval);
  }
  if (seg && driver && seg.direction && seg.stoppedAt == null) {
    // A scroll that reached the end of the content stops there.
    if (seg.direction === "up" ? tr.top <= 0.5 : tr.top >= tr.maxTop() - 0.5) seg.stoppedAt = ts;
  }
  if (seg) {
    // The first callback's interval began before the segment.
    if (seg.frames > 0) seg.intervals.push(interval);
    if (cfg.debug && interval > 1.5 * period) (seg.slow ??= []).push([Math.round(ts - seg.t0), r1(interval), r1(st.ms)]);
    seg.frames++;
    const [a, b] = tr.visibleRange();
    const [pa, pb] = seg.prevRange;
    const kept = Math.max(0, Math.min(b, pb) - Math.max(a, pa) + 1);
    if (seg.frames > 1) seg.rowsEntered += b - a + 1 - kept;
    seg.prevRange = [a, b];
    if (res) {
      if (res.overlap > 0.5) {
        seg.overlapFrames++;
        seg.worstOverlap = Math.max(seg.worstOverlap, res.overlap);
      }
      if (res.blank > 2) {
        seg.blankFrames++;
        seg.worstBlank = Math.max(seg.worstBlank, res.blank);
      }
      if (res.jump > 2) {
        seg.jumpFrames++;
        seg.worstJump = Math.max(seg.worstJump, res.jump);
      }
    }
    seg.mounted += st.mounted;
    seg.measured += st.measured;
  }
  for (const c of tracked) {
    const el = tr.els[c.i];
    c.samples.push([tAfter, el ? el.getBoundingClientRect().height : NaN]);
  }
  const due = settleChecks.filter((s) => ts >= s.at);
  if (due.length) {
    settleChecks = settleChecks.filter((s) => ts < s.at);
    // Count rows (not frames) still overlapping or blank.
    const r = res ?? checker.run(false);
    for (const s of due) s.seg.settledBad = r.overlapRows + r.blankRows;
  }
  while (frameWaiters.length) frameWaiters.shift()();
}
requestAnimationFrame(onFrame);
if (cfg.premeasure) {
  const idle = (deadline) => {
    if (openMs != null) tr.premeasure(deadline);
    requestIdleCallback(idle, { timeout: 500 });
  };
  requestIdleCallback(idle);
}
const nextFrame = () => new Promise((r) => frameWaiters.push(r));

window.addEventListener("resize", () => tr.markResized());
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible") invalid.push("page became hidden");
});

// ---- segments ---------------------------------------------------------------

// The host's monotonic clock (Chromium TimeTicks, which is mach_absolute_time)
// minus performance.now(), in ms: the round trip with the least delay of a few.
async function clockOffset() {
  let best = null;
  for (let i = 0; i < 7; i++) {
    const a = performance.now();
    const ticks = await host.clock();
    const b = performance.now();
    if (ticks == null) return null;
    if (!best || b - a < best.rtt) best = { rtt: b - a, offset: ticks * 1000 - (a + b) / 2 };
  }
  return best.offset;
}
let hostOffset = null;
const hostSeconds = (t) => (hostOffset == null ? null : Math.round((t + hostOffset) * 1000) / 1e6);

async function beginSegment(label, step) {
  const busy = await host.metrics();
  checker.reset();
  seg = {
    label,
    direction: step.op === "scroll" ? step.direction : null,
    stoppedAt: null,
    t0: performance.now(),
    busy0: busy,
    frames: 0,
    intervals: [],
    rowsEntered: 0,
    prevRange: [0, -1],
    overlapFrames: 0,
    worstOverlap: 0,
    blankFrames: 0,
    worstBlank: 0,
    jumpFrames: 0,
    worstJump: 0,
    settledBad: cfg.checks ? null : null,
    mounted: 0,
    measured: 0,
  };
  return seg;
}

async function endSegment() {
  const s = seg;
  s.t1 = performance.now();
  seg = null;
  s.busy1 = await host.metrics();
  if (cfg.checks) settleChecks.push({ seg: s, at: s.t1 + 700 });
  segments.push(s);
  return s;
}

function summarize(s) {
  const iv = s.intervals;
  let dropped = 0;
  let hitch = 0;
  for (const x of iv) {
    dropped += Math.max(0, Math.round(x / period) - 1);
    if (x > 1.5 * period) hitch += x - period;
  }
  const dur = s.t1 - s.t0;
  const span = { start: hostSeconds(s.t0), end: hostSeconds(s.t1) };
  if (s.stoppedAt != null) span.stoppedAt = hostSeconds(s.stoppedAt);
  const out = {
    label: s.label,
    span,
    durationMs: Math.round(dur),
    frames: s.frames,
    frameIntervalMs: quantiles(iv),
    droppedFrames: dropped,
    hitchMsPerS: r1(hitch / (dur / 1000)),
    mainBusyMs: Math.round((s.busy1.threadTime - s.busy0.threadTime) * 1000),
    appCpuMs: Math.round(s.busy1.appCpuMs - s.busy0.appCpuMs),
    windowServerReads: [s.busy0.windowServer, s.busy1.windowServer],
    rowsEntered: s.rowsEntered,
    overlapFrames: s.overlapFrames,
    worstOverlapPt: r1(s.worstOverlap),
    blankFrames: s.blankFrames,
    worstBlankPt: r1(s.worstBlank),
    jumpFrames: s.jumpFrames,
    worstJumpPt: r1(s.worstJump),
    settledBad: s.settledBad,
  };
  if (s.clicks) out.clickToSettledMs = s.clicks;
  out.extra = {
    taskDurationMs: Math.round((s.busy1.taskDuration - s.busy0.taskDuration) * 1000),
    layoutMs: Math.round((s.busy1.layoutDuration - s.busy0.layoutDuration) * 1000),
    styleMs: Math.round((s.busy1.recalcStyleDuration - s.busy0.recalcStyleDuration) * 1000),
    scriptMs: Math.round((s.busy1.scriptDuration - s.busy0.scriptDuration) * 1000),
    rowsMounted: s.mounted,
    rowsMeasured: s.measured,
    ...(s.extra ?? {}),
    ...(s.slow ? { slowFrames: s.slow.slice(0, 80) } : {}),
  };
  if (!cfg.checks) {
    for (const k of ["overlapFrames", "worstOverlapPt", "blankFrames", "worstBlankPt", "jumpFrames", "worstJumpPt", "settledBad"]) out[k] = null;
  }
  return out;
}

// ---- steps ----------------------------------------------------------------

const segments = [];
let streamPos = 0;

async function stepScroll(step) {
  const sign = step.direction === "up" ? -1 : 1;
  await nextFrame();
  return new Promise((resolve) => {
    let start = tr.top;
    let tStart = null;
    tr.follow = false;
    tr.onShift = (d) => (start += d);
    driver = {
      desired(ts) {
        if (tStart == null) tStart = ts;
        const t = Math.min(ts - tStart, step.durationMs);
        if (ts - tStart >= step.durationMs) {
          queueMicrotask(() => {
            driver = null;
            tr.onShift = null;
            resolve();
          });
        }
        return start + (sign * step.velocity * t) / 1000;
      },
    };
  });
}

async function stepScrollEvents(step) {
  // Wheel input through Chromium's input pipeline (compositor-thread scrolling).
  const sign = step.direction === "up" ? -1 : 1;
  tr.follow = false;
  const dist = (step.velocity * step.durationMs) / 1000;
  const x = Math.round(scroller.clientWidth / 2);
  const y = Math.round(scroller.clientHeight / 2);
  const t0 = performance.now();
  // synthesizeScrollGesture: positive yDistance scrolls up (content moves down).
  await host.scrollGesture(x, y, -sign * dist, step.velocity);
  const left = step.durationMs - (performance.now() - t0);
  if (left > 0) await sleep(left);
}

// The row's click target (its header line; for a collapsed row, the row) is fully in view.
function fullyInView(i) {
  const el = tr.els[i];
  if (!el) return false;
  const vp = scroller.getBoundingClientRect();
  const r = el.firstChild.getBoundingClientRect();
  return r.top >= vp.top && r.bottom <= vp.bottom;
}

async function clickRow(i, seg) {
  if (!fullyInView(i)) {
    // Expanded rows above pushed it out of view: bring it in, as a user would.
    const want = tr.rowTop(i) + 24 - tr.vh + 24;
    tr.follow = false;
    driver = { desired: () => want };
    await nextFrame();
    driver = null;
    await nextFrame();
    extra.toggleScrolledIntoView++;
    if (cfg.debug) extra.notes.push(`scrolled to row ${i}: top ${Math.round(tr.rowTop(i) - tr.top)} h ${tr.h[i]}`);
  }
  const el = tr.els[i];
  const hdr = el.firstChild.getBoundingClientRect();
  const x = Math.round(hdr.left + Math.min(60, hdr.width / 2));
  const y = Math.round(hdr.top + hdr.height / 2);
  const entry = { i, t0: null, samples: [] };
  const done = new Promise((resolve) => {
    tr.clickHook = (row, e) => {
      if (row !== i) return;
      entry.t0 = e.timeStamp;
      tracked.push(entry);
      tr.clickHook = null;
      resolve();
    };
  });
  await host.click(x, y);
  await done;
  seg.clickEntries.push(entry);
}

async function stepToggle(step) {
  const s = seg;
  s.clickEntries = [];
  // From the bottom one up: opening a row moves only the rows below it.
  const [a, b] = tr.visibleRange();
  const targets = [];
  for (let i = b; i >= a && targets.length < step.count; i--) {
    if (tr.kind[i] === 3 && !tr.expanded[i] && fullyInView(i)) targets.push(i);
  }
  if (targets.length < step.count) extra.notes.push(`toggle: only ${targets.length} collapsed tool rows in view`);
  const t0 = performance.now();
  // With `close`, the opened rows' headers top one first (reverse order).
  const order = step.close ? [...targets, ...[...targets].reverse()] : targets;
  for (let k = 0; k < order.length; k++) {
    if (k === targets.length && cfg.shots) await host.shot("toggle-opened");
    const at = t0 + k * step.intervalMs;
    const wait = at - performance.now();
    if (wait > 0) await sleep(wait);
    await clickRow(order[k], s);
  }
  await sleep(step.intervalMs);
  if (!step.close) await shot("toggle-opened");
  // Settled: the first frame after which the clicked row's height no longer changes.
  const times = [];
  for (const [n, c] of s.clickEntries.entries()) {
    // Up to the next click (which may change the same row again).
    const until = s.clickEntries[n + 1]?.t0 ?? Infinity;
    const smp = c.samples.filter(([t, h]) => t >= c.t0 && t < until && !Number.isNaN(h));
    if (!smp.length) continue;
    const final = smp[smp.length - 1][1];
    let k = smp.length - 1;
    while (k > 0 && Math.abs(smp[k - 1][1] - final) < 0.5) k--;
    times.push(smp[k][0] - c.t0);
  }
  tracked = [];
  const q = quantiles(times);
  s.clicks = { p50: q.p50, max: q.max };
  s.extra = { clicks: times.length, clickMs: times.map(r1) };
}

async function stepStream(step) {
  if (!tr.stream) tr.startStream();
  const text = meta.stream;
  const end = Math.min(text.length, streamPos + step.chars);
  const begin = streamPos;
  const t0 = performance.now();
  while (streamPos < end) {
    await sleep(step.chunkMs);
    const target = Math.min(end, begin + Math.round(((performance.now() - t0) * step.charsPerSecond) / 1000));
    if (target > streamPos) {
      tr.appendStream(text.slice(streamPos, target));
      streamPos = target;
    }
  }
  await nextFrame();
  await nextFrame();
  if (seg) seg.extra = { streamParseMs: r1(tr.stream.parseMs) };
}

async function stepResize(step) {
  await host.resize(step.dw);
  await sleep(step.settleMs);
}

// ---- run --------------------------------------------------------------------

while (openMs == null) await nextFrame();
const shot = async (name) => {
  if (!cfg.shots) return;
  await nextFrame();
  await nextFrame();
  await host.shot(name);
};
await shot("0-open");
hostOffset = await clockOffset();
if (hostOffset == null) invalid.push("no host clock (CDP Timestamp)");
await host.glass();
for (const [n, step] of sc.steps.entries()) {
  if (step.label) await beginSegment(step.label, step);
  switch (step.op) {
    case "wait":
      if (n === 0) idleProbe = { until: performance.now() + 1000, intervals: [] };
      await sleep(step.ms);
      break;
    case "scroll":
      if (cfg.input === "events") await stepScrollEvents(step);
      else await stepScroll(step);
      break;
    case "toggle":
      await stepToggle(step);
      break;
    case "stream":
      await stepStream(step);
      break;
    case "resize":
      await stepResize(step);
      break;
    case "toBottom":
      tr.follow = true;
      await nextFrame();
      break;
    default:
      invalid.push(`unknown op ${step.op}`);
  }
  if (step.label) {
    await endSegment();
    await shot(`${n + 1}-${step.label.replace(/\W+/g, "-")}`);
  }
}
while (settleChecks.length) await nextFrame();

// Validity: the first idle second must run at the display's rate.
if (!idleProbe || idleProbe.intervals.length < 10) {
  invalid.push("no idle second at the start to check the frame rate");
} else {
  const med = quantiles(idleProbe.intervals).p50;
  extra.idleMedianIntervalMs = med;
  if (Math.abs(med - period) > 0.1 * period) invalid.push(`idle frame interval ${med} ms vs period ${r1(period)} ms: callbacks throttled`);
}
extra.frameWorkMs = quantiles(frameWork);
if (checkWork.length) extra.checkMs = { ...quantiles(checkWork), total: Math.round(checkWork.reduce((a, b) => a + b, 0)) };
extra.domNodesAtEnd = (await host.metrics()).nodes;
extra.loadedRows = tr.loadedCount;

await host.done({
  variant: cfg.renderer === "cv" ? "content-visibility, all rows in DOM (comparison only)" : `own virtualizer, overscan ${cfg.overscan}${cfg.premeasure ? ", idle pre-measure" : ""}`,
  fixtureName: meta.name,
  checks: cfg.checks,
  openMs: Math.round(openMs),
  segments: segments.map(summarize),
  invalid,
  extra,
});
