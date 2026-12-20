// Virtualized transcript. Only rows near the viewport exist as DOM; every row
// has a slot (its height plus the gap below it) kept in a Fenwick tree indexed
// by fixture position, so prepending history fills in slots above and never
// re-indexes. A slot holds an estimate until the row is laid out, then the
// measured height (cached until the column width changes).
//
// All DOM work happens once per frame in `frame()`: writes (mount, toggle,
// stream), one batched read of the heights that need measuring, a scroll
// correction that keeps the anchor row (the row at the top of the view) where
// it was, then the writes of positions and scrollTop. There is no
// ResizeObserver feedback loop; rows are measured in the overscan before they
// are shown, so a row's height does not change on screen unless the user asked
// for it (toggle, stream).

import { Fenwick } from "./fenwick.js";
import { KIND, L } from "../shared/prep.js";
import { StreamingMarkdown } from "./stream.js";

export const PAD = 16; // above the first and below the last row
const decoder = new TextDecoder();

const TOOL_ICON = { Bash: "term", Read: "doc", Edit: "pen", Write: "pen", Grep: "find", Agent: "agent", WebFetch: "web" };
const isLineKind = (k) => k !== KIND.user && k !== KIND.assistant;

export class Transcript {
  constructor(scroller, opts = {}) {
    this.scroller = scroller;
    this.column = scroller.querySelector(".column");
    this.opts = { overscan: 1.0, keep: 2.0, premeasureRange: 30000, ...opts };
    this.vh = scroller.clientHeight;
    this.colWidth = this.column.clientWidth;
    this.top = 0; // the scroll offset of the model
    this.written = -1; // last scrollTop written to the DOM
    this.follow = true; // pinned to the end
    this.pool = [];
    this.stats = { mounted: 0, measured: 0, shift: 0, ms: 0 };
    this.expectedMoves = []; // user-requested size changes in the last frame: {i, d}
    this.onShift = null; // driver hook: content above the view grew by d
    this.clickHook = null;
    this.toggled = [];
    this.column.addEventListener("click", (e) => this.onClick(e));
  }

  init(count) {
    const cap = count + 1; // + the streaming row
    this.N = count;
    this.lo = count; // loaded rows are [lo, hi)
    this.hi = count;
    this.fen = new Fenwick(cap);
    this.h = new Float64Array(cap);
    this.kind = new Uint8Array(cap);
    this.measured = new Uint8Array(cap);
    this.expanded = new Uint8Array(cap);
    this.meta = new Array(cap);
    this.bodyBuf = new Array(cap);
    this.bodyStart = new Uint32Array(cap);
    this.bodyEnd = new Uint32Array(cap);
    this.els = new Array(cap).fill(null);
    this.mounted = new Set();
    this.dirty = new Set();
    this.stream = null;
    this.streamEl = null;
    this.streamPending = "";
    this.idleHeights = new Map();
  }

  get loadedCount() {
    return this.hi - this.lo;
  }

  isLine(i) {
    const k = this.kind[i];
    return (k === KIND.tool || k === KIND.thinking) && !this.expanded[i];
  }

  gapAfter(i) {
    if (i + 1 >= this.hi) return 0;
    // Tight below a collapsed tool/thinking line when the next row is one too,
    // opened or not: opening a row does not move its own header.
    const k = this.kind[i + 1];
    return this.isLine(i) && (k === KIND.tool || k === KIND.thinking) ? L.gapTight : L.gap;
  }

  updateSlot(i) {
    if (i < this.lo || i >= this.hi) return 0;
    return this.fen.set(i, this.h[i] + this.gapAfter(i));
  }

  rowTop(i) {
    return PAD + this.fen.prefix(i);
  }

  contentHeight() {
    return PAD + this.fen.total() + PAD;
  }

  maxTop() {
    return Math.max(0, this.contentHeight() - this.vh);
  }

  rowAt(y) {
    const i = this.fen.find(Math.max(0, y - PAD));
    return Math.min(Math.max(i, this.lo), this.hi - 1);
  }

