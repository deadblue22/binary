// The performance overlay (View → Show Performance, the performanceHUD
// setting): four lines in the top-right corner of the conversation, as the
// Swift client shows them:
//   FPS     118 / 120             frames in the last second / the display's rate
//   Frame   24.9 ms · 2 dropped   longest interval · dropped frames (warning / danger colors)
//   Main    37%                   the renderer main thread's busy share
//   Memory  512 MB                all of the app's processes
// A frame is one requestAnimationFrame callback of this page; while the
// overlay shows, a 1 px compositor-only animation keeps them coming on every
// refresh (Chromium skips them while nothing changes), as the benchmark does,
// so an idle window reads 120 / 120: what the page could deliver, the
// quantity the benchmark measures. Per frame: one store in a ring
// (shared/performance.ts). Twice a second: the arithmetic and the four text
// nodes. Values show `–` for the first second. The panel ignores the pointer
// and is a layout, style and paint containment root of fixed size (measured
// once, and again on a text size change), so it never lays out or restyles
// the transcript. Main, Memory and the refresh rate come from the main process
// (src/main/performance-hud.ts) through `source`.
//
//   const hud = new PerformanceHud(host, { onSample: (fn) => bridge().onPerformanceSample(fn) });
//   hud.destroy();

import { theme } from '../state/appearance.ts';
import { FrameRing, frameStats, hudText, periodMs, UPDATE_MS, WINDOW_MS, type FrameStats, type HudText, type PerformanceSample } from '../../shared/performance.ts';

export interface PerformanceSource {
  /** The main process's readings, twice a second; returns an unsubscribe function. */
  onSample(fn: (s: PerformanceSample) => void): () => void;
}

/** Labels are units, not translated. */
const LABELS = ['FPS', 'Frame', 'Main', 'Memory'] as const;

export class PerformanceHud {
  readonly el: HTMLElement;
  /** Called after each update with what it shows (benchmark, tests). */
  onUpdate: ((text: HudText, frames: FrameStats, sample: PerformanceSample | null) => void) | null = null;
  private readonly ring = new FrameRing();
  private readonly values: Text[] = [];
  private readonly frameLine: HTMLElement;
  private sample: PerformanceSample | null = null;
  private raf = 0;
  private readonly timer: ReturnType<typeof setInterval>;
  private readonly unsubscribe: () => void;
  private readonly stopTheme: () => void;
  private readonly started: number;

  constructor(host: HTMLElement, source: PerformanceSource) {
    const el = document.createElement('div');
    el.className = 'perf-hud continuous';
    el.setAttribute('aria-hidden', 'true');
    const lines: HTMLElement[] = [];
    for (const label of LABELS) {
      const line = document.createElement('div');
      line.className = 'perf-line';
      const l = document.createElement('span');
      l.className = 'perf-label';
      l.textContent = label;
      const v = document.createElement('span');
      v.className = 'perf-value';
      // The widest value the Frame line usually takes, hidden: the column keeps its width.
      const sizer = document.createElement('span');
      sizer.className = 'perf-sizer';
      sizer.textContent = '00.0 ms · 00 dropped';
      const value = document.createElement('span');
      value.className = 'perf-text';
      const text = document.createTextNode('');
      value.appendChild(text);
      v.append(sizer, value);
      line.append(l, v);
      el.appendChild(line);
      lines.push(line);
      this.values.push(text);
    }
    this.frameLine = lines[1];
    // Damage on every refresh, on the compositor only: frame callbacks keep coming while nothing else changes.
    const keepAwake = document.createElement('div');
    keepAwake.className = 'perf-keepawake';
    el.appendChild(keepAwake);
    host.appendChild(el);
    this.el = el;
    this.started = performance.now();

    this.unsubscribe = source.onSample((s) => (this.sample = s));
    const frame = (ts: number) => {
      this.ring.push(ts);
      this.raf = requestAnimationFrame(frame);
    };
    this.raf = requestAnimationFrame(frame);
    this.timer = setInterval(() => this.update(), UPDATE_MS);
    this.update();
    // Its size follows the text size and style (measured again a frame after a change).
    this.stopTheme = theme.subscribe(() => requestAnimationFrame(() => this.fit()));
  }

  /**
   * Measures the panel at its natural size and fixes it, so it can be fully
   * contained (`.sized`: contain: strict). Values never widen it: the column
   * is as wide as "00.0 ms · 00 dropped".
   */
  fit(): void {
    const st = this.el.style;
    this.el.classList.remove('sized');
    st.width = st.height = '';
    const r = this.el.getBoundingClientRect();
    if (!r.width) return;
    st.width = `${Math.ceil(r.width)}px`;
    st.height = `${Math.ceil(r.height)}px`;
    this.el.classList.add('sized');
  }

  /** Works out the last second and writes the text nodes that changed. */
  update(): void {
    const s = this.sample;
    const f = frameStats(this.ring, performance.now(), periodMs(s?.refreshHz));
    // Values from the first whole second on.
    const t = hudText(f, s, performance.now() - this.started >= WINDOW_MS);
    const next = [t.fps, t.frame, t.main, t.memory];
    for (let i = 0; i < 4; i++) if (this.values[i].data !== next[i]) this.values[i].data = next[i];
    const cls = t.frameTone === 'muted' ? 'perf-line' : `perf-line ${t.frameTone}`;
    if (this.frameLine.className !== cls) this.frameLine.className = cls;
    this.onUpdate?.(t, f, s);
  }

  destroy(): void {
    cancelAnimationFrame(this.raf);
    clearInterval(this.timer);
    this.unsubscribe();
    this.stopTheme();
    this.el.remove();
    this.onUpdate = null;
  }
}
