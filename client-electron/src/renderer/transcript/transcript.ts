// The virtualized transcript (after bench/prototypes/electron). Only rows
// near the viewport exist as DOM; every row has a slot (its height plus the
// gap below it) in a Fenwick tree, so offsets and "row at offset" are
// O(log n). A slot holds an estimate until the row is laid out, then the
// measured height (kept until the column width changes).
//
// All DOM work happens once per frame in `frame()`: structural changes from
// the worker (reset, append, prepend, update, remove), requested changes
// (toggle, stream), one batched read of the heights that need measuring, a
// correction that keeps the anchor row (the row at the top of the view)
// where it was, then the writes of positions and scrollTop. Idle time
// measures rows ahead of the view in an invisible container, so scrolling
// rarely measures anything. There is no ResizeObserver feedback loop.
//
// A streaming block (text, thinking or a tool call being written) is a tail
// row after the loaded rows; it is outside the Fenwick tree so appending
// rows before it stays O(log n).

import { Fenwick } from './fenwick.ts';
import { esc, KIND, L, ST, type RowMeta } from './prep.ts';
import { StreamingMarkdown } from './stream.ts';
import type { PackedOp, PackedRows } from './worker-protocol.ts';
import { tr } from '../../shared/i18n.ts';

export const PAD = 16; // above the first and below the last row
const decoder = new TextDecoder();

export interface Row {
  meta: RowMeta;
  buf: Uint8Array;
  start: number;
  end: number;
  h: number;
  measured: boolean;
  expanded: boolean;
  el: (HTMLElement & { _row?: Row }) | null;
  /** Position written to the element (translateY). */
  y: number;
  /** Index in `rows` (the tail row: rows.length). */
  i: number;
  /** Streaming tail only. */
  stream?: StreamingMarkdown;
  streamKind?: 'text' | 'thinking' | 'tool_use';
}

export interface TranscriptOptions {
  overscan?: number;
  keep?: number;
  premeasureRange?: number;
  /** Self-test of the benchmark's checks only: break the renderer on purpose. */
  fault?: 'measure' | 'anchor' | null;
}

export interface FrameStats {
  mounted: number;
  measured: number;
  /** Content above the view changed size by this much this frame (the view moved with it). */
  shift: number;
  ms: number;
}

const isLineKind = (k: number) => k !== KIND.user && k !== KIND.assistant;

/** Opens with a stream: the kinds a partial block can be. */
export type StreamKind = 'text' | 'thinking' | 'tool_use';

export class Transcript {
  readonly scroller: HTMLElement;
  readonly column: HTMLElement;
  readonly opts: Required<Omit<TranscriptOptions, 'fault'>> & { fault: TranscriptOptions['fault'] };
  vh: number;
  colWidth: number;
  /** The scroll offset of the model. */
  top = 0;
  /** Pinned to the end. */
  follow = true;
  hasMore = false;
  rows: Row[] = [];
  tail: Row | null = null;
  fen = new Fenwick(256);
  stats: FrameStats = { mounted: 0, measured: 0, shift: 0, ms: 0 };
  /** User-requested size changes in the last frame: rows below `i` moved by `d`. */
  expectedMoves: { i: number; d: number }[] = [];
  /** Content above the view grew by d (scroll drivers move their start with it). */
  onShift: ((d: number) => void) | null = null;
  /** The view came within a viewport of the top of the loaded rows and more exist. */
  onNearTop: (() => void) | null = null;
  clickHook: ((row: Row, e: MouseEvent) => void) | null = null;
  /** The URL of a user message's image by its server key (state/session.ts sets it per session; see shared/protocol.ts imageUrl). */
  imageUrl: ((key: string) => string) | null = null;

