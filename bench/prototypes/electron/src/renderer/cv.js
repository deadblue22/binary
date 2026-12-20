// Alternative renderer, kept for comparison only (--renderer cv): every loaded
// row exists as DOM in normal flow with `content-visibility: auto` and an
// estimated `contain-intrinsic-size`; Chromium skips layout and paint of rows
// off screen and its native scroll anchoring keeps the view in place when
// rows are prepended or estimates are replaced. Supports the scroll, wait and
// history parts of the scenarios with the checks off; it does not implement
// toggle, stream, resize or the per-frame checks.

import { Transcript } from "./transcript.js";
import { KIND } from "../shared/prep.js";

export class CvTranscript extends Transcript {
  constructor(scroller, opts) {
    super(scroller, opts);
    this.column.classList.add("cv");
    this.scroller.classList.add("cv");
  }

  insert(from, to, meta, packed, offsets) {
    const buf = new Uint8Array(packed);
    for (let i = from; i < to; i++) {
      const m = meta[i - from];
      this.meta[i] = m;
      this.kind[i] = m.k;
      this.h[i] = m.est;
      this.bodyBuf[i] = buf;
      this.bodyStart[i] = offsets[i - from];
      this.bodyEnd[i] = offsets[i - from + 1];
    }
    const empty = this.hi === this.lo;
    const oldLo = this.lo;
    this.lo = from;
    if (empty) this.hi = to;
    const frag = document.createDocumentFragment();
    for (let i = from; i < to; i++) {
      const el = this.build(i);
      el._i = i;
      el.style.containIntrinsicSize = `auto ${this.h[i]}px`;
      el.style.marginTop = i === from ? "0px" : this.gapAfter(i - 1) + "px";
      this.els[i] = el;
      frag.appendChild(el);
    }
    if (!empty) this.els[oldLo].style.marginTop = this.gapAfter(to - 1) + "px";
    this.column.insertBefore(frag, this.column.firstChild);
    this.measured[this.N - 1] = 1;
  }

  maxTop() {
    return Math.max(0, this.scroller.scrollHeight - this.scroller.clientHeight);
  }

  frame(desired) {
    const st = this.stats;
    const t0 = performance.now();
    st.mounted = 0;
    st.measured = 0;
    st.shift = 0;
    if (this.written >= 0) {
      // Chromium's scroll anchoring moved the offset since our last write.
      const shift = this.scroller.scrollTop - this.written;
      if (shift && desired != null) {
        st.shift = shift;
        this.onShift?.(shift);
        desired += shift;
      }
    }
    let top = this.follow ? this.maxTop() : desired ?? this.scroller.scrollTop;
    top = Math.min(Math.max(0, top), this.maxTop());
    if (top !== this.written) this.scroller.scrollTop = top;
    this.written = this.scroller.scrollTop;
    this.top = this.written;
    st.ms = performance.now() - t0;
    return st;
  }

  visibleRange() {
    return [0, -1];
  }

  premeasure() {
    return 0;
  }
}

export const isCvSupported = (step) => ["wait", "scroll", "toBottom"].includes(step.op);
export { KIND };