  // Rows [from, to) arrive: the first batch, or a page above the loaded rows.
  insert(from, to, meta, packed, offsets) {
    const buf = new Uint8Array(packed);
    const empty = this.hi === this.lo;
    const before = this.fen.total();
    for (let i = from; i < to; i++) {
      const m = meta[i - from];
      this.meta[i] = m;
      this.kind[i] = m.k;
      this.h[i] = m.est;
      this.measured[i] = isLineKind(m.k) ? 1 : 0; // collapsed lines have a fixed CSS height
      this.bodyBuf[i] = buf;
      this.bodyStart[i] = offsets[i - from];
      this.bodyEnd[i] = offsets[i - from + 1];
    }
    if (empty) {
      this.lo = from;
      this.hi = to;
    } else {
      if (to !== this.lo) throw new Error("rows must be prepended contiguously");
      this.lo = from;
    }
    for (let i = from; i < to; i++) this.updateSlot(i);
    const added = this.fen.total() - before;
    if (!empty && added) {
      // Everything loaded so far moved down by `added`; so does the view.
      this.top += added;
      this.insertShift = (this.insertShift || 0) + added;
      this.onShift?.(added);
    }
  }

  body(i) {
    return decoder.decode(this.bodyBuf[i].subarray(this.bodyStart[i], this.bodyEnd[i]));
  }

  // ---- row DOM ---------------------------------------------------------

  lineEl() {
    const el = this.pool.pop();
    if (el) return el;
    const row = document.createElement("div");
    const hdr = document.createElement("div");
    hdr.className = "hdr";
    hdr.dataset.t = "1";
    hdr.innerHTML = '<span class="ic"></span><span class="nm"></span><span class="sm"></span><span class="st"></span>';
    row.appendChild(hdr);
    return row;
  }

  build(i) {
    if (i === this.N) return this.streamEl;
    const m = this.meta[i];
    const k = this.kind[i];
    let el;
    if (k === KIND.tool || k === KIND.thinking) {
      el = this.lineEl();
      const [ic, nm, sm, st] = el.firstChild.children;
      if (k === KIND.tool) {
        el.className = "row tool";
        ic.className = "ic ic-" + (TOOL_ICON[m.name] ?? (m.name.startsWith("mcp__") ? "mcp" : "tool"));
        nm.textContent = m.name.startsWith("mcp__") ? m.name.slice(5).replace("__", " · ") : m.name;
        sm.textContent = m.line;
        st.className = "st " + (m.status === 0 ? "ok" : m.status === 1 ? "err" : "run");
        st.textContent = m.status === 0 ? "✓" : m.status === 1 ? "✕" : "…";
      } else {
        el.className = "row thinking";
        ic.className = "ic ic-think";
        nm.textContent = "Thinking";
        sm.textContent = m.line;
        st.className = "st";
        st.textContent = "";
      }
      if (this.expanded[i]) this.openCard(i, el);
    } else if (k === KIND.assistant) {
      el = document.createElement("div");
      el.className = "row md";
      el.innerHTML = this.body(i);
    } else if (k === KIND.user) {
      el = document.createElement("div");
      el.className = "row user";
      const b = document.createElement("div");
      b.className = "bubble";
      b.innerHTML = this.body(i);
      el.appendChild(b);
    } else {
      el = document.createElement("div");
      el.className = "row line " + (k === KIND.result ? "result" : "system");
      el.textContent = m.line;
    }
    return el;
  }

  openCard(i, el) {
    el.classList.add("open");
    if (el.childNodes.length > 1) return;
    const card = document.createElement("div");
    card.className = "card";
    const body = this.body(i);
    if (this.kind[i] === KIND.tool) {
      const cut = body.indexOf("\u0000");
      card.innerHTML =
        '<div class="label">Input</div><pre class="box">' + body.slice(0, cut) + "</pre>" +
        '<div class="label">Result</div><pre class="box">' + body.slice(cut + 1) + "</pre>";
    } else {
      card.innerHTML = '<div class="think-text">' + body + "</div>";
    }
    el.appendChild(card);
  }

  closeCard(el) {
    el.classList.remove("open");
    while (el.childNodes.length > 1) el.lastChild.remove();
  }

  mount(i) {
    const el = this.build(i);
    el._i = i;
    el._y = NaN;
    this.els[i] = el;
    this.mounted.add(i);
    this.column.appendChild(el);
    this.stats.mounted++;
    return el;
  }

  unmount(i) {
    const el = this.els[i];
    this.els[i] = null;
    this.mounted.delete(i);
    el.remove();
    const k = this.kind[i];
    if ((k === KIND.tool || k === KIND.thinking) && !this.expanded[i] && this.pool.length < 300) this.pool.push(el);
  }

