// Scenario player (adapted from bench/prototypes/electron/src/renderer/app.js)
// driving the port's real transcript: the fixture is turned into binaryd
// entries in the real transcript worker (items, tool pairing, Markdown,
// estimates) and shown by the real Transcript component. Measurements are
// the prototype's, per bench/SPEC.md.

import { Transcript, type Row } from '../src/renderer/transcript/transcript.ts';
import { KIND } from '../src/renderer/transcript/prep.ts';
import { WheelGlide } from '../src/renderer/transcript/glide.ts';
import type { FromWorker, ToWorker } from '../src/renderer/transcript/worker-protocol.ts';
import { Checker, quantiles, type CheckResult } from './metrics.ts';
import { PerformanceHud } from '../src/renderer/app/performance-hud.ts';
import type { FrameStats, HudText, PerformanceSample } from '../src/shared/performance.ts';

interface Host {
  config(): Promise<{
    scenario: Scenario; fixtureUrl: string; refreshHz: number; checks: boolean; input: string; overscan: number;
    shots: boolean; debug: boolean; fault: 'measure' | 'anchor' | null; premeasure: boolean; keepalive: boolean; inspector?: boolean; wheelGlide?: boolean;
    performanceHud?: boolean;
  }>;
  /** --performance-hud on: the main process's readings for the overlay, twice a second. */
  onPerfSample(fn: (s: PerformanceSample) => void): () => void;
  metrics(): Promise<Metrics>;
  /** The host's monotonic clock (Chromium TimeTicks = mach_absolute_time), in seconds, or null. */
  clock(): Promise<number | null>;
  /** The glass handshake (SPEC "Glass"): announces the window and waits for the tool (at most 10 s). */
  glass(): Promise<string>;
  click(x: number, y: number): Promise<void>;
  scrollGesture(x: number, y: number, dy: number, speed: number): Promise<void>;
  resize(dw: number): Promise<number[]>;
  shot(name: string): Promise<void>;
  done(result: unknown): Promise<void>;
  log(...args: unknown[]): void;
}
interface Metrics { timestamp: number; appCpuMs: number; windowServer: number | null; threadTime: number; taskDuration: number; layoutDuration: number; recalcStyleDuration: number; scriptDuration: number; nodes: number; jsHeapUsed: number }
interface Step { op: string; label?: string; ms?: number; direction?: string; velocity?: number; durationMs?: number; count?: number; intervalMs?: number; close?: boolean; dw?: number; settleMs?: number; chars?: number; charsPerSecond?: number; chunkMs?: number }
interface Scenario { name: string; history: { all?: boolean; initialRows: number; pageRows: number; pageDelayMs: number }; steps: Step[] }

const host = (window as unknown as { host: Host }).host;
const scroller = document.getElementById('scroller')!;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const r1 = (x: number) => Math.round(x * 10) / 10;

const cfg = await host.config();
const sc = cfg.scenario;
const period = 1000 / cfg.refreshHz;
// The real inspector column beside the transcript (--inspector on / BENCH_INSPECTOR=1).
if (cfg.inspector) (await import('./inspector.tsx')).mountInspector(document.body);
const tr = new Transcript(scroller, { overscan: cfg.overscan, fault: cfg.fault });
// The mouse wheel glide, as the app installs it with the setting on (its listener and the column's layer).
if (cfg.wheelGlide) new WheelGlide(tr);
// The app's performance overlay over the transcript (--performance-hud on / BENCH_PERFORMANCE_HUD=1); what it shows is kept per segment.
interface HudReading { t: number; text: HudText; frames: FrameStats; sample: PerformanceSample | null }
const hudReadings: HudReading[] = [];
if (cfg.performanceHud) {
  const hud = new PerformanceHud(document.body, { onSample: (fn) => host.onPerfSample(fn) });
  hud.onUpdate = (text, frames, sample) => hudReadings.push({ t: performance.now(), text, frames, sample });
}
const checker = new Checker(tr, scroller);
const invalid: string[] = [];
const extra: Record<string, unknown> & { notes: string[]; pages: number; toggleScrolledIntoView: number } = { pages: 0, toggleScrolledIntoView: 0, notes: [], wheelGlide: !!cfg.wheelGlide, wheelEvents: 0 };
// Wheel events the page got (the scenarios drive the offset; any here came from a real device over the window).
window.addEventListener('wheel', () => (extra.wheelEvents as number)++, { passive: true });

