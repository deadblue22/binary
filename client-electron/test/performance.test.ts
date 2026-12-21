// The performance overlay's arithmetic (shared/performance.ts) and the main
// process's readers of other processes (src/main/process-metrics.ts).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FrameRing, busyShare, frameStats, hudText, periodMs, trimSamples, type CpuSample } from '../src/shared/performance.ts';
import { RotatingFootprint, parseFootprint, parseProcStat, parsePsThreads, psTimeMs } from '../src/main/process-metrics.ts';

const P120 = 1000 / 120;

/** A ring with frames at the given times. */
function ring(times: number[], capacity?: number): FrameRing {
  const r = new FrameRing(capacity);
  for (const t of times) r.push(t);
  return r;
}

test('FPS: frames in the last second, measured back from the newest frame', () => {
  // 120 Hz for 3 s.
  const times = Array.from({ length: 361 }, (_, i) => i * P120);
  const r = ring(times);
  const s = frameStats(r, 3000.1, P120);
  assert.equal(s.frames, 120);
  assert.ok(Math.abs(s.longestMs - P120) < 1e-9);
  assert.equal(s.dropped, 0);
  // A display a little fast, or uneven frame times, still read 120, not 121.
  const fast = ring(Array.from({ length: 361 }, (_, i) => i * (1000 / 120.3)));
  assert.equal(frameStats(fast, 360 * (1000 / 120.3) + 3, P120).frames, 120);
  const jitter = ring(Array.from({ length: 361 }, (_, i) => i * P120 + (i % 2 ? 0.9 : -0.9)));
  for (const lag of [0, 2, 5]) assert.equal(frameStats(jitter, 360 * P120 + 0.9 + lag, P120).frames, 120);
  // No frame lately (a stall, a hidden window): the second ends now, and empties.
  assert.equal(frameStats(r, 5000, P120).frames, 0);
  // A frame exactly 1 s old is out; one at `now` is in.
  assert.equal(frameStats(ring([0, 500, 1000]), 1000, P120).frames, 2);
  // Nothing yet, or only one frame: no interval.
  assert.deepEqual(frameStats(new FrameRing(), 1000, P120), { frames: 0, longestMs: 0, dropped: 0 });
  assert.deepEqual(frameStats(ring([900]), 1000, P120), { frames: 1, longestMs: 0, dropped: 0 });
  // Frames after `now` (none in practice) are left out.
  assert.equal(frameStats(ring([100, 200, 1200]), 1000, P120).frames, 2);
});

test('Frame: longest interval ending in the window and dropped = Σ max(0, round(interval / period) - 1)', () => {
  // 60 Hz with a 50 ms hitch (3 periods late: round(50 / 16.67) - 1 = 2) and a 25 ms one (round(1.5) - 1 = 1).
  const p = 1000 / 60;
  const times: number[] = [];
  let t = 0;
  for (let i = 0; i < 30; i++) times.push((t += p));
  times.push((t += 50));
  for (let i = 0; i < 10; i++) times.push((t += p));
  times.push((t += 25));
  for (let i = 0; i < 10; i++) times.push((t += p));
  const s = frameStats(ring(times), t, p, 2000);
  assert.ok(Math.abs(s.longestMs - 50) < 1e-9);
  assert.equal(s.dropped, 3);
  assert.equal(s.frames, times.length);
  // The interval that ends at the window's first frame counts (it ended inside the window); one ending before does not.
  const r = ring([0, 300, 1100, 1110]);
  const w = frameStats(r, 1500, 10);
  assert.equal(w.frames, 2);
  assert.equal(w.longestMs, 800);
  assert.equal(w.dropped, 79 + 0);
  // 1.4 periods rounds to 1 (nothing dropped), 1.6 to 2 (one dropped), as the benchmark counts.
  assert.equal(frameStats(ring([0, P120 * 1.4, P120 * 3]), 100, P120).dropped, 1);
});

test('the ring keeps its last frames only; older ones never count', () => {
  const r = ring(Array.from({ length: 100 }, (_, i) => i * 10), 16);
  assert.equal(r.times.length, 16);
  const s = frameStats(r, 990, 10, 1000);
  // Only 16 frames are held: 15 intervals of 10 ms.
  assert.equal(s.frames, 16);
  assert.equal(s.longestMs, 10);
  assert.equal(s.dropped, 0);
  r.clear();
  assert.equal(frameStats(r, 990, 10).frames, 0);
});

test('Main: busy share over the last second from cumulative CPU time', () => {
  assert.equal(busyShare([]), null);
  assert.equal(busyShare([{ t: 0, cpuMs: 0 }]), null);
  // Readings every 0.5 s: the newest against the one 1 s before.
  const s: CpuSample[] = [{ t: 0, cpuMs: 0 }, { t: 500, cpuMs: 400 }, { t: 1000, cpuMs: 500 }, { t: 1500, cpuMs: 520 }];
  assert.equal(busyShare(s), (520 - 400) / 1000);
  assert.equal(busyShare(s.slice(0, 3)), 0.5);
  // Only half a second of readings so far: that half.
  assert.equal(busyShare(s.slice(0, 2)), 0.8);
  // A late reading (1.2 s apart) still pairs; one 2 s apart does not.
  assert.equal(busyShare([{ t: 0, cpuMs: 0 }, { t: 1200, cpuMs: 600 }]), 0.5);
  assert.equal(busyShare([{ t: 0, cpuMs: 0 }, { t: 2000, cpuMs: 600 }]), null);
  // ps rounds to 10 ms: a share just over 1 or under 0 is clamped.
  assert.equal(busyShare([{ t: 0, cpuMs: 0 }, { t: 1000, cpuMs: 1010 }]), 1);
  assert.equal(busyShare([{ t: 0, cpuMs: 10 }, { t: 1000, cpuMs: 0 }]), 0);
  // Trimming keeps two readings at least and drops those older than 2 s.
  const many: CpuSample[] = Array.from({ length: 10 }, (_, i) => ({ t: i * 500, cpuMs: i * 100 }));
  trimSamples(many, 4500);
  assert.deepEqual(many.map((x) => x.t), [2500, 3000, 3500, 4000, 4500]);
  assert.equal(busyShare(many), 0.2);
  const two: CpuSample[] = [{ t: 0, cpuMs: 0 }, { t: 500, cpuMs: 1 }];
  trimSamples(two, 10_000);
  assert.equal(two.length, 2);
});