  private written = -1;
  private maxTopWritten = 0;
  private lastCh = -1;
  private pool: HTMLElement[] = [];
  private mounted = new Set<Row>();
  private dirty = new Set<Row>();
  private toggled: Row[] = [];
  private queued: { ops: PackedOp[]; buf: Uint8Array }[] = [];
  private idleHeights = new Map<Row, number>();
  private measurer: HTMLElement | null = null;
  private resized = false;
  private streamTarget: { kind: StreamKind; text: string; name?: string; msg?: string } | null = null;
  private streamEnd = false;
  private frameRequested = false;
  private raf: (() => void) | null = null;
  /** Messages sent from here that the rows do not show yet: drawn after the rows, before the streaming tail. */
  private outgoing: { id: string; text: string; sent: boolean }[] = [];
  private outEl: HTMLElement | null = null;
  private outH = 0;
  private outDirty = false;

  constructor(scroller: HTMLElement, opts: TranscriptOptions = {}) {
    this.scroller = scroller;
    this.column = scroller.querySelector('.column') as HTMLElement;
    this.opts = { overscan: 1.0, keep: 2.0, premeasureRange: 30000, fault: null, ...opts };
    this.vh = scroller.clientHeight;
    this.colWidth = this.column.clientWidth;
    this.column.addEventListener('click', (e) => this.onClick(e));
    // An image the server no longer has: the strip keeps its height, so the row does not move.
    this.column.addEventListener('error', (e) => {
      const img = e.target;
      if (img instanceof HTMLImageElement && img.parentElement?.classList.contains('images')) img.replaceWith(missingImage());
    }, true);
  }

  /** Drives frames itself (the app); the benchmark calls frame() from its own loop instead. */
  autoFrames(): void {
    this.raf = () => {
      if (this.frameRequested) return;
      this.frameRequested = true;
      requestAnimationFrame(() => {
        this.frameRequested = false;
        this.frame(null);
      });
    };
    this.scroller.addEventListener('scroll', () => this.raf?.(), { passive: true });
    this.raf();
  }

  private request(): void {
    this.raf?.();
  }

  get count(): number {
    return this.rows.length;
  }

  // ---- input from the worker / session --------------------------------------

  /** Rows from the worker; applied at the next frame. */
  apply(ops: PackedOp[], buf: ArrayBuffer): void {
    this.queued.push({ ops, buf: new Uint8Array(buf) });
    this.request();
  }

  /** Shows a streaming block; `text` is the whole block so far. */
  stream(kind: StreamKind, text: string, name?: string, msg?: string): void {
    this.streamTarget = { kind, text, name, msg };
    this.streamEnd = false;
    this.request();
  }

  /** The streaming block is gone (finished, or replaced by its final row). */
  endStream(): void {
    this.streamTarget = null;
    this.streamEnd = true;
    this.request();
  }

  /** The outgoing messages to show (in order), applied at the next frame. */
  setOutgoing(list: { id: string; text: string; sent: boolean }[]): void {
    this.outgoing = list;
    this.outDirty = true;
    this.request();
  }

  setBusy(busy: boolean): void {
    this.column.classList.toggle('busy', busy);
  }

  markResized(): void {
    this.resized = true;
    this.request();
  }

  toBottom(): void {
    this.follow = true;
    this.request();
  }

  // ---- geometry ---------------------------------------------------------------

  private isLine(r: Row): boolean {
    const k = r.meta.k;
    return (k === KIND.tool || k === KIND.thinking) && !r.expanded;
  }

  gapAfter(i: number): number {
    const n = this.rows.length;
    if (i + 1 > n) return 0;
    if (i + 1 === n) return this.tail || this.outH ? L.gap : 0;
    // Tight below a collapsed tool/thinking line when the next row is one too,
    // opened or not: opening a row does not move its own header.
    const k = this.rows[i + 1].meta.k;
    return this.isLine(this.rows[i]) && (k === KIND.tool || k === KIND.thinking) ? L.gapTight : L.gap;
  }

  private slot(i: number): number {
    return this.rows[i].h + this.gapAfter(i);
  }

