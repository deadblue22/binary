// The performance overlay's arithmetic (View → Show Performance; the
// renderer draws it in renderer/app/performance-hud.ts, the main process
// samples the rest in src/main/performance-hud.ts). Pure, so tests check it.
//
// Every number covers the last second, updated twice a second:
//   FPS     frames (requestAnimationFrame callbacks) in the last second /
//           the display's refresh rate
//   Frame   the longest interval ending in the last second · the dropped
//           frames: Σ max(0, round(interval / period) - 1) (bench/SPEC.md)
//   Main    the renderer main thread's CPU time over the last second
//   Memory  the physical footprint of all of the app's processes

/** The span every number covers, ms. */
export const WINDOW_MS = 1000;
/** How often the numbers are worked out and shown, ms. */
export const UPDATE_MS = 500;

/**
 * Frame times in a ring: the only per-frame work is `push` (a store and an
 * increment). 1024 slots hold over 2 s at 480 Hz.
 */
export class FrameRing {
  readonly times: Float64Array;
  /** Frames pushed so far. */
  count = 0;
  private readonly mask: number;

  constructor(capacity = 1024) {
    const size = 2 ** Math.ceil(Math.log2(Math.max(2, capacity)));
    this.times = new Float64Array(size);
    this.mask = size - 1;
  }

  push(t: number): void {
    this.times[this.count++ & this.mask] = t;
  }

  /** The time of frame `i` (0: the first pushed); valid for the last `times.length` frames. */
  at(i: number): number {
    return this.times[i & this.mask];
  }

  clear(): void {
    this.count = 0;
  }
}

export interface FrameStats {
  /** Frames in the last second. */
  frames: number;
  /** The longest interval ending in the last second, ms (0 with fewer than two frames). */
  longestMs: number;
  /** Σ max(0, round(interval / period) - 1) over those intervals. */
  dropped: number;
}

/**
 * The frames of the last second: those with a time in (end - 1000 + period / 2,
 * end], and the intervals that end at them (the first one's from the frame
 * before, when the ring still holds it). `end` is the newest frame when it is
 * recent (within two periods of `now`), else `now`. Measured from a frame,
 * a frame about one second back belongs to the previous second: a display a
 * little off its nominal rate, or frame times a little uneven, still read
 * 100 / 100, not 101 / 100.
 */
export function frameStats(ring: FrameRing, now: number, periodMs: number, windowMs = WINDOW_MS): FrameStats {
  const oldest = Math.max(0, ring.count - ring.times.length);
  let newest = ring.count - 1;
  while (newest >= oldest && ring.at(newest) > now) newest--;
  const end = newest >= oldest && now - ring.at(newest) < 2 * periodMs ? ring.at(newest) : now;
  const start = end - windowMs + periodMs / 2;
  let frames = 0;
  let longestMs = 0;
  let dropped = 0;
  for (let i = newest; i >= oldest; i--) {
    const t = ring.at(i);
    if (t <= start) break;
    frames++;
    if (i > oldest) {
      const interval = t - ring.at(i - 1);
      if (interval > longestMs) longestMs = interval;
      dropped += Math.max(0, Math.round(interval / periodMs) - 1);
    }
  }
  return { frames, longestMs, dropped };
}

/** A reading of a thread's cumulative CPU time. */
export interface CpuSample {
  /** When it was read, ms (any monotonic clock). */
  t: number;
  /** CPU time used so far, ms. */
  cpuMs: number;
}

/**
 * The share (0…1) of the last second a thread was busy, from readings of its
 * cumulative CPU time, oldest first: the CPU time between the newest reading
 * and the oldest one at most 1.25 s before it, over the time between them.
 * Null until there are two readings.
 */
export function busyShare(samples: readonly CpuSample[], windowMs = WINDOW_MS): number | null {
  if (samples.length < 2) return null;
  const last = samples[samples.length - 1];
  const first = samples.find((s) => last.t - s.t <= windowMs * 1.25 && s !== last);
  if (!first || last.t <= first.t) return null;
  return Math.min(1, Math.max(0, (last.cpuMs - first.cpuMs) / (last.t - first.t)));
}

/** Keeps the readings `busyShare` can still use (the last 2 s); returns the same array. */
export function trimSamples(samples: CpuSample[], now: number, keepMs = 2 * WINDOW_MS): CpuSample[] {
  let k = 0;
  while (k < samples.length - 2 && now - samples[k].t > keepMs) k++;
  if (k) samples.splice(0, k);
  return samples;
}

/** What the main process sends the overlay twice a second (`perf:sample`). */
export interface PerformanceSample {
  /** The refresh rate of the display the window is on, Hz. */
  refreshHz: number;
  /** The renderer main thread's busy share over the last second (0…1); null where it can't be read (Windows) or before two readings. */
  mainBusy: number | null;
  /** The physical footprint of all of the app's processes, MB; null until every process was read once. */
  memoryMb: number | null;
}

export type HudTone = 'muted' | 'warning' | 'danger';

export interface HudText {
  fps: string;
  frame: string;
  main: string;
  memory: string;
  /** The Frame line's color: danger when the longest interval is over 4 periods, warning when frames were dropped. */
  frameTone: HudTone;
}

/** What a value shows before there is one (the first full second, or a reading that can't be made). */
export const DASH = '–';

/**
 * The four values as the overlay shows them ("118 / 120", "24.9 ms · 2
 * dropped", "37%", "512 MB"); all `–` until `full` (the overlay has run a
 * whole second), as the Swift client shows them.
 */
export function hudText(f: FrameStats, s: PerformanceSample | null, full = true): HudText {
  const hz = s?.refreshHz;
  const period = periodMs(hz);
  if (!full) return { fps: DASH, frame: DASH, main: DASH, memory: DASH, frameTone: 'muted' };
  return {
    fps: `${f.frames} / ${hz ? Math.round(hz) : DASH}`,
    frame: `${f.longestMs.toFixed(1)} ms · ${f.dropped} dropped`,
    main: s?.mainBusy == null ? DASH : `${Math.round(s.mainBusy * 100)}%`,
    memory: s?.memoryMb == null ? DASH : `${Math.round(s.memoryMb)} MB`,
    frameTone: f.longestMs > 4 * period ? 'danger' : f.dropped > 0 ? 'warning' : 'muted',
  };
}

/** One refresh, ms; 60 Hz until the main process said what the display does. */
export function periodMs(refreshHz: number | null | undefined): number {
  return 1000 / (refreshHz && refreshHz > 0 ? refreshHz : 60);
}