// ---- loading ------------------------------------------------------------------

const openStart = performance.now();
const worker = new Worker('../renderer/worker.js');
const VIEW = 1;
let fixtureMeta: { rows: number; name: string; stream: string } | null = null;
let batchWaiters: (() => void)[] = [];
worker.onmessage = (e: MessageEvent<FromWorker>) => {
  const m = e.data;
  if (m.type === 'fixture') fixtureMeta = { rows: m.rows, name: m.name, stream: m.stream };
  else if (m.type === 'ops') {
    tr.apply(m.ops, m.buf);
    const w = batchWaiters.shift();
    w?.();
  } else if (m.type === 'error') invalid.push('worker: ' + m.message);
};
const post = (m: ToWorker) => worker.postMessage(m);
post({ type: 'open', view: VIEW, colWidth: tr.colWidth });
post({ type: 'fixture', view: VIEW, url: cfg.fixtureUrl });
while (!fixtureMeta) await sleep(5);
const meta = fixtureMeta as { rows: number; name: string; stream: string };
const N = meta.rows;
/** Fixture rows [lo, N) are loaded. */
let lo = N;
const page = (from: number, to: number, reset: boolean) =>
  new Promise<void>((resolve) => {
    batchWaiters.push(resolve);
    post({ type: 'fixturePage', view: VIEW, from, to, reset });
  });

const all = !!sc.history?.all;
const initialRows = all ? Math.min(N, 400) : Math.min(N, sc.history.initialRows);
await page(N - initialRows, N, true);
lo = N - initialRows;
let openMs: number | null = null;

let pageInFlight = false;
async function loadAllRest() {
  while (lo > 0) {
    const from = Math.max(0, lo - 4000);
    await page(from, lo, false);
    lo = from;
  }
}
function maybeRequestPage() {
  if (all || pageInFlight || lo === 0) return;
  if (tr.top >= tr.vh) return; // the top of the loaded rows is not within one viewport
  pageInFlight = true;
  const to = lo;
  const from = Math.max(0, to - sc.history.pageRows);
  setTimeout(async () => {
    await page(from, to, false);
    lo = from;
    extra.pages++;
    pageInFlight = false;
  }, sc.history.pageDelayMs);
}

// ---- frame loop -------------------------------------------------------------------

interface Seg {
  label: string; direction: string | null; stoppedAt: number | null; t0: number; t1?: number; busy0: Metrics; busy1?: Metrics; frames: number; intervals: number[]; rowsEntered: number;
  overlapFrames: number; worstOverlap: number; blankFrames: number; worstBlank: number; jumpFrames: number; worstJump: number;
  settledBad: number | null; mounted: number; measured: number; clicks?: { p50: number; max: number };
  extra?: Record<string, unknown>; slow?: number[][]; clickEntries?: Click[];
}
interface Click { row: Row; t0: number | null; samples: [number, number][] }

let driver: { desired(ts: number): number } | null = null;
let seg: Seg | null = null;
let lastTs = 0;
const frameWork: number[] = [];
const checkWork: number[] = [];
let idleProbe: { until: number; intervals: number[] } | null = null;
let settleChecks: { seg: Seg; at: number }[] = [];
let tracked: Click[] = [];
const frameWaiters: (() => void)[] = [];
let prevVisible = new Set<Row>();

if (cfg.keepalive) {
  const k = document.createElement('div');
  k.className = 'keepalive';
  document.body.appendChild(k);
}