  /** The space row i takes: its slot in the tree, or the tail's height. */
  slotOf(i: number): number {
    return i < this.rows.length ? this.fen.get(i) : this.tail ? this.tail.h : 0;
  }

  private updateSlot(i: number): number {
    if (i < 0 || i >= this.rows.length) return 0;
    return this.fen.set(i, this.slot(i));
  }

  private rebuildSlots(): void {
    const n = this.rows.length;
    const v = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      this.rows[i].i = i;
      v[i] = this.slot(i);
    }
    this.fen.build(v);
    if (this.tail) this.tail.i = n;
  }

  rowTop(i: number): number {
    return PAD + this.fen.prefix(Math.min(i, this.rows.length));
  }

  contentHeight(): number {
    return PAD + this.fen.total() + this.outSlot() + (this.tail ? this.tail.h : 0) + PAD;
  }

  maxTop(): number {
    return Math.max(0, this.contentHeight() - this.vh);
  }

  /** Row index at offset y (the tail's index when past the loaded rows and a tail exists). */
  rowAt(y: number): number {
    const n = this.rows.length;
    if (!n) return this.tail ? 0 : -1;
    if (this.tail && y >= PAD + this.fen.total() + this.outSlot()) return n;
    return this.fen.find(Math.max(0, y - PAD));
  }

  row(i: number): Row | null {
    return i < this.rows.length ? this.rows[i] ?? null : i === this.rows.length ? this.tail : null;
  }

  private get last(): number {
    return this.rows.length - (this.tail ? 0 : 1);
  }

  body(r: Row): string {
    return decoder.decode(r.buf.subarray(r.start, r.end));
  }

  // ---- row DOM --------------------------------------------------------------------

  private lineEl(): HTMLElement {
    const el = this.pool.pop();
    if (el) return el;
    const row = document.createElement('div');
    const hdr = document.createElement('div');
    hdr.className = 'hdr';
    hdr.dataset.t = '1';
    hdr.innerHTML = '<span class="ic"></span><span class="nm"></span><span class="sm"></span><span class="st"></span>';
    row.appendChild(hdr);
    return row;
  }

  private build(r: Row): HTMLElement & { _row?: Row } {
    const m = r.meta;
    const k = m.k;
    let el: HTMLElement;
    if (r.stream) return r.el!;
    if (r.streamKind) {
      el = this.lineEl();
      this.fillLine(el, m, true);
      return el;
    }
    if (k === KIND.tool || k === KIND.thinking || k === KIND.system || k === KIND.result) {
      el = this.lineEl();
      this.fillLine(el, m, false);
      if (r.expanded) this.openCard(r, el);
    } else if (k === KIND.assistant) {
      el = document.createElement('div');
      el.className = 'row md';
      el.innerHTML = this.body(r);
    } else {
      el = document.createElement('div');
      el.className = 'row user';
      let html = '';
      if (m.images) html += this.imagesHtml(m);
      const text = this.body(r);
      if (text) html += `<div class="bubble">${text}</div>`;
      if (m.time) html += `<div class="time">${m.time}</div>`;
      el.innerHTML = html;
    }
    return el;
  }

  private imagesHtml(m: RowMeta): string {
    const n = Math.min(m.images ?? 0, 20);
    const keys = m.imageKeys;
    let inner = '';
    for (let j = 0; j < n; j++) {
      const key = keys?.[j];
      if (!keys) inner += '<span class="img-ph"></span>';
      else if (key && this.imageUrl) inner += `<img src="${esc(this.imageUrl(key))}" alt="" draggable="false" title="${esc(tr('Click to enlarge'))}">`;
      else inner += missingImage().outerHTML;
    }
    return `<div class="images${n === 1 ? ' one' : ''}">${inner}</div>`;
  }

  /** The outgoing block's space: its height, and the gap to a streaming tail below it. */
  private outSlot(): number {
    return this.outH ? this.outH + (this.tail ? L.gap : 0) : 0;
  }

  /** Rebuilds and measures the outgoing block (on send and settle, not per frame). */
  private applyOutgoing(): void {
    this.outDirty = false;
    const n = this.rows.length;
    if (!this.outgoing.length) {
      this.outEl?.remove();
      this.outEl = null;
      if (this.outH) {
        this.outH = 0;
        this.updateSlot(n - 1);
      }
      return;
    }
    if (!this.outEl) {
      this.outEl = document.createElement('div');
      this.outEl.className = 'outgoing';
      this.column.appendChild(this.outEl);
    }
    this.outEl.innerHTML = this.outgoing
      .map((o) => `<div class="row user out" data-out="${esc(o.id)}"><div class="bubble">${esc(o.text)}</div><div class="time">${esc(o.sent ? tr('Sent') : tr('Sending…'))}</div></div>`)
      .join('');
    const h = this.outEl.getBoundingClientRect().height;
    if (h !== this.outH) {
      const had = !!this.outH;
      this.outH = h;
      if (had !== !!h) this.updateSlot(n - 1);
    }
  }

  private fillLine(el: HTMLElement, m: RowMeta, streaming: boolean): void {
    const [ic, nm, sm, st] = Array.from(el.firstChild!.childNodes) as HTMLElement[];
    const k = m.k;
    nm.textContent = '';
    st.className = 'st';
    st.textContent = '';
    sm.className = 'sm';
    if (k === KIND.tool) {
      el.className = 'row tool';
      ic.className = `ic ic-${m.icon} t-${m.tint}`;
      nm.textContent = m.name ?? '';
      sm.textContent = m.line ?? '';
      if (m.mono) sm.className = 'sm mono';
      const status = streaming ? ST.pending : m.status;
      st.className = 'st ' + (status === ST.ok ? 'ok' : status === ST.err ? 'err' : 'run');
    } else if (k === KIND.thinking) {
      el.className = 'row thinking';
      ic.className = 'ic ic-think';
      nm.textContent = tr('Thinking');
      sm.textContent = m.line ?? '';
      if (streaming) st.className = 'st run';
    } else {
      el.className = `row line ${k === KIND.result ? 'result' : 'system'}${m.cls ? ' ' + m.cls : ''}${m.open ? ' openable' : ''}`;
      ic.className = k === KIND.result ? 'ic' : `ic ic-${m.icon}`;
      sm.textContent = m.line ?? '';
    }
  }

  private openCard(r: Row, el: HTMLElement): void {
    el.classList.add('open');
    if (el.childNodes.length > 1) return;
    const card = document.createElement('div');
    card.className = 'card';
    const body = this.body(r);
    if (r.meta.k === KIND.tool) {
      const cut = body.indexOf('\u0000');
      card.innerHTML = body.slice(0, cut) + body.slice(cut + 1);
    } else if (r.meta.k === KIND.thinking) {
      card.innerHTML = '<div class="think-text">' + body + '</div>';
    } else {
      card.innerHTML = '<div class="md">' + body + '</div>';
    }
    el.appendChild(card);
  }

  private closeCard(el: HTMLElement): void {
    el.classList.remove('open');
    while (el.childNodes.length > 1) el.lastChild!.remove();
  }

  private mount(r: Row): void {
    const el = this.build(r);
    el._row = r;
    r.el = el;
    r.y = NaN;
    this.mounted.add(r);
    if (el.parentNode !== this.column) this.column.appendChild(el);
    this.stats.mounted++;
  }

  private unmount(r: Row): void {
    const el = r.el;
    if (!el) return;
    r.el = null;
    this.mounted.delete(r);
    el.remove();
    el._row = undefined;
    if (!r.stream && el.firstChild && (el.firstChild as HTMLElement).dataset?.t && el.childNodes.length === 1 && this.pool.length < 300) this.pool.push(el);
  }

  // ---- input ------------------------------------------------------------------------

  private onClick(e: MouseEvent): void {
    const hdr = (e.target as HTMLElement).closest('[data-t]');
    if (!hdr) return;
    const r = (hdr.parentElement as HTMLElement & { _row?: Row })._row;
    if (!r || r.streamKind || !r.meta.open) return;
    // A click that ends a text selection is not a toggle.
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && hdr.parentElement!.contains(sel.anchorNode)) return;
    this.toggle(r);
    this.clickHook?.(r, e);
  }

  toggle(r: Row): void {
    r.expanded = !r.expanded;
    this.dirty.add(r);
    this.toggled.push(r);
    this.request();
  }

  // ---- structural changes (inside frame) ----------------------------------------------

  private newRows(p: PackedRows, buf: Uint8Array): Row[] {
    const out: Row[] = new Array(p.metas.length);
    for (let j = 0; j < p.metas.length; j++) {
      const meta = p.metas[j];
      out[j] = {
        meta, buf, start: p.offsets[j], end: p.offsets[j + 1], h: meta.est,
        // Collapsed lines have a fixed CSS height and are never measured.
        measured: isLineKind(meta.k), expanded: false, el: null, y: NaN, i: 0,
      };
    }
    return out;
  }

  /** Applies queued worker batches. Returns rows whose content changed in place. */
  private applyQueued(changed: Set<Row>): void {
    for (const { ops, buf } of this.queued) {
      for (const op of ops) {
        switch (op.op) {
          case 'reset': {
            for (const r of [...this.mounted]) if (r !== this.tail) this.unmount(r);
            this.rows = this.newRows(op.rows, buf);
            this.hasMore = op.hasMore;
            this.idleHeights.clear();
            this.follow = true;
            this.rebuildSlots();
            break;
          }
          case 'prepend': {
            const add = this.newRows(op.rows, buf);
            this.hasMore = op.hasMore;
            if (add.length) {
              this.rows = add.concat(this.rows);
              this.rebuildSlots();
            }
            break;
          }
          case 'append': {
            const add = this.newRows(op.rows, buf);
            const n0 = this.rows.length;
            for (const r of add) {
              r.i = this.rows.length;
              this.rows.push(r);
              this.fen.push(0);
            }
            for (let i = Math.max(0, n0 - 1); i < this.rows.length; i++) this.updateSlot(i);
            if (this.tail) {
              this.tail.i = this.rows.length;
              // The final row of the block being streamed has arrived: it replaces the tail.
              const t = this.tail;
              const kindOf = (k: number) => (k === KIND.assistant ? 'text' : k === KIND.thinking ? 'thinking' : k === KIND.tool ? 'tool_use' : '');
              if (t.meta.msg && add.some((r) => r.meta.msg === t.meta.msg && kindOf(r.meta.k) === t.streamKind)) this.dropTail();
            }
            break;
          }
          case 'update': {
            const r = this.rows[op.index];
            if (!r) break;
            const [nr] = this.newRows(op.rows, buf);
            r.meta = nr.meta;
            r.buf = buf;
            r.start = nr.start;
            r.end = nr.end;
            if (r.el) {
              // Rebuild the element in place.
              const old = r.el;
              this.mounted.delete(r);
              r.el = null;
              this.mount(r);
              old.replaceWith(r.el!);
            }
            if (!isLineKind(r.meta.k) || r.expanded) r.measured = false;
            changed.add(r);
            break;
          }
          case 'remove': {
            const r = this.rows[op.index];
            if (!r) break;
            this.unmount(r);
            this.idleHeights.delete(r);
            this.rows.splice(op.index, 1);
            this.rebuildSlots();
            break;
          }
        }
      }
    }
    this.queued.length = 0;
  }

  private dropTail(): void {
    const t = this.tail;
    if (!t) return;
    this.tail = null;
    this.unmount(t);
    this.updateSlot(this.rows.length - 1);
  }

  /** Creates, updates or removes the streaming tail. Returns it if its content changed. */
  private applyStream(): Row | null {
    const target = this.streamTarget;
    if (this.streamEnd) {
      this.streamEnd = false;
      this.dropTail();
      return null;
    }
    if (!target) return null;
    let t = this.tail;
    if (t && (t.streamKind !== target.kind || (target.kind === 'tool_use' && t.meta.name !== target.name))) {
      this.dropTail();
      t = null;
    }
    if (!t) {
      const k = target.kind === 'text' ? KIND.assistant : target.kind === 'thinking' ? KIND.thinking : KIND.tool;
      t = {
        meta: { k, id: 'stream', est: L.lineRow, name: target.name, icon: 'tool', tint: 'muted', msg: target.msg },
        buf: new Uint8Array(0), start: 0, end: 0, h: target.kind === 'text' ? 0 : L.lineRow,
        measured: target.kind !== 'text', expanded: false, el: null, y: NaN, i: this.rows.length, streamKind: target.kind,
      };
      if (target.kind === 'text') {
        // The text tail keeps its element for its whole life: it is never unmounted or pooled.
        const el = document.createElement('div') as HTMLElement & { _row?: Row };
        el.className = 'row md streaming';
        t.stream = new StreamingMarkdown(el);
        el._row = t;
        t.el = el;
        this.mounted.add(t);
        this.column.appendChild(el);
      }
      this.tail = t;
      this.updateSlot(this.rows.length - 1);
    }
    t.meta.msg = target.msg;
    this.streamTarget = null;
    if (t.stream) {
      t.stream.set(target.text);
      if (t.stream.flush()) {
        t.measured = false;
        return t;
      }
      return null;
    }
    // Thinking / tool lines show their latest text on one line.
    t.meta.line = target.kind === 'thinking' ? lastLine(target.text) : '';
    t.meta.name = target.name;
    if (t.el) this.fillLine(t.el, t.meta, true);
    return null;
  }

  // ---- per-frame update ---------------------------------------------------------------------

  /**
   * `desired`: the scroll offset a driver asks for this frame, or null to keep
   * the position (or follow the end, or take a user scroll).
   */
  frame(desired: number | null): FrameStats {
    const st = this.stats;
    const t0 = performance.now();
    // Not laid out (hidden): nothing can be measured; wait for a size.
    if (!this.scroller.clientHeight) {
      this.resized = true;
      st.ms = 0;
      return st;
    }
    st.mounted = 0;
    st.measured = 0;
    st.shift = 0;
    this.expectedMoves.length = 0;

    if (this.resized) this.applyResize();

    let top = desired ?? this.top;
    if (desired == null && this.written >= 0) {
      // A scroll that did not come from us (wheel, scroll bar).
      const actual = this.scroller.scrollTop;
      if (Math.abs(actual - this.written) > 0.5) {
        top = actual;
        this.follow = actual >= this.maxTopWritten - 1;
      }
    }
    if (this.follow) top = this.maxTop();
    top = Math.min(Math.max(0, top), this.maxTop());

    // Anchor: the row at the top of the view, by identity (structural changes
    // below renumber rows). Rows above a toggled row stay put.
    let anchorIdx = this.rowAt(top);
    for (const r of this.toggled) if (r.i - 1 < anchorIdx) anchorIdx = Math.max(0, r.i - 1);
    let anchor = anchorIdx >= 0 ? this.row(anchorIdx) : null;
    const anchorOff = anchor ? this.rowTop(anchor.i) - top : 0;
    const top0 = top;

    // Structural changes from the worker, and the streaming tail.
    const changed = new Set<Row>();
    if (this.queued.length) this.applyQueued(changed);
    const streamed = this.applyStream();
    if (streamed) changed.add(streamed);
    if (this.outDirty) this.applyOutgoing();
    if (anchor && (anchor.i >= this.rows.length ? anchor !== this.tail : this.rows[anchor.i] !== anchor)) anchor = null;
    if (anchor === null && !this.follow && this.rows.length) anchor = this.row(this.rowAt(top));
    const anchorTop = () => (anchor ? this.rowTop(anchor.i) - anchorOff : top);

    // Heights measured off-screen while idle.
    if (this.idleHeights.size) {
      for (const [r, h] of this.idleHeights) {
        if (r.measured || r.el || r.i >= this.rows.length || this.rows[r.i] !== r) continue;
        r.h = h;
        r.measured = true;
        this.updateSlot(r.i);
      }
      this.idleHeights.clear();
    }

    // Requested DOM changes (toggles).
    for (const r of this.dirty) {
      if (r.el) {
        if (r.expanded) this.openCard(r, r.el);
        else this.closeCard(r.el);
      }
      r.measured = false;
      changed.add(r);
    }
    this.dirty.clear();
    if (!this.follow) top = anchorTop();

    // Mount, measure and correct until the visible range plus overscan is laid out.
    for (let pass = 0; pass < 8; pass++) {
      if (this.last < 0) break;
      const over = this.vh * this.opts.overscan;
      const first = Math.max(0, this.rowAt(top - over));
      const last = Math.min(this.last, this.rowAt(top + this.vh + over));
      const toMeasure: Row[] = [];
      for (let i = first; i <= last; i++) {
        const r = this.row(i)!;
        if (!r.el) this.mount(r);
        if (!r.measured) toMeasure.push(r);
      }
      if (pass === 0) for (const r of changed) if (r.el && !r.measured && (r.i < first || r.i > last)) toMeasure.push(r);
      if (!toMeasure.length) break;
      for (const r of toMeasure) {
        // One layout for the batch.
        const hNew = this.opts.fault === 'measure' ? r.h : r.el!.getBoundingClientRect().height;
        r.measured = true;
        st.measured++;
        const wasChanged = changed.has(r);
        if (hNew === r.h && !wasChanged) continue;
        const isTail = r === this.tail;
        const before = r.h;
        r.h = hNew;
        const d = isTail ? hNew - before : this.updateSlot(r.i);
        const dg = wasChanged && !isTail ? this.updateSlot(r.i - 1) : 0; // the gap above a toggled row
        if (wasChanged) {
          if (dg) this.expectedMoves.push({ i: r.i - 1, d: dg });
          if (d) this.expectedMoves.push({ i: r.i, d });
        }
      }
      if (this.opts.fault !== 'anchor') top = this.follow ? this.maxTop() : anchorTop();
    }
    if (!this.follow && top !== top0) {
      // Content above the anchor changed size: the view moved with it.
      st.shift += top - top0;
      this.onShift?.(top - top0);
    }
    top = Math.min(Math.max(0, this.follow ? this.maxTop() : top), this.maxTop());

    // Unmount rows far away (keeping the tail and a row holding the selection).
    const keep = this.vh * this.opts.keep;
    const kFirst = this.rowAt(top - keep);
    const kLast = this.rowAt(top + this.vh + keep);
    for (const r of this.mounted) {
      if (r === this.tail) continue;
      if (this.rows[r.i] !== r || ((r.i < kFirst || r.i > kLast) && !this.holdsSelection(r))) this.unmount(r);
    }

    // Writes: content height, row positions, scroll offset.
    const ch = this.contentHeight();
    if (ch !== this.lastCh) {
      this.column.style.height = ch + 'px';
      this.lastCh = ch;
    }
    if (this.outEl) {
      const y = PAD + this.fen.total();
      this.outEl.style.transform = `translateY(${y}px)`;
    }
    for (const r of this.mounted) {
      const y = this.rowTop(r.i) + (r === this.tail ? this.outSlot() : 0);
      if (y !== r.y) {
        r.y = y;
        r.el!.style.transform = `translateY(${y}px)`;
      }
    }
    if (top !== this.written) {
      this.scroller.scrollTop = top;
      this.written = top;
    }
    this.maxTopWritten = this.maxTop();
    this.top = top;
    this.toggled.length = 0;
    if (this.hasMore && this.rows.length && top < this.vh) this.onNearTop?.();
    st.ms = performance.now() - t0;
    return st;
  }

  private holdsSelection(r: Row): boolean {
    const sel = document.getSelection();
    if (!sel || sel.isCollapsed || !sel.anchorNode || !r.el) return false;
    return r.el.contains(sel.anchorNode) || r.el.contains(sel.focusNode);
  }

  /**
   * Measures rows that have only an estimate, nearest to the view first, in
   * an invisible container, while the main thread is idle. The heights are
   * applied by the next frame().
   */
  premeasure(deadline: IdleDeadline): number {
    if (!this.rows.length) return 0;
    if (!this.measurer) {
      this.measurer = document.createElement('div');
      this.measurer.className = 'measurer';
      this.column.appendChild(this.measurer);
    }
    const n = this.rows.length;
    const center = Math.min(n - 1, this.rowAt(this.top));
    const picks: Row[] = [];
    let up = center;
    let down = center + 1;
    const upEnd = Math.min(n - 1, this.rowAt(this.top - this.opts.premeasureRange));
    const downEnd = Math.min(n - 1, this.rowAt(this.top + this.vh + this.opts.premeasureRange));
    while ((up >= upEnd || down <= downEnd) && picks.length < 64) {
      for (const i of [up--, down++]) {
        if (i < upEnd || i > downEnd || i < 0 || i >= n) continue;
        const r = this.rows[i];
        if (!r.measured && !r.el && !this.idleHeights.has(r)) picks.push(r);
      }
    }
    if (!picks.length) return 0;
    // One row per layout, so an idle period is not overrun by a big batch.
    let done = 0;
    for (const r of picks) {
      if (deadline.timeRemaining() < 4) break;
      const el = this.build(r);
      this.measurer.appendChild(el);
      this.idleHeights.set(r, el.getBoundingClientRect().height);
      el.remove();
      done++;
    }
    if (done) this.request();
    return done;
  }

  private applyResize(): void {
    this.resized = false;
    this.vh = this.scroller.clientHeight;
    const cw = this.column.clientWidth;
    if (cw !== this.colWidth) {
      this.colWidth = cw;
      if (this.outgoing.length) this.outDirty = true;
      // Width-dependent rows keep their old height as the estimate and are
      // measured again when they come near the view.
      for (const r of this.rows) if (!isLineKind(r.meta.k) || r.expanded) r.measured = false;
      if (this.tail?.stream) this.tail.measured = false;
    }
  }

  /** The rows in the viewport by bookkeeping, as [first, last]. */
  visibleRange(): [number, number] {
    if (this.last < 0) return [0, -1];
    return [Math.max(0, this.rowAt(this.top)), Math.min(this.last, this.rowAt(this.top + this.vh - 0.01))];
  }

  /** Removes all rows (another session is shown). */
  clear(): void {
    for (const r of [...this.mounted]) this.unmount(r);
    this.rows = [];
    this.tail = null;
    this.streamTarget = null;
    this.queued.length = 0;
    this.idleHeights.clear();
    this.dirty.clear();
    this.toggled.length = 0;
    this.hasMore = false;
    this.outgoing = [];
    this.outEl?.remove();
    this.outEl = null;
    this.outH = 0;
    this.outDirty = false;
    this.follow = true;
    this.top = 0;
    this.written = -1;
    this.rebuildSlots();
    this.request();
  }
}

function missingImage(): HTMLElement {
  const el = document.createElement('span');
  el.className = 'img-missing';
  el.textContent = tr('Image unavailable');
  return el;
}

function lastLine(s: string): string {
  const t = s.trimEnd();
  const nl = t.lastIndexOf('\n');
  const line = (nl >= 0 ? t.slice(nl + 1) : t).trim();
  return line.length > 200 ? '…' + line.slice(-200) : line;
}
