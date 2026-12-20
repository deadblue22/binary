// Per-frame measurements of SPEC "Measurements": frame intervals, rows entering
// the view, and the overlap / blank / jump checks against the DOM as it is
// about to be painted (after this frame's layout, read with
// getBoundingClientRect on the rows in view only).

import { PAD } from "./transcript.js";

export function quantiles(xs) {
  if (!xs.length) return { p50: 0, p95: 0, p99: 0, max: 0 };
  const s = Float64Array.from(xs).sort();
  const q = (p) => s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))];
  const r = (x) => Math.round(x * 100) / 100;
  return { p50: r(q(0.5)), p95: r(q(0.95)), p99: r(q(0.99)), max: r(s[s.length - 1]) };
}

export class Checker {
  constructor(tr, scroller) {
    this.tr = tr;
    this.scroller = scroller;
    this.prevTop = null;
    this.prevRange = [0, -1];
    this.prevScroll = 0;
    this.vpTop = 0;
  }

  reset() {
    if (this.prevTop) this.prevTop.fill(NaN);
    this.prevRange = [0, -1];
  }

  // Evaluates the rows in view. Returns per-frame results; `jump` only if
  // `withJump` (the previous frame was checked too).
  run(withJump) {
    const tr = this.tr;
    if (!this.prevTop || this.prevTop.length !== tr.h.length) {
      this.prevTop = new Float64Array(tr.h.length).fill(NaN);
    }
    const vh = tr.vh;
    const vpTop = this.scroller.getBoundingClientRect().top;
    const [a, b] = tr.visibleRange();
    const scroll = this.scroller.scrollTop; // what is shown, not what the model asked for
    const out = { overlap: 0, blank: 0, jump: 0, overlapRows: 0, blankRows: 0 };
    const asked = scroll - this.prevScroll - tr.stats.shift; // offset change asked for, screen moves by -asked
    const moves = tr.expectedMoves;
    let topNext = NaN;
    const tops = this.tops || (this.tops = []);
    const hs = this.hs || (this.hs = []);
    tops.length = 0;
    hs.length = 0;
    // Rects of rows a..b+1 (b+1 gives row b its space).
    for (let i = a; i <= b + 1 && i < tr.hi; i++) {
      const el = tr.els[i];
      if (!el) {
        tops.push(NaN);
        hs.push(NaN);
        continue;
      }
      const r = el.getBoundingClientRect();
      tops.push(r.top - vpTop);
      hs.push(r.height);
    }
    for (let i = a; i <= b; i++) {
      const j = i - a;
      const slot = tr.fen.get(i);
      const gap = tr.gapAfter(i);
      const bookTop = tr.rowTop(i) - scroll;
      let top = tops[j];
      if (Number.isNaN(top)) {
        // Row in view without content.
        const vis = Math.min(vh, bookTop + slot - gap) - Math.max(0, bookTop);
        if (vis > 2) {
          out.blank = Math.max(out.blank, vis);
          out.blankRows++;
        }
        continue;
      }
      const h = hs[j];
      topNext = i + 1 < tr.hi ? tops[j + 1] : NaN;
      const space = Number.isNaN(topNext) ? bookTop + slot - top - gap : topNext - gap - top;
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
        const prev = this.prevTop[i];
        if (!Number.isNaN(prev) && i >= this.prevRange[0] && i <= this.prevRange[1]) {
          let expected = -asked;
          for (const m of moves) if (m.i < i) expected += m.d;
          const err = Math.abs(top - prev - expected);
          if (err > 2) out.jump = Math.max(out.jump, err);
        }
      }
    }
    // Area above the first row / below the last one that should hold content.
    for (let i = this.prevRange[0]; i <= this.prevRange[1]; i++) if (i >= 0 && i < this.prevTop.length) this.prevTop[i] = NaN;
    for (let i = a; i <= b; i++) this.prevTop[i] = tops[i - a];
    this.prevRange = [a, b];
    this.prevScroll = scroll;
    return out;
  }

  // Bookkeeping-only part, for when the DOM checks are off.
  advance() {
    this.prevScroll = this.scroller.scrollTop;
  }
}

export { PAD };