function onFrame(ts: number) {
  requestAnimationFrame(onFrame);
  const interval = lastTs ? ts - lastTs : 0;
  lastTs = ts;
  const desired = driver ? driver.desired(ts) : null;
  const st = tr.frame(desired);
  const tAfter = performance.now();
  frameWork.push(st.ms);
  maybeRequestPage();

  const lastRow = tr.lastItem();
  if (openMs == null && lastRow?.el && tr.isMeasured(lastRow) && Math.abs(tr.top - tr.maxTop()) < 1) {
    openMs = tAfter - openStart;
    if (all) void loadAllRest();
  }

  let res: CheckResult | null = null;
  if (cfg.checks && (seg || settleChecks.length)) {
    const c0 = performance.now();
    res = checker.run(!!seg && seg.frames > 0);
    checkWork.push(performance.now() - c0);
  } else {
    checker.advance();
  }
  if (idleProbe && idleProbe.until > ts && interval) idleProbe.intervals.push(interval);
  if (seg && driver && seg.direction && seg.stoppedAt == null) {
    // A scroll that reached the end of the content stops there.
    if (seg.direction === 'up' ? tr.top <= 0.5 : tr.top >= tr.maxTop() - 0.5) seg.stoppedAt = ts;
  }
  if (seg) {
    if (seg.frames > 0) seg.intervals.push(interval);
    if (cfg.debug && interval > 1.5 * period) (seg.slow ??= []).push([Math.round(ts - seg.t0), r1(interval), r1(st.ms)]);
    seg.frames++;
    const [a, b] = tr.visibleRange();
    const vis = new Set<Row>();
    let entered = 0;
    for (let i = a; i <= b; i++) {
      const r = tr.row(i);
      if (!r) continue;
      vis.add(r);
      if (!prevVisible.has(r)) entered++;
    }
    if (seg.frames > 1) seg.rowsEntered += entered;
    prevVisible = vis;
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
  for (const c of tracked) c.samples.push([tAfter, c.row.el ? c.row.el.getBoundingClientRect().height : NaN]);
  const due = settleChecks.filter((s) => ts >= s.at);
  if (due.length) {
    settleChecks = settleChecks.filter((s) => ts < s.at);
    const r = res ?? checker.run(false);
    for (const s of due) s.seg.settledBad = r.overlapRows + r.blankRows;
  }
  while (frameWaiters.length) frameWaiters.shift()!();
}
requestAnimationFrame(onFrame);
if (cfg.premeasure) {
  const idle = (deadline: IdleDeadline) => {
    if (openMs != null) tr.premeasure(deadline);
    requestIdleCallback(idle, { timeout: 500 });
  };
  requestIdleCallback(idle);
}
const nextFrame = () => new Promise<void>((r) => frameWaiters.push(r));

window.addEventListener('resize', () => tr.markResized());
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') invalid.push('page became hidden');
});

// ---- segments --------------------------------------------------------------------

const segments: Seg[] = [];

// The host's monotonic clock (Chromium TimeTicks, which is mach_absolute_time)
// minus performance.now(), in ms: the round trip with the least delay of a few.
async function clockOffset(): Promise<number | null> {
  let best: { rtt: number; offset: number } | null = null;
  for (let i = 0; i < 7; i++) {
    const a = performance.now();
    const ticks = await host.clock();
    const b = performance.now();
    if (ticks == null) return null;
    if (!best || b - a < best.rtt) best = { rtt: b - a, offset: ticks * 1000 - (a + b) / 2 };
  }
  return best!.offset;
}
let hostOffset: number | null = null;
const hostSeconds = (t: number) => (hostOffset == null ? null : Math.round((t + hostOffset) * 1000) / 1e6);