  // ---- input ------------------------------------------------------------

  onClick(e) {
    const hdr = e.target.closest("[data-t]");
    if (!hdr) return;
    const i = hdr.parentElement._i;
    if (i == null) return;
    // A click that ends a text selection is not a toggle.
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && hdr.parentElement.contains(sel.anchorNode)) return;
    this.toggle(i);
    this.clickHook?.(i, e);
  }

  toggle(i) {
    this.expanded[i] ^= 1;
    this.dirty.add(i);
    this.toggled.push(i);
  }

  // ---- streaming row ----------------------------------------------------

  startStream() {
    if (this.stream) return;
    const i = this.N;
    this.streamEl = document.createElement("div");
    this.streamEl.className = "row md streaming";
    this.stream = new StreamingMarkdown(this.streamEl);
    this.kind[i] = KIND.assistant;
    this.meta[i] = { k: KIND.assistant, est: 0 };
    this.h[i] = 0;
    this.measured[i] = 0;
    this.hi = i + 1;
    this.updateSlot(i - 1);
    this.updateSlot(i);
  }

  appendStream(text) {
    this.streamPending += text;
    this.dirty.add(this.N);
  }

  // ---- per-frame update --------------------------------------------------

  // `desired`: the scroll offset the driver asks for this frame, or null to
  // keep the position (or follow the end, or take a user scroll).
  frame(desired) {
    const st = this.stats;
    const t0 = performance.now();
    st.mounted = 0;
    st.measured = 0;
    st.shift = this.insertShift || 0;
    this.insertShift = 0;
    this.expectedMoves.length = 0;

    if (this.resized) this.applyResize();

    let top = desired ?? this.top;
    if (desired == null && this.written >= 0) {
      // A scroll that did not come from us (wheel, scroll bar).
      const actual = this.scroller.scrollTop;
      if (Math.abs(actual - this.written) > 0.5) {
        top = actual + st.shift;
        this.follow = actual >= this.maxTopWritten - 1;
      }
    }
    if (this.follow) top = this.maxTop();
    top = Math.min(Math.max(0, top), this.maxTop());

    // Anchor: the row at the top of the view. Rows above a toggled row stay put.
    let anchor = this.rowAt(top);
    for (const i of this.toggled) if (i - 1 < anchor) anchor = Math.max(this.lo, i - 1);
    const anchorOff = this.rowTop(anchor) - top;
    const top0 = top;

    // Heights measured off-screen while idle: applied here, above the anchor
    // the view moves with them (below the code that keeps the anchor in place).
    if (this.idleHeights.size) {
      for (const [i, hNew] of this.idleHeights) {
        if (this.measured[i] || this.els[i]) continue;
        this.h[i] = hNew;
        this.measured[i] = 1;
        this.updateSlot(i);
      }
      this.idleHeights.clear();
      if (!this.follow) top = this.rowTop(anchor) - anchorOff;
    }

    // Requested DOM changes.
    const changed = [];
    for (const i of this.dirty) {
      if (i === this.N) {
        if (!this.els[i]) this.mount(i);
        this.stream.append(this.streamPending);
        this.streamPending = "";
        this.stream.flush();
      } else if (this.els[i]) {
        if (this.expanded[i]) this.openCard(i, this.els[i]);
        else this.closeCard(this.els[i]);
      }
      this.measured[i] = 0;
      changed.push(i);
    }
    this.dirty.clear();

    // Mount, measure and correct until the visible range plus overscan is laid out.
    for (let pass = 0; pass < 8; pass++) {
      const over = this.vh * this.opts.overscan;
      const first = this.rowAt(top - over);
      const last = this.rowAt(top + this.vh + over);
      const toMeasure = [];
      for (let i = first; i <= last; i++) {
        if (!this.els[i]) this.mount(i);
        if (!this.measured[i]) toMeasure.push(i);
      }
      if (pass === 0) for (const i of changed) if (this.els[i] && !this.measured[i] && (i < first || i > last)) toMeasure.push(i);
      if (!toMeasure.length) break;
      for (const i of toMeasure) {
        // One layout for the batch. `fault` (self-test of the checks only) breaks it on purpose.
        const hNew = this.opts.fault === "measure" ? this.h[i] : this.els[i].getBoundingClientRect().height;
        this.measured[i] = 1;
        st.measured++;
        const wasChanged = changed.includes(i);
        if (hNew === this.h[i] && !wasChanged) continue;
        this.h[i] = hNew;
        const d = this.updateSlot(i);
        const dg = wasChanged ? this.updateSlot(i - 1) : 0; // the gap above a toggled row
        if (wasChanged) {
          if (dg) this.expectedMoves.push({ i: i - 1, d: dg });
          if (d) this.expectedMoves.push({ i, d });
        }
      }
      if (this.opts.fault !== "anchor") top = this.follow ? this.maxTop() : this.rowTop(anchor) - anchorOff;
    }
    if (!this.follow && top !== top0) {
      // Content above the anchor changed size: the view moved with it.
      st.shift += top - top0;
      this.onShift?.(top - top0);
    }
    top = Math.min(Math.max(0, this.follow ? this.maxTop() : top), this.maxTop());

    // Unmount rows far away (keeping the streaming row and a row holding the selection).
    const keep = this.vh * this.opts.keep;
    const kFirst = this.rowAt(top - keep);
    const kLast = this.rowAt(top + this.vh + keep);
    for (const i of this.mounted) {
      if ((i < kFirst || i > kLast) && i !== this.N && !this.holdsSelection(i)) this.unmount(i);
    }

    // Writes: content height, row positions, scroll offset.
    const ch = this.contentHeight();
    if (ch !== this.lastCh) {
      this.column.style.height = ch + "px";
      this.lastCh = ch;
    }
    for (const i of this.mounted) {
      const el = this.els[i];
      const y = this.rowTop(i);
      if (y !== el._y) {
        el._y = y;
        el.style.transform = `translateY(${y}px)`;
      }
    }
    if (top !== this.written) {
      this.scroller.scrollTop = top;
      this.written = top;
    }
    this.maxTopWritten = this.maxTop();
    this.top = top;
    this.toggled.length = 0;
    st.ms = performance.now() - t0;
    return st;
  }

  holdsSelection(i) {
    const sel = document.getSelection();
    if (!sel || sel.isCollapsed || !sel.anchorNode) return false;
    return this.els[i].contains(sel.anchorNode) || this.els[i].contains(sel.focusNode);
  }

  // Measures rows that have only an estimate, nearest to the view first, in
  // an invisible container, while the main thread is idle. The heights are
  // applied by the next frame().
  premeasure(deadline) {
    if (this.hi <= this.lo) return 0;
    if (!this.measurer) {
      this.measurer = document.createElement("div");
      this.measurer.className = "measurer";
      this.column.appendChild(this.measurer);
    }
    const center = this.rowAt(this.top);
    const picks = [];
    let up = center;
    let down = center + 1;
    // Only within `premeasureRange` px of the view: far rows are measured when
    // they come near, which bounds the work and the garbage it leaves.
    const yMin = this.top - this.opts.premeasureRange;
    const yMax = this.top + this.vh + this.opts.premeasureRange;
    const upEnd = this.rowAt(yMin);
    const downEnd = this.rowAt(yMax);
    while ((up >= upEnd || down <= downEnd) && picks.length < 64) {
      for (const i of [up--, down++]) {
        if (i < upEnd || i > downEnd || i === this.N) continue;
        if (!this.measured[i] && !this.els[i] && !this.idleHeights.has(i)) picks.push(i);
      }
    }
    if (!picks.length) return 0;
    // One row per layout, so an idle period is not overrun by a big batch.
    let done = 0;
    for (const i of picks) {
      if (deadline.timeRemaining() < 4) break;
      const el = this.build(i);
      this.measurer.appendChild(el);
      this.idleHeights.set(i, el.getBoundingClientRect().height);
      el.remove();
      done++;
    }
    return done;
  }

  markResized() {
    this.resized = true;
  }

  applyResize() {
    this.resized = false;
    this.vh = this.scroller.clientHeight;
    const cw = this.column.clientWidth;
    if (cw !== this.colWidth) {
      this.colWidth = cw;
      // Width-dependent rows keep their old height as the estimate and are
      // measured again when they come near the view.
      for (let i = this.lo; i < this.hi; i++) if (!isLineKind(this.kind[i]) || this.expanded[i]) this.measured[i] = 0;
    }
  }

  // The rows in the viewport by bookkeeping, as [first, last].
  visibleRange() {
    if (this.hi <= this.lo) return [0, -1];
    return [this.rowAt(this.top), this.rowAt(this.top + this.vh - 0.01)];
  }
}
