// Per-frame measurements of bench/SPEC.md (adapted from the prototype's
// metrics.js): overlap / blank / jump checks against the DOM as it is about
// to be painted, read with getBoundingClientRect on the rows in view only.
// Rows are tracked by identity, since prepending history renumbers them.

import type { Row, Transcript } from '../src/renderer/transcript/transcript.ts';

export function quantiles(xs: number[]): { p50: number; p95: number; p99: number; max: number } {
  if (!xs.length) return { p50: 0, p95: 0, p99: 0, max: 0 };
  const s = Float64Array.from(xs).sort();
  const q = (p: number) => s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))];
  const r = (x: number) => Math.round(x * 100) / 100;
  return { p50: r(q(0.5)), p95: r(q(0.95)), p99: r(q(0.99)), max: r(s[s.length - 1]) };
}

export interface CheckResult {
  overlap: number;
  blank: number;
  jump: number;
  overlapRows: number;
  blankRows: number;
}

export class Checker {
  private prevTop = new Map<Row, number>();
  private prevScroll = 0;
  private tops: number[] = [];
  private hs: number[] = [];

  private readonly tr: Transcript;
  private readonly scroller: HTMLElement;

  constructor(tr: Transcript, scroller: HTMLElement) {
    this.tr = tr;
    this.scroller = scroller;
  }

  reset(): void {
    this.prevTop.clear();
  }

  run(withJump: boolean): CheckResult {
    const tr = this.tr;
    const vh = tr.vh;
    const vpTop = this.scroller.getBoundingClientRect().top;
    const [a, b] = tr.visibleRange();
    const scroll = this.scroller.scrollTop;
    const out: CheckResult = { overlap: 0, blank: 0, jump: 0, overlapRows: 0, blankRows: 0 };
    const asked = scroll - this.prevScroll - tr.stats.shift;
    const moves = tr.expectedMoves;
    const tops = this.tops;
    const hs = this.hs;
    tops.length = 0;
    hs.length = 0;
    const lastIndex = tr.rows.length - (tr.tail ? 0 : 1);
    for (let i = a; i <= b + 1 && i <= lastIndex; i++) {
      const el = tr.row(i)?.el;
      if (!el) {
        tops.push(NaN);
        hs.push(NaN);
        continue;
      }
      const r = el.getBoundingClientRect();
      tops.push(r.top - vpTop);
      hs.push(r.height);
    }
    const next = new Map<Row, number>();
    for (let i = a; i <= b; i++) {
      const j = i - a;
      const row = tr.row(i)!;
      const slot = tr.slotOf(i);
      const gap = i < tr.rows.length ? tr.gapAfter(i) : 0;
      const bookTop = tr.rowTop(i) - scroll;
      const top = tops[j];
      if (Number.isNaN(top)) {
        const vis = Math.min(vh, bookTop + slot - gap) - Math.max(0, bookTop);
        if (vis > 2) {
          out.blank = Math.max(out.blank, vis);
          out.blankRows++;
        }
        continue;
      }
      const h = hs[j];
      const topNext = i + 1 <= lastIndex ? tops[j + 1] : NaN;
      const space = topNext === undefined || Number.isNaN(topNext) ? bookTop + slot - top - gap : topNext - gap - top;
      if (h > space + 0.5) {
        const y0 = top + space;
        const y1 = top + h;
        if (y1 > 0 && y0 < vh) {
          out.overlap = Math.max(out.overlap, h - space);
          out.overlapRows++;
        }
      } else if (space - h > 2) {
        const y0 = top + h;
        const y1 = top + space;
        if (y1 > 0 && y0 < vh) {
          out.blank = Math.max(out.blank, space - h);
          out.blankRows++;
        }
      }
      if (withJump) {
        const prev = this.prevTop.get(row);
        if (prev !== undefined) {
          let expected = -asked;
          for (const m of moves) if (m.i < i) expected += m.d;
          const err = Math.abs(top - prev - expected);
          if (err > 2) out.jump = Math.max(out.jump, err);
        }
      }
      next.set(row, top);
    }
    this.prevTop = next;
    this.prevScroll = scroll;
    return out;
  }

  /** Bookkeeping-only part, for when the DOM checks are off. */
  advance(): void {
    this.prevScroll = this.scroller.scrollTop;
  }
}
