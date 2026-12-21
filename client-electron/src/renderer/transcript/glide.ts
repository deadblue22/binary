// The mouse wheel glide (TranscriptScrollView in the Swift client; the
// Appearance setting `wheelGlide`): each notch of a plain mouse wheel moves
// the transcript 2.5 times Chromium's own step and gets there in 0.2 s,
// easing out; notches during a glide add to its target. Trackpads and other
// precise devices scroll as Chromium does.
//
// How it stays off the main thread: a notch scrolls the transcript to the
// glide's target at once, as a user scroll would (Transcript.wheelTo: the
// virtualizer mounts and measures the rows from where the view shows to
// where it goes, follows the end, anchors, asks for older pages), and the
// column is drawn back where it was with a transform that a Web Animation
// eases to none. Chromium runs that animation on the compositor, so a busy
// main thread (history arriving, a long Markdown render) does not stall it,
// and the scroll offset never moves under the virtualizer during a glide.
// Corrections the virtualizer makes meanwhile (heights measured, history
// arriving above, the end growing while it is followed) move the scroll
// offset and the drawn column together, so the glide carries on from where
// it shows.
//
// Telling a mouse wheel from a trackpad: the page never sees Chromium's
// `hasPreciseScrollingDeltas` (and Electron's `input-event` does not carry
// it either), but Chromium fills the legacy `wheelDeltaY` from it: a wheel
// reports whole notches (120 each: macOS's integer line delta, Windows'
// WHEEL_DELTA, X11 / Wayland buttons), a precise device 3 × its pixel delta.
// So a notch is a nonzero multiple of 120 (or a line or page `deltaMode`,
// which other engines use). The listener is not passive, so the first event
// of each wheel sequence waits for the main thread; Chromium dispatches the
// rest of a sequence whose first event was not cancelled without waiting
// (a trackpad gesture scrolls on the compositor as before), and keeps every
// event of a cancelled sequence cancelable (a burst of notches stays ours).
//
// Without the setting nothing here is installed: no listener, no layer.

import type { GlideLink, Transcript } from './transcript.ts';

/** Steps are this many times Chromium's (TranscriptScrollView.stepScale). */
export const STEP_SCALE = 2.5;
/** The glide's duration and curve (NSAnimationContext: 0.2 s, easeOut). */
export const GLIDE_MS = 200;
export const GLIDE_EASING = 'ease-out';
/** What Chromium's `wheelDeltaY` reports per notch of a wheel. */
const NOTCH = 120;
/** Chromium's line on macOS (kScrollbarPixelsPerCocoaTick), for a `deltaMode` in lines. */
const LINE_PX = 40;

/** The parts of a WheelEvent the decision reads. */
export interface WheelInput {
  deltaX: number;
  deltaY: number;
  deltaMode: number;
  wheelDeltaY?: number;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
}

/**
 * How far Chromium would scroll for this wheel event, in pixels (down
 * positive), when it comes from a plain mouse wheel; null for a precise
 * device (trackpad, Magic Mouse, high-resolution wheels), a sideways turn,
 * or a modified one (zoom, sideways with shift).
 */
export function wheelNotch(e: WheelInput, page: number): number | null {
  if (!e.deltaY || e.ctrlKey || e.metaKey || e.shiftKey) return null;
  if (e.deltaMode === 1) return e.deltaY * LINE_PX;
  if (e.deltaMode === 2) return e.deltaY * page;
  const w = e.wheelDeltaY ?? 0;
  if (!w || w % NOTCH !== 0) return null;
  return e.deltaY;
}

/** Whether an element between the target and the transcript scrolls vertically itself (a tool card's output box). */
function innerScroller(target: EventTarget | null, scroller: HTMLElement): boolean {
  for (let el = target instanceof Element ? target : null; el && el !== scroller; el = el.parentElement) {
    if (el.scrollHeight <= el.clientHeight + 1) continue;
    const oy = getComputedStyle(el).overflowY;
    if (oy === 'auto' || oy === 'scroll') return true;
  }
  return false;
}

/** The glide on one transcript; installed while the setting is on (pane.ts). */
export class WheelGlide implements GlideLink {
  private readonly t: Transcript;
  private anim: Animation | null = null;
  /** The offset the current animation started from. */
  private from = 0;

  constructor(t: Transcript) {
    this.t = t;
    t.scroller.addEventListener('wheel', this.onWheel, { passive: false });
    // The column keeps its own layer, so a glide's start and end repaint nothing.
    t.column.classList.add('glides');
  }

  destroy(): void {
    this.t.scroller.removeEventListener('wheel', this.onWheel);
    this.t.column.classList.remove('glides');
    this.drop();
  }

  offset(): number {
    const p = this.anim?.effect?.getComputedTiming().progress;
    return this.anim && p != null ? this.from * (1 - p) : 0;
  }

  drop(): number {
    const o = this.offset();
    if (this.anim) {
      this.anim.cancel();
      this.anim = null;
    }
    this.t.glideEnded();
    return o;
  }

  private readonly onWheel = (e: WheelEvent): void => {
    // The rest of a sequence Chromium scrolls itself (its first event was not ours).
    if (!e.cancelable) return;
    const t = this.t;
    const px = wheelNotch(e, t.vh);
    if (px === null || innerScroller(e.target, t.scroller)) return;
    e.preventDefault();
    const shown = t.top - this.offset();
    // From where the glide is heading.
    const to = Math.min(Math.max((this.anim ? t.top : shown) + px * STEP_SCALE, 0), t.maxTop());
    if (Math.abs(to - shown) < 0.5) return;
    const lag = t.wheelTo(to, shown);
    this.anim?.cancel();
    this.anim = null;
    if (Math.abs(lag) < 0.5) {
      t.glideEnded();
      return;
    }
    const a = t.column.animate([{ transform: `translateY(${lag}px)` }, { transform: 'none' }], { duration: GLIDE_MS, easing: GLIDE_EASING });
    // From this frame's time, as the compositor samples it: no frame held still at the start.
    a.startTime = document.timeline.currentTime;
    this.anim = a;
    this.from = lag;
    t.glideStarted(this, lag, px > 0 ? 1 : -1);
    a.onfinish = () => {
      if (this.anim !== a) return;
      this.anim = null;
      t.glideEnded();
    };
  };
}
