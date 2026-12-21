// The main process's half of the performance overlay (View → Show
// Performance; the page draws it: renderer/app/performance-hud.ts). While
// the performanceHUD setting is on and the main window is open, every 0.5 s
// it reads what the page cannot and sends it (`perf:sample`):
//   - the refresh rate of the display the window is on (read each time, so a
//     window moved to another display follows within half a second);
//   - the renderer main thread's busy share over the last second, from its
//     CPU time (process-metrics.ts: ps -M on macOS, /proc on Linux), the
//     quantity the benchmark reports as mainBusyMs (CDP ThreadTime). No
//     debugger is attached: the production app has no devtools, and the
//     end-to-end drivers and the benchmark own the one CDP client a page has;
//   - the physical footprint of all of the app's processes (app.getAppMetrics
//     lists them; RotatingFootprint reads them; elsewhere the working set,
//     Windows' private bytes).
// Off, nothing runs: no timer, no process started.

import { app, screen, type BrowserWindow } from 'electron';
import { busyShare, trimSamples, UPDATE_MS, type CpuSample, type PerformanceSample } from '../shared/performance.ts';
import { mainThreadCpuMs, RotatingFootprint } from './process-metrics.ts';
import type { AppearanceStore } from './appearance.ts';

/** Reads one window's numbers; keeps the readings the rolling second needs. */
export class PerformanceSampler {
  private cpu: CpuSample[] = [];
  private pid = 0;
  private readonly memory = new RotatingFootprint();

  async sample(win: BrowserWindow): Promise<PerformanceSample> {
    const refreshHz = screen.getDisplayMatching(win.getBounds()).displayFrequency;
    const pid = win.webContents.getOSProcessId();
    if (pid !== this.pid) {
      // A new renderer (reloaded, or it crashed and came back): its own CPU time.
      this.pid = pid;
      this.cpu = [];
    }
    const t0 = performance.now();
    const cpuMs = await mainThreadCpuMs(pid);
    const t = (t0 + performance.now()) / 2;
    if (cpuMs != null) trimSamples(this.cpu, t).push({ t, cpuMs });
    const metrics = app.getAppMetrics();
    let memoryMb: number | null;
    if (process.platform === 'darwin') {
      const ws = new Map(metrics.map((m) => [m.pid, m.memory.workingSetSize / 1024]));
      memoryMb = await this.memory.poll(metrics.map((m) => m.pid), (p) => ws.get(p));
    } else {
      memoryMb = metrics.reduce((s, m) => s + (m.memory.privateBytes ?? m.memory.workingSetSize) / 1024, 0);
    }
    return { refreshHz, mainBusy: busyShare(this.cpu), memoryMb };
  }
}

/**
 * Every 0.5 s, `send` gets a sample of `target()`'s window, until stopped.
 * A tick is skipped while the last one still reads.
 */
export function samplePeriodically(target: () => BrowserWindow | undefined, send: (win: BrowserWindow, s: PerformanceSample) => void): () => void {
  let sampler = new PerformanceSampler();
  let last: BrowserWindow | undefined;
  let busy = false;
  const tick = async () => {
    const w = target();
    if (!w || w.isDestroyed()) return;
    if (w !== last) {
      last = w;
      sampler = new PerformanceSampler();
    }
    if (busy) return;
    busy = true;
    try {
      const s = await sampler.sample(w);
      if (!w.isDestroyed()) send(w, s);
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(() => void tick(), UPDATE_MS);
  void tick();
  return () => clearInterval(timer);
}

/** Follows the performanceHUD setting: samples the main window while it is on. */
export function installPerformanceHud(appearance: AppearanceStore, mainWindow: () => BrowserWindow | undefined): void {
  let stop: (() => void) | null = null;
  const follow = (on: boolean) => {
    if (on && !stop) stop = samplePeriodically(mainWindow, (w, s) => w.webContents.send('perf:sample', s));
    else if (!on && stop) {
      stop();
      stop = null;
    }
  };
  appearance.onChange((a) => follow(a.performanceHUD));
  follow(appearance.value.performanceHUD);
}