async function beginSegment(label: string, step: Step) {
  const busy = await host.metrics();
  checker.reset();
  prevVisible = new Set();
  seg = {
    label, direction: step.op === 'scroll' ? step.direction ?? null : null, stoppedAt: null, t0: performance.now(), busy0: busy, frames: 0, intervals: [], rowsEntered: 0,
    overlapFrames: 0, worstOverlap: 0, blankFrames: 0, worstBlank: 0, jumpFrames: 0, worstJump: 0,
    settledBad: null, mounted: 0, measured: 0,
  };
  return seg;
}

async function endSegment() {
  const s = seg!;
  s.t1 = performance.now();
  seg = null;
  s.busy1 = await host.metrics();
  if (cfg.checks) settleChecks.push({ seg: s, at: s.t1 + 700 });
  segments.push(s);
  return s;
}

function summarize(s: Seg) {
  const iv = s.intervals;
  let dropped = 0;
  let hitch = 0;
  for (const x of iv) {
    dropped += Math.max(0, Math.round(x / period) - 1);
    if (x > 1.5 * period) hitch += x - period;
  }
  const dur = s.t1! - s.t0;
  const span: { start: number | null; end: number | null; stoppedAt?: number | null } = { start: hostSeconds(s.t0), end: hostSeconds(s.t1!) };
  if (s.stoppedAt != null) span.stoppedAt = hostSeconds(s.stoppedAt);
  const out: Record<string, unknown> = {
    label: s.label,
    span,
    durationMs: Math.round(dur),
    frames: s.frames,
    frameIntervalMs: quantiles(iv),
    droppedFrames: dropped,
    hitchMsPerS: r1(hitch / (dur / 1000)),
    mainBusyMs: Math.round((s.busy1!.threadTime - s.busy0.threadTime) * 1000),
    appCpuMs: Math.round(s.busy1!.appCpuMs - s.busy0.appCpuMs),
    // Read by the host at both boundaries; it fills in windowServerCpuMs when it writes the result.
    windowServerReads: [s.busy0.windowServer, s.busy1!.windowServer],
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
  const hud = cfg.performanceHud ? hudSummary(s) : null;
  out.extra = {
    ...(hud ? { performanceHud: hud } : {}),
    taskDurationMs: Math.round((s.busy1!.taskDuration - s.busy0.taskDuration) * 1000),
    layoutMs: Math.round((s.busy1!.layoutDuration - s.busy0.layoutDuration) * 1000),
    styleMs: Math.round((s.busy1!.recalcStyleDuration - s.busy0.recalcStyleDuration) * 1000),
    scriptMs: Math.round((s.busy1!.scriptDuration - s.busy0.scriptDuration) * 1000),
    rowsMounted: s.mounted,
    rowsMeasured: s.measured,
    ...(s.extra ?? {}),
    ...(s.slow ? { slowFrames: s.slow.slice(0, 80) } : {}),
  };
  if (!cfg.checks) for (const k of ['overlapFrames', 'worstOverlapPt', 'blankFrames', 'worstBlankPt', 'jumpFrames', 'worstJumpPt', 'settledBad']) out[k] = null;
  return out;
}

/**
 * What the overlay showed during a segment, beside the segment's own numbers:
 * its updates whose second lies inside the segment, every other one summed
 * (non-overlapping seconds) for the dropped frames, and averaged for FPS and Main.
 */
function hudSummary(s: Seg) {
  const inside = hudReadings.filter((r) => r.t - 1000 >= s.t0 && r.t <= s.t1!);
  if (!inside.length) return { updates: 0 };
  const seconds = inside.filter((_, i) => i % 2 === 0);
  const mean = (xs: number[]) => (xs.length ? r1(xs.reduce((a, b) => a + b, 0) / xs.length) : null);
  const busy = inside.map((r) => r.sample?.mainBusy).filter((x): x is number => x != null);
  const mem = inside.map((r) => r.sample?.memoryMb).filter((x): x is number => x != null);
  return {
    updates: inside.length,
    seconds: seconds.length,
    meanFps: mean(inside.map((r) => r.frames.frames)),
    droppedInSeconds: seconds.reduce((a, r) => a + r.frames.dropped, 0),
    longestMs: r1(Math.max(...inside.map((r) => r.frames.longestMs))),
    meanMainPercent: busy.length ? r1((busy.reduce((a, b) => a + b, 0) / busy.length) * 100) : null,
    lastMemoryMb: mem.length ? Math.round(mem[mem.length - 1]) : null,
    shown: inside.map((r) => [r.text.fps, r.text.frame, r.text.main, r.text.memory].join(' | ')),
  };
}

// ---- steps ---------------------------------------------------------------------------

let streamPos = 0;

async function stepScroll(step: Step) {
  const sign = step.direction === 'up' ? -1 : 1;
  await nextFrame();
  return new Promise<void>((resolve) => {
    let start = tr.top;
    let tStart: number | null = null;
    tr.follow = false;
    tr.onShift = (d) => (start += d);
    driver = {
      desired(ts) {
        if (tStart == null) tStart = ts;
        const t = Math.min(ts - tStart, step.durationMs!);
        if (ts - tStart >= step.durationMs!) {
          queueMicrotask(() => {
            driver = null;
            tr.onShift = null;
            resolve();
          });
        }
        return start + (sign * step.velocity! * t) / 1000;
      },
    };
  });
}

async function stepScrollEvents(step: Step) {
  const sign = step.direction === 'up' ? -1 : 1;
  tr.follow = false;
  const dist = (step.velocity! * step.durationMs!) / 1000;
  const x = Math.round(scroller.clientWidth / 2);
  const y = Math.round(scroller.clientHeight / 2);
  const t0 = performance.now();
  await host.scrollGesture(x, y, -sign * dist, step.velocity!);
  const left = step.durationMs! - (performance.now() - t0);
  if (left > 0) await sleep(left);
}

function fullyInView(r: Row) {
  if (!r.el) return false;
  const vp = scroller.getBoundingClientRect();
  const b = (r.el.firstChild as HTMLElement).getBoundingClientRect();
  return b.top >= vp.top && b.bottom <= vp.bottom;
}

async function clickRow(row: Row, s: Seg) {
  if (!fullyInView(row)) {
    const want = tr.rowTop(tr.indexOf(row)) + 24 - tr.vh + 24;
    tr.follow = false;
    driver = { desired: () => want };
    await nextFrame();
    driver = null;
    await nextFrame();
    extra.toggleScrolledIntoView++;
  }
  const hdr = (row.el!.firstChild as HTMLElement).getBoundingClientRect();
  const x = Math.round(hdr.left + Math.min(60, hdr.width / 2));
  const y = Math.round(hdr.top + hdr.height / 2);
  const entry: Click = { row, t0: null, samples: [] };
  const done = new Promise<void>((resolve) => {
    tr.clickHook = (r, e) => {
      if (r !== row) return;
      entry.t0 = e.timeStamp;
      tracked.push(entry);
      tr.clickHook = null;
      resolve();
    };
  });
  await host.click(x, y);
  await done;
  s.clickEntries!.push(entry);
}

async function stepToggle(step: Step) {
  const s = seg!;
  s.clickEntries = [];
  const [a, b] = tr.visibleRange();
  const targets: Row[] = [];
  for (let i = b; i >= a && targets.length < step.count!; i--) {
    const r = tr.row(i);
    if (r && r.meta.k === KIND.tool && !r.meta.card && !r.expanded && fullyInView(r)) targets.push(r);
  }
  if (targets.length < step.count!) extra.notes.push(`toggle: only ${targets.length} collapsed tool rows in view`);
  const t0 = performance.now();
  const order = step.close ? [...targets, ...[...targets].reverse()] : targets;
  for (let k = 0; k < order.length; k++) {
    if (k === targets.length && cfg.shots) await host.shot('toggle-opened');
    const wait = t0 + k * step.intervalMs! - performance.now();
    if (wait > 0) await sleep(wait);
    await clickRow(order[k], s);
  }
  await sleep(step.intervalMs!);
  const times: number[] = [];
  for (const [n, c] of s.clickEntries.entries()) {
    const until = s.clickEntries[n + 1]?.t0 ?? Infinity;
    const smp = c.samples.filter(([t, h]) => t >= c.t0! && t < until && !Number.isNaN(h));
    if (!smp.length) continue;
    const final = smp[smp.length - 1][1];
    let k = smp.length - 1;
    while (k > 0 && Math.abs(smp[k - 1][1] - final) < 0.5) k--;
    times.push(smp[k][0] - c.t0!);
  }
  tracked = [];
  const q = quantiles(times);
  s.clicks = { p50: q.p50, max: q.max };
  s.extra = { clicks: times.length, clickMs: times.map(r1) };
}

async function stepStream(step: Step) {
  const text = meta.stream;
  const end = Math.min(text.length, streamPos + step.chars!);
  const begin = streamPos;
  const t0 = performance.now();
  if (!tr.streaming) tr.stream('text', text.slice(0, streamPos));
  while (streamPos < end) {
    await sleep(step.chunkMs!);
    const target = Math.min(end, begin + Math.round(((performance.now() - t0) * step.charsPerSecond!) / 1000));
    if (target > streamPos) {
      streamPos = target;
      tr.stream('text', text.slice(0, streamPos));
    }
  }
  await nextFrame();
  await nextFrame();
  if (seg) seg.extra = { streamParseMs: r1(tr.streamParseMs) };
}

async function stepResize(step: Step) {
  await host.resize(step.dw!);
  await sleep(step.settleMs!);
}

// ---- run ----------------------------------------------------------------------------------

while (openMs == null) await nextFrame();
const shot = async (name: string) => {
  if (!cfg.shots) return;
  await nextFrame();
  await nextFrame();
  await host.shot(name);
};
await shot('0-open');
hostOffset = await clockOffset();
if (hostOffset == null) invalid.push('no host clock (CDP Timestamp)');
await host.glass();
for (const [n, step] of sc.steps.entries()) {
  if (step.label) await beginSegment(step.label, step);
  switch (step.op) {
    case 'wait':
      if (n === 0) idleProbe = { until: performance.now() + 1000, intervals: [] };
      await sleep(step.ms!);
      break;
    case 'scroll':
      if (cfg.input === 'events') await stepScrollEvents(step);
      else await stepScroll(step);
      break;
    case 'toggle':
      await stepToggle(step);
      break;
    case 'stream':
      await stepStream(step);
      break;
    case 'resize':
      await stepResize(step);
      break;
    case 'toBottom':
      tr.toBottom();
      await nextFrame();
      break;
    default:
      invalid.push(`unknown op ${step.op}`);
  }
  if (step.label) {
    await endSegment();
    await shot(`${n + 1}-${step.label.replace(/\W+/g, '-')}`);
  }
}
while (settleChecks.length) await nextFrame();

if (!idleProbe || idleProbe.intervals.length < 10) {
  invalid.push('no idle second at the start to check the frame rate');
} else {
  const med = quantiles(idleProbe.intervals).p50;
  extra.idleMedianIntervalMs = med;
  if (Math.abs(med - period) > 0.1 * period) invalid.push(`idle frame interval ${med} ms vs period ${r1(period)} ms: callbacks throttled`);
}
extra.frameWorkMs = quantiles(frameWork);
if (checkWork.length) extra.checkMs = { ...quantiles(checkWork), total: Math.round(checkWork.reduce((x, y) => x + y, 0)) };
extra.domNodesAtEnd = (await host.metrics()).nodes;
extra.loadedRows = tr.count;

await host.done({
  variant: `client-electron Transcript (entries -> worker items -> rows), overscan ${cfg.overscan}${cfg.premeasure ? ', idle pre-measure' : ''}`,
  fixtureName: meta.name,
  checks: cfg.checks,
  openMs: Math.round(openMs!),
  segments: segments.map(summarize),
  invalid,
  extra,
});