test('the four lines as shown, and the Frame line\'s color', () => {
  const s = { refreshHz: 119.88, mainBusy: 0.374, memoryMb: 511.6 };
  const t = hudText({ frames: 118, longestMs: 24.94, dropped: 2 }, s);
  assert.deepEqual(t, { fps: '118 / 120', frame: '24.9 ms · 2 dropped', main: '37%', memory: '512 MB', frameTone: 'warning' });
  assert.equal(hudText({ frames: 120, longestMs: 8.4, dropped: 0 }, s).frameTone, 'muted');
  // Over 4 periods (33.4 ms at 120 Hz): danger, whatever dropped says.
  assert.equal(hudText({ frames: 100, longestMs: 34, dropped: 3 }, s).frameTone, 'danger');
  assert.equal(hudText({ frames: 100, longestMs: 33, dropped: 3 }, s).frameTone, 'warning');
  // Before the main process's first sample: the rate and its numbers are dashes, the period 60 Hz.
  assert.deepEqual(hudText({ frames: 0, longestMs: 0, dropped: 0 }, null), { fps: '0 / –', frame: '0.0 ms · 0 dropped', main: '–', memory: '–', frameTone: 'muted' });
  assert.equal(hudText({ frames: 0, longestMs: 0, dropped: 0 }, { refreshHz: 60, mainBusy: null, memoryMb: null }).main, '–');
  // The first second after it turns on: every value a dash, muted.
  assert.deepEqual(hudText({ frames: 50, longestMs: 90, dropped: 9 }, s, false), { fps: '–', frame: '–', main: '–', memory: '–', frameTone: 'muted' });
  assert.equal(periodMs(null), 1000 / 60);
  assert.equal(periodMs(120), P120);
});

test('ps and /proc readings: the main thread\'s CPU time', () => {
  assert.equal(psTimeMs('0:01.51'), 1510);
  assert.equal(psTimeMs('1:02:03.45'), 3723450);
  assert.equal(psTimeMs('2-00:00:01.00'), 172801000);
  assert.equal(psTimeMs('COMMAND'), null);
  assert.equal(psTimeMs(''), null);
  const ps = [
    'USER     PID   TT   %CPU STAT PRI     STIME     UTIME COMMAND                    ',
    'me     7251   ??   10.0 S    20T   0:00.05   0:01.51 /Applications/Binary Electron.app/Contents/Fr   0:01.51   0:00.05',
    '       7251         0.0 S    20T   0:00.00   0:00.30           0:00.30   0:00.00',
    '',
  ].join('\n');
  assert.equal(parsePsThreads(ps), 1560);
  assert.equal(parsePsThreads('USER PID\n'), null);
  // /proc/<pid>/task/<pid>/stat: a command with spaces and parentheses; utime 250 and stime 30 ticks.
  const stat = '4242 (Binary (Renderer) x) S 1 4242 4242 0 -1 4194560 100 0 0 0 250 30 0 0 20 0 30 0 1000 0 0';
  assert.equal(parseProcStat(stat), 2800);
});

test('footprint output: phys_footprint per process', () => {
  const one = [
    '======================================================================',
    'Binary Electron Helper (Renderer) [68317]: 64-bit    Footprint: 161597240 B (16384 bytes per page)',
    '======================================================================',
    '',
    'Auxiliary data:',
    '    phys_footprint: 161630008 B',
    '    phys_footprint_peak: 161810232 B',
    '',
    'Binary Electron [68308]: 64-bit    Footprint: 66226000 B (16384 bytes per page)',
    'Summary Footprint: 812616896 B',
  ].join('\n');
  assert.deepEqual([...parseFootprint(one)], [[68317, 161630008], [68308, 66226000]]);
  assert.equal(parseFootprint('footprint: error').size, 0);
});

test('memory: every process read once, then one per poll, longest ago first; a process that ended drops out', async () => {
  const reads: number[][] = [];
  let mb = 10;
  const fp = new RotatingFootprint(async (pids) => {
    reads.push(pids);
    return new Map(pids.filter((p) => p !== 4).map((p) => [p, mb * 1048576]));
  });
  assert.equal(await fp.poll([1, 2, 3]), 30);
  assert.deepEqual(reads, [[1], [2], [3]]);
  mb = 20;
  assert.equal(await fp.poll([1, 2, 3]), 40);
  assert.equal(await fp.poll([1, 2, 3]), 50);
  assert.deepEqual(reads.slice(3), [[1], [2]]);
  // A new process is read at once; one that ended is no longer counted.
  assert.equal(await fp.poll([1, 3, 5]), 20 + 10 + 20);
  assert.deepEqual(reads.slice(5), [[5]]);
  // A process footprint can't read counts its working set meanwhile; with none, the total waits.
  assert.equal(await fp.poll([1, 3, 5, 4], (p) => (p === 4 ? 7 : undefined)), 20 + 10 + 20 + 7);
  const fresh = new RotatingFootprint(async () => new Map());
  assert.equal(await fresh.poll([4]), null);
  assert.equal(await fresh.poll([]), null);
});
