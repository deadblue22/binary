// The transcript as the session view shows it: the find bar above, the
// scrolling transcript, and the "Latest" button (bottom right, while the end
// is out of view). Owns the frame loop, idle measuring, window focus (hover
// shows only in the active window), the mouse wheel glide while the
// Appearance setting is on (glide.ts), the performance overlay while View →
// Show Performance is on (app/performance-hud.ts: over the transcript's top
// right corner, or the same corner of the detail when no session shows), and
// the find actions (state/actions.ts: the menu and the configurable
// shortcuts run them).

import { tr } from '../../shared/i18n.ts';
import { esc } from '../ui/html.ts';
import { FindBar } from './find.ts';
import { closeImageViewer } from './image-viewer.tsx';
import { sym } from './rows.ts';
import type { TranscriptSource } from './source.ts';
import { Transcript } from './transcript.ts';
import { WheelGlide } from './glide.ts';
import { appearance, theme } from '../state/appearance.ts';
import { signal } from '@preact/signals';
import { registerAction } from '../state/actions.ts';
import { TurnRail } from './turn-rail.tsx';
import { draft, type SessionRef } from '../state/navigation.ts';
import { PerformanceHud } from '../app/performance-hud.ts';
import { bridge, hasBridge } from '../ui/bridge.ts';

export class TranscriptPane {
  readonly el: HTMLElement;
  readonly transcript: Transcript;
  readonly find: FindBar;
  private rail: TurnRail;
  private readonly latest: HTMLButtonElement;
  private readonly cleanup: (() => void)[] = [];
  private source: TranscriptSource | null = null;
  private readonly hasSource = signal(false);
  private idle = 0;

  constructor(host: HTMLElement) {
    host.classList.add('transcript-pane');
    host.innerHTML = '<div class="transcript"><div class="column"></div></div>';
    this.el = host;
    const scroller = host.querySelector('.transcript') as HTMLElement;
    const t = new Transcript(scroller);
    this.transcript = t;
    this.rail = new TurnRail(t);
    this.find = new FindBar(t);
    host.insertBefore(this.find.el, scroller);
    const latest = document.createElement('button');
    latest.className = 'latest';
    latest.hidden = true;
    latest.innerHTML = `${sym('arrow.down')}<span>${esc(tr('Latest'))}</span>`;
    latest.addEventListener('click', () => t.toBottom());
    host.appendChild(latest);
    this.latest = latest;
    t.onAtBottom = (b) => (latest.hidden = b);
    // Text size and style: measure every row again.
    let first = true;
    const stopTheme = theme.subscribe(() => {
      if (first) return void (first = false);
      requestAnimationFrame(() => t.restyle());
    });
    this.cleanup.push(stopTheme);
    // Menus and configurable shortcuts run these (state/actions.ts).
    this.cleanup.push(
      // Find: a session open and not the new-session screen; the matches while the bar is open.
      registerAction('find', { run: () => this.find.open(), enabled: () => this.hasSource.value && !draft.value }),
      registerAction('nextMatch', { run: () => this.find.step(1), enabled: () => this.find.openSignal.value }),
      registerAction('previousMatch', { run: () => this.find.step(-1), enabled: () => this.find.openSignal.value }),
    );
    t.autoFrames();
    // The wheel glide follows the setting at once; off, nothing of it is installed.
    let glide: WheelGlide | null = null;
    const stopGlide = appearance.subscribe((a) => {
      if (a.wheelGlide && !glide) glide = new WheelGlide(t);
      else if (!a.wheelGlide && glide) {
        glide.destroy();
        glide = null;
      }
    });
    this.cleanup.push(stopGlide, () => {
      glide?.destroy();
      glide = null;
    });
    // The performance overlay, likewise: off, nothing of it runs. It keeps below the find bar while that shows.
    let hud: PerformanceHud | null = null;
    let findSize: ResizeObserver | null = null;
    const dropHud = () => {
      findSize?.disconnect();
      findSize = null;
      hud?.destroy();
      hud = null;
    };
    const stopHud = appearance.subscribe((a) => {
      if (a.performanceHUD && !hud) {
        const h = new PerformanceHud(host, { onSample: (fn) => (hasBridge() ? bridge().onPerformanceSample(fn) : () => {}) });
        hud = h;
        findSize = new ResizeObserver(([e]) => h.el.style.setProperty('--perf-top', `${e.borderBoxSize[0]?.blockSize ?? 0}px`));
        findSize.observe(this.find.el);
      } else if (!a.performanceHUD && hud) dropHud();
    });
    this.cleanup.push(stopHud, dropHud);

    const onResize = () => t.markResized();
    window.addEventListener('resize', onResize);
    const ro = new ResizeObserver(onResize);
    ro.observe(scroller);
    const idle = (d: IdleDeadline) => {
      t.premeasure(d);
      this.idle = requestIdleCallback(idle, { timeout: 1000 });
    };
    this.idle = requestIdleCallback(idle);
    // Hover effects only in the active window (E13).
    const focus = () => document.documentElement.classList.toggle('inactive', !document.hasFocus());
    focus();
    window.addEventListener('focus', focus);
    window.addEventListener('blur', focus);
    this.cleanup.push(() => {
      window.removeEventListener('resize', onResize);
      ro.disconnect();
      cancelIdleCallback(this.idle);
      window.removeEventListener('focus', focus);
      window.removeEventListener('blur', focus);
    });
  }

  /** The rows' source (find, jumps, older pages); null when no session is shown. */
  setSource(src: TranscriptSource | null, ref: SessionRef | null = null): void {
    if (src === this.source) return;
    this.find.close();
    closeImageViewer();
    this.rail.reset(ref);
    this.source = src;
    this.hasSource.value = !!src;
    this.find.source = src;
    this.transcript.pager = src;
    this.latest.hidden = true;
  }

  destroy(): void {
    this.rail.destroy();
    for (const f of this.cleanup) f();
  }
}
