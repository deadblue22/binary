// The virtualized transcript (after bench/prototypes/electron and the Swift
// TableTranscript). Only rows near the viewport exist as DOM.
//
// Rows, top to bottom (TableTranscript's TableRow): a loading row while older
// pages exist, "No messages yet", the transcript's items, the streaming
// block, messages being sent and the session's activity. Items are keyed by a
// position that never changes (items.ts), and each has a slot (its height
// plus the gap below it) in a tree with room at both ends (SlotTree), so
// offsets, "row at offset" and a page of history are O(log n) per row and
// nothing is renumbered. The few rows around the items (head, foot) are
// summed directly.
//
// All DOM work happens once per frame in `frame()`: structural changes from
// the worker, requested changes (open / close, stream, search marks), one
// batched read of the heights that need measuring, a correction that keeps
// the reader's place (the anchor row keeps its offset from the top of the
// view; following the end keeps the end in view), then the writes of
// positions and scrollTop. Idle time measures rows ahead of the view in an
// invisible container, so a row is laid out before it is shown and nothing
// on screen moves when it is measured. There is no ResizeObserver loop.
//
// Index space (for callers and the benchmark): i in [0, count()) is head
// rows, then items, then foot rows.

import { tr } from '../../shared/i18n.ts';
import { SlotTree } from './fenwick.ts';
import { fillThumb, loadImage } from './images.ts';
import type { PendingImage } from '../composer/attachments.ts';
import { closeImageViewer, showImageViewer, showPendingImage } from './image-viewer.tsx';
import { KIND, ST, type Kind, type RowMeta, type ToolBody } from './prep.ts';
import { groupCommands, type CommandGroup } from './commands.ts';
import { activityHtml, buildRowEl, commandRow, installIconStyles, emptyHtml, fillUserText, highlight, isLineMeta, loadingHtml, partialLabel, skipsHighlight, toolLineHtml, userHtml } from './rows.ts';
import { StreamFade, StreamingMarkdown } from './stream.ts';
import type { PackedOp, PackedRows } from './worker-protocol.ts';

const decoder = new TextDecoder();

/** Space above the first row and below the last (TableTranscript.layout). */
export const TOP = 22;
export const BOTTOM = 23;
/** Within this much of the end counts as "at the bottom" (TableTranscriptModel.atBottom). */
export const AT_BOTTOM = 40;

/** The kind of rows around the items. */
export const EXTRA = 9 as Kind;

type RowEl = HTMLElement & { _row?: Row; _thinkingFade?: StreamFade };

export type Extra =
  | { t: 'loading' }
  | { t: 'empty' }
  | { t: 'outgoing'; id: string; text: string; sent: boolean; images?: PendingImage[] }
  | { t: 'partial'; kind: StreamKind; text: string; name?: string; size: number; msg?: string }
  | { t: 'activity'; text: string; waiting: boolean };

export interface Row {
  meta: RowMeta;
  buf: Uint8Array;
  start: number;
  end: number;
  h: number;
  /** The width generation the height was measured at; -1: not measured. Collapsed lines need none. */
  mg: number;
  expanded: boolean;
  el: RowEl | null;
  /** Position written to the element (translateY). */
  y: number;
  /** Items: the position (items.ts); head and foot rows: NaN. */
  pos: number;
  /** 0 head, 1 item, 2 foot. */
  zone: 0 | 1 | 2;
  group?: CommandGroup;
  /** A TodoWrite card keeps its list even while the result is folded. */
  foldedCardHeight?: number;
  /** Zero-height slot, either removed or folded into a command group. */
  hidden?: boolean;
  extra?: Extra;
  /** The streaming text row's renderer (its element lives as long as the stream). */
  stream?: StreamingMarkdown;
}

/** Opens with a stream: the kinds a partial block can be. */
export type StreamKind = 'text' | 'thinking' | 'tool_use';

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

/** Search marks (TableMarks): matching rows show the query highlighted; the selected one is marked too. */
export interface Marks {
  query: string;
  matches: ReadonlySet<string>;
  selected: string | null;
}

/** Older pages, for jumps and find (the session; a read-only source has none). */
export interface Pager {
  readonly hasMore: boolean;
  readonly loadingOlder: boolean;
  readonly canPrefetch?: boolean;
  loadOlder(): Promise<void>;
}

/** What the transcript asks of the views around it. Every hook is optional. */
export interface TranscriptHooks {
  /** A link in a message was clicked (default: http(s) opens externally, others do nothing). */
  link?: (href: string, e: MouseEvent, row: Row) => void;
  /** "View output" of a task notification. */
  viewOutput?: (taskId: string, title: string) => void;
  /** Whether a Task / Agent call has a subagent conversation to open, and opening it. */
  hasSubagent?: (input: unknown) => boolean;
  openSubagent?: (input: unknown) => void;
}

const isQuietKind = (k: number) => k === KIND.tool || k === KIND.thinking;

/**
 * A wheel glide in progress (glide.ts). The scroll offset is already its
 * target; the column is drawn `offset()` lower (or higher) and eases to it.
 */
export interface GlideLink {
  /** How far the column is drawn from the scroll offset now (positive: the view shows content above `top`). */
  offset(): number;
  /** Ends the glide at once (another scroll took over, or the view jumps); returns the offset it had. */
  drop(): number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class Transcript {
  readonly scroller: HTMLElement;
  readonly column: HTMLElement;
  readonly opts: Required<Omit<TranscriptOptions, 'fault'>> & { fault: TranscriptOptions['fault'] };
  vh: number;
  colWidth: number;
  /** The scroll offset of the model. */
  top = 0;
  /** Following the end: changes keep the end in view (the reader is within 40 pt of it). */
  follow = true;
  hasMore = false;
  /** Session cwd and the server's home, for paths in card bodies. */
  cwd?: string;
  home?: string;
  /** The URL of a user message's image by its server key (the session sets it; shared/protocol.ts imageUrl). */
  imageUrl: ((key: string) => string) | null = null;
  hooks: TranscriptHooks = {};
  pager: Pager | null = null;
  stats: FrameStats = { mounted: 0, measured: 0, shift: 0, ms: 0 };
  /** User-requested size changes in the last frame: rows below index `i` moved by `d`. */
  expectedMoves: { i: number; d: number }[] = [];
  /** Content above the view grew by d (scroll drivers move their start with it). */
  onShift: ((d: number) => void) | null = null;
  /** The view came within a viewport of the top of the loaded rows and more exist. */
  onNearTop: (() => void) | null = null;
  /** The end came into view or left it ("Latest" button). */
  onAtBottom: ((atBottom: boolean) => void) | null = null;
  /** Rows came from the worker (find re-runs on them). */
  onItemsChanged: (() => void) | null = null;
  /** The turn rail indexes new batches once and follows the settled viewport. */
  onBatch: ((op: PackedOp) => void) | null = null;
  onViewport: (() => void) | null = null;
  clickHook: ((row: Row, e: MouseEvent) => void) | null = null;
  /** Collapsed line height and the gap between rows, from the stylesheet (Theme sizes). */
  lineH = 21;
  gap = 16;
  /** Streaming Markdown parse time of the current stream (benchmark). */
  streamParseMs = 0;
  /** The wheel glide running, if any (glide.ts). */
  glide: GlideLink | null = null;
  /**
   * While a glide runs: the view shows `top - lag` at its start, so the rows
   * from there to `top` stay mounted; 0 otherwise (no glide, today's ranges).
   */
  lag = 0;
  /** The glide's direction (1 down, -1 up, 0 none): measuring ahead looks that way first. */
  heading: -1 | 0 | 1 = 0;

  // Items: rows by position in [lo, hi), slots in a tree with room at both ends.
  private tree = new SlotTree();
  private slots: (Row | undefined)[] = [];
  private slotBase = 0;
  private lo = 0;
  private hi = 0;
  private head: Row[] = [];
  private foot: Row[] = [];
  private ids = new Map<string, Row>();
  /** Open disclosures by row id, for the life of the view (ExpansionStore). */
  private expansion = new Map<string, boolean>();
  private wgen = 0;
  private written = -1;
  private maxTopWritten = 0;
  private lastCh = -1;
  private lastVh = -1;
  private pinNow = true;
  private atBottomShown = true;
  private mounted = new Set<Row>();
  private dirty = new Set<Row>();
  private toggled: Row[] = [];
  private motion?: { row: Row; group: boolean; opening: boolean; animations: Animation[] };
  private queued: { ops: PackedOp[]; buf: Uint8Array }[] = [];
  private idleHeights = new Map<Row, number>();
  private measurer: HTMLElement | null = null;
  private resized = false;
  private frameRequested = false;
  private raf: (() => void) | null = null;
  private busy = false;
  private loaded = false;
  private outgoing: Extract<Extra, { t: 'outgoing' }>[] = [];
  private partial: Extract<Extra, { t: 'partial' }> | null = null;
  private beforePartial = new Set<string>();
  private activity: Extra | null = null;
  private extrasDirty = true;
  private marks: Marks = { query: '', matches: new Set(), selected: null };
  private flashId: string | null = null;
  private flashTimer: ReturnType<typeof setTimeout> | null = null;
  private reveal: { row: Row; alignTop: boolean } | null = null;
  private itemsChanged = false;
  /** A wheel glide's target, taken by the next frame as a user scroll. */
  private glideTarget: number | null = null;

  constructor(scroller: HTMLElement, opts: TranscriptOptions = {}) {
    this.scroller = scroller;
    this.column = scroller.querySelector('.column') as HTMLElement;
    this.opts = { overscan: 1.0, keep: 2.0, premeasureRange: 30000, fault: null, ...opts };
    this.vh = scroller.clientHeight;
    this.colWidth = this.column.clientWidth;
    this.readMetrics();
    installIconStyles();
    this.column.addEventListener('click', (e) => this.onClick(e));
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

  /**
   * Sizes that follow the theme's text size: the row gap (16 × min(scale,
   * 1.2)) and the collapsed line's height (the caption font's line height,
   * at least size + 2, rounded up, plus 3 above and below: NativeLine.height),
   * which the stylesheet takes back as --line-row.
   */
  readMetrics(): void {
    const cs = getComputedStyle(this.scroller);
    const base = parseFloat(cs.getPropertyValue('--base')) || 14.5;
    const caption = parseFloat(cs.getPropertyValue('--caption')) || Math.max(10.5, base - 2.5);
    this.gap = 16 * Math.min(base / 13, 1.2);
    this.lineH = Math.ceil(Math.max(caption * 1.19, caption + 2)) + 6;
    this.scroller.style.setProperty('--line-row', this.lineH + 'px');
  }

  /**
   * The text size or style changed: every row is measured again (collapsed
   * lines take the new line height at once, others as they come near the
   * view). A walk over the rows, once per settings change.
   */
  restyle(): void {
    this.readMetrics();
    this.wgen++;
    this.idleHeights.clear();
    for (let p = this.lo; p < this.hi; p++) {
      const r = this.itemAt(p)!;
      if (this.isFixed(r)) r.h = this.lineH;
      this.tree.set(p, this.slotValue(r));
    }
    for (const r of [...this.head, ...this.foot]) r.mg = -1;
    this.pinNow = this.follow;
    this.request();
  }

  // ---- counts and lookup ----------------------------------------------------------------

  /** Loaded items (including removed ones, which take no space). */
  get itemCount(): number {
    return this.hi - this.lo;
  }

  /** Items loaded (what tests and callers mean by the transcript's rows). */
  get count(): number {
    return this.hi - this.lo;
  }

  /** All rows: head, items, foot. */
  get total(): number {
    return this.head.length + this.hi - this.lo + this.foot.length;
  }

  row(i: number): Row | null {
    const h = this.head.length;
    if (i < 0) return null;
    if (i < h) return this.head[i];
    const p = this.lo + i - h;
    if (p < this.hi) return this.slots[p - this.slotBase] ?? null;
    return this.foot[p - this.hi] ?? null;
  }

  indexOf(r: Row): number {
    if (r.zone === 1) return this.head.length + r.pos - this.lo;
    if (r.zone === 0) return this.head.indexOf(r);
    const j = this.foot.indexOf(r);
    return j < 0 ? -1 : this.head.length + this.hi - this.lo + j;
  }

  private present(r: Row): boolean {
    if (r.zone === 1) return r.pos >= this.lo && r.pos < this.hi && this.slots[r.pos - this.slotBase] === r;
    return (r.zone === 0 ? this.head : this.foot).includes(r);
  }

  /** The item with this id. */
  rowById(id: string): Row | undefined {
    return this.ids.get(id);
  }

  /** The first item of an entry: its uuid, or uuid-<block> (Swift: id == uuid || id.hasPrefix(uuid + "-")). */
  rowForEntry(uuid: string): Row | undefined {
    const r = this.ids.get(uuid);
    if (r && (!r.hidden || r.group)) return r;
    for (let b = 0; b < 128; b++) {
      const x = this.ids.get(`${uuid}-${b}`);
      if (x && (!x.hidden || x.group)) return x;
    }
    return undefined;
  }

  /** Every loaded item, oldest first: O(n), for tests and debugging only. */
  items(): Row[] {
    const out: Row[] = [];
    for (let p = this.lo; p < this.hi; p++) {
      const r = this.itemAt(p)!;
      if (!r.hidden || r.group) out.push(r);
    }
    return out;
  }

  /** The oldest loaded item's id (find stops paging when a page adds nothing). */
  firstItemId(): string | undefined {
    for (let p = this.lo; p < this.hi; p++) {
      const r = this.slots[p - this.slotBase];
      if (r && !r.hidden) return r.meta.id;
    }
    return undefined;
  }

  /** The last item (the benchmark waits for it to be laid out). */
  lastItem(): Row | null {
    return this.hi > this.lo ? (this.slots[this.hi - 1 - this.slotBase] ?? null) : null;
  }

  isMeasured(r: Row): boolean {
    return this.isFixed(r) || r.mg === this.wgen;
  }

  body(r: Row): string {
    return decoder.decode(r.buf.subarray(r.start, r.end));
  }

  // ---- input from the worker / session ----------------------------------------------------

  /** Rows from the worker; applied at the next frame. */
  apply(ops: PackedOp[], buf: ArrayBuffer): void {
    this.queued.push({ ops, buf: new Uint8Array(buf) });
    this.request();
  }

  /** Shows a streaming block; `text` is the whole block so far. */
  stream(kind: StreamKind, text: string, name?: string, msg?: string, size = 0): void {
    if (!this.partial || this.partial.kind !== kind || this.partial.msg !== msg) {
      this.beforePartial = new Set(this.outgoing.map(m => m.id));
    }
    this.partial = { t: 'partial', kind, text, name, size, msg };
    this.extrasDirty = true;
    this.request();
  }

  /** The streaming block is gone (finished, or replaced by its final row). */
  endStream(): void {
    if (!this.partial) return;
    this.partial = null;
    this.extrasDirty = true;
    this.request();
  }

  /** Whether a streaming block is shown. */
  get streaming(): boolean {
    return !!this.partial;
  }

  /** The session is busy (pending tool names shimmer) and what it is doing (the activity row). */
  setBusy(busy: boolean, activity?: string | null, waiting = false): void {
    if (busy !== this.busy) {
      this.busy = busy;
      this.column.classList.toggle('busy', busy);
    }
    const a: Extra | null = busy && activity ? { t: 'activity', text: activity, waiting } : null;
    const old = this.activity;
    if ((a === null) !== (old === null) || (a && old && a.t === 'activity' && old.t === 'activity' && (a.text !== old.text || a.waiting !== old.waiting))) {
      this.activity = a;
      this.extrasDirty = true;
      this.request();
    }
  }

  /** The first snapshot arrived: "No messages yet" may show. */
  setLoaded(loaded: boolean): void {
    if (loaded === this.loaded) return;
    this.loaded = loaded;
    this.extrasDirty = true;
    this.request();
  }

  /** Messages sent from here that the transcript does not show yet ("Sending…", "Sent"). */
  setOutgoing(list: { id: string; text: string; sent: boolean; images?: PendingImage[] }[]): void {
    // Follow a new send immediately, but never override a reader's scroll
    // just because an acknowledgement arrived.
    if (list.length > this.outgoing.length) this.toBottom();
    this.outgoing = list.map((m) => ({ t: 'outgoing', ...m }));
    this.extrasDirty = true;
    this.request();
  }

  markResized(): void {
    this.resized = true;
    this.request();
  }

  /** Jumps to the end and follows new content again ("Latest"). */
  toBottom(): void {
    this.glide?.drop();
    this.glideTarget = null;
    this.written = -1;
    this.follow = true;
    this.pinNow = true;
    this.reveal = null;
    this.request();
  }

  /** Whether the end is in view (within 40 pt). */
  get atBottom(): boolean {
    return this.maxTop() - this.top <= AT_BOTTOM;
  }

  // ---- geometry ------------------------------------------------------------------------------

  private isFixed(r: Row): boolean {
    if (r.group && r.pos === r.group.first) return !r.group.open;
    return r.zone === 1 && !r.expanded && isLineMeta(r.meta);
  }

  private itemAt(p: number): Row | undefined {
    return this.slots[p - this.slotBase];
  }

  /** The gap below a row: 2 between two quiet rows (tool calls, thinking), else 16 × min(scale, 1.2), none below the last. */
  private gapBelow(r: Row): number {
    if (r.zone === 1) {
      if (r.hidden) return 0;
      const end = r.group && !r.group.open ? r.group.last : r.pos;
      for (let p = end + 1; p < this.hi; p++) {
        const n = this.itemAt(p)!;
        if (n.hidden) continue;
        return isQuietKind(r.meta.k) && isQuietKind(n.meta.k) ? 2 : this.gap;
      }
      return this.foot.length ? this.gap : 0;
    }
    if (r.zone === 0) {
      const i = this.head.indexOf(r);
      return i < this.head.length - 1 || this.hi > this.lo || this.foot.length ? this.gap : 0;
    }
    return this.foot.indexOf(r) < this.foot.length - 1 ? this.gap : 0;
  }

  gapAfter(i: number): number {
    const r = this.row(i);
    return r ? this.gapBelow(r) : 0;
  }

  private slotValue(r: Row): number {
    return r.hidden ? 0 : r.h + this.gapBelow(r);
  }

  /** Updates an item's slot; returns the change. */
  private updateSlot(p: number): number {
    if (p < this.lo || p >= this.hi) return 0;
    const r = this.itemAt(p)!;
    return this.tree.set(p, this.slotValue(r));
  }

  /** The last item that takes space (its gap depends on what follows). */
  private lastVisiblePos(): number {
    for (let p = this.hi - 1; p >= this.lo; p--) {
      const r = this.itemAt(p)!;
      if (!r.hidden) return p;
      if (r.group) return r.group.first;
    }
    return -1;
  }

  private sum(rows: Row[], n = rows.length): number {
    let s = 0;
    for (let j = 0; j < n; j++) s += rows[j].h + this.gapBelow(rows[j]);
    return s;
  }

  /** The space row i takes (its height and the gap below it). */
  slotOf(i: number): number {
    const r = this.row(i);
    if (!r) return 0;
    return r.zone === 1 ? this.tree.get(r.pos) : r.h + this.gapBelow(r);
  }

  rowTop(i: number): number {
    const h = this.head.length;
    if (i < h) return TOP + this.sum(this.head, Math.max(0, i));
    const headH = this.sum(this.head);
    const p = this.lo + i - h;
    if (p <= this.hi) return TOP + headH + this.tree.prefix(Math.min(p, this.hi));
    return TOP + headH + this.tree.total() + this.sum(this.foot, p - this.hi);
  }

  private topOf(r: Row): number {
    if (r.zone === 1) return TOP + this.sum(this.head) + this.tree.prefix(r.pos);
    return this.rowTop(this.indexOf(r));
  }

  contentHeight(): number {
    return TOP + this.sum(this.head) + this.tree.total() + this.sum(this.foot) + BOTTOM;
  }

  maxTop(): number {
    return Math.max(0, this.contentHeight() - this.vh);
  }

  /** Index of the row at offset y. */
  rowAt(y: number): number {
    const n = this.total;
    if (!n) return -1;
    let off = y - TOP;
    const h = this.head.length;
    for (let j = 0; j < h; j++) {
      const s = this.head[j].h + this.gapBelow(this.head[j]);
      if (off < s) return j;
      off -= s;
    }
    const items = this.hi - this.lo;
    const t = this.tree.total();
    if (items && (off < t || !this.foot.length)) {
      const p = Math.min(Math.max(this.tree.find(Math.max(0, off)), this.lo), this.hi - 1);
      return h + p - this.lo;
    }
    off -= t;
    for (let j = 0; j < this.foot.length; j++) {
      const s = this.foot[j].h + this.gapBelow(this.foot[j]);
      if (off < s || j === this.foot.length - 1) return h + items + j;
      off -= s;
    }
    return n - 1;
  }

  /** The rows in the viewport by bookkeeping, as [first, last]. */
  visibleRange(): [number, number] {
    if (!this.total) return [0, -1];
    return [Math.max(0, this.rowAt(this.top)), Math.min(this.total - 1, this.rowAt(this.top + this.vh - 0.01))];
  }

  // ---- row DOM -------------------------------------------------------------------------------

  private build(r: Row): RowEl {
    if (r.stream) return r.el!;
    let el: RowEl;
    if (r.extra) el = this.buildExtra(r.extra);
    else if (r.group && !r.group.open) return commandRow(r.group, true);
    else {
      el = buildRowEl(r.meta, {
        body: this.body(r), expanded: r.expanded, grouped: !!r.group, cwd: this.cwd, home: this.home, subagent: this.hooks.hasSubagent,
      });
      if (r.meta.k === KIND.user && r.meta.images?.length) this.loadThumbs(el, r.meta.images);
      const m = this.marks;
      const id = r.meta.id;
      if (m.query && m.matches.has(id) && !skipsHighlight(r.meta, r.expanded)) highlight(el, m.query, m.selected === id);
      if (r.group) el = commandRow(r.group, r.pos === r.group.first, el);
      if (m.selected === id) el.classList.add('marked');
      if (this.flashId === id) el.classList.add('flash');
    }
    return el;
  }

  private buildExtra(x: Extra): RowEl {
    const el = document.createElement('div');
    switch (x.t) {
      case 'loading':
        el.className = 'row loading';
        el.innerHTML = loadingHtml();
        break;
      case 'empty':
        el.className = 'row empty';
        el.innerHTML = emptyHtml();
        break;
      case 'outgoing':
        el.className = 'row user outgoing';
        el.innerHTML = userHtml(x.text.trim(), x.images?.map(image => image.thumb), undefined, x.sent ? tr('Sent') : tr('Sending…'), this.expansion.get('outgoing:' + x.id) ?? false);
        fillUserText(el, x.text.trim(), this.expansion.get('outgoing:' + x.id) ?? false);
        if (x.images) {
          el.querySelectorAll<HTMLElement>('.thumb').forEach((t, i) => {
            const url = x.images![i].thumb;
            const img = new Image();
            img.src = url;
            void img.decode().then(() => fillThumb(t, { url, width: img.naturalWidth, height: img.naturalHeight, blob: () => fetch(url).then((r) => r.blob()) }), () => fillThumb(t, null));
          });
        }
        break;
      case 'activity':
      case 'partial':
        this.renderActivity(el, x);
        break;
    }
    return el;
  }

  /** Keep the shimmering label mounted as tool bytes or thinking text arrive, so its animation keeps running. */
  private renderActivity(el: RowEl, x: Extract<Extra, { t: 'activity' | 'partial' }>): void {
    const thinking = x.t === 'partial' && x.kind === 'thinking';
    const waiting = x.t === 'activity' && x.waiting;
    const label = x.t === 'activity' ? x.text : partialLabel(x.kind, x.name, x.size);
    if (!el.firstChild || (x.t === 'activity' && waiting !== !!el.querySelector('.wait'))) {
      el.className = thinking ? 'row activity-row thinking-partial' : 'row activity-row';
      el.innerHTML = activityHtml(label, waiting);
    } else if (!thinking) {
      el.querySelector('.atext')!.textContent = label;
    }
    if (thinking) {
      const full = x.text.trim();
      let tail = el.querySelector<HTMLElement>('.ptail');
      if (!full) {
        tail?.remove();
        el._thinkingFade = undefined;
        return;
      }
      if (!tail) {
        tail = document.createElement('div');
        tail.className = 'ptail';
        el.appendChild(tail);
      }
      const offset = Math.max(0, full.length - 600);
      tail.textContent = full.slice(offset);
      (el._thinkingFade ??= new StreamFade()).paint(tail, offset);
    }
  }

  /** Fills a user row's thumbnails as their images arrive (the strip's height is fixed: no re-measure). */
  private loadThumbs(el: HTMLElement, keys: readonly (string | null)[]): void {
    const url = this.imageUrl;
    if (!url) return;
    el.querySelectorAll<HTMLElement>('.thumb').forEach((t, i) => {
      const key = keys[i];
      if (!key) fillThumb(t, null);
      else void loadImage(url(key)).then((img) => fillThumb(t, img));
    });
  }

  private mount(r: Row): void {
    const el = this.build(r);
    el._row = r;
    r.el = el;
    r.y = NaN;
    this.column.insertBefore(el, this.nextMounted(r));
    this.mounted.add(r);
    this.stats.mounted++;
  }

  /**
   * The element a new row goes before, keeping the DOM in reading order (a
   * selection across rows follows the transcript): a mounted row just below
   * it, the end when it is below every mounted row, else the nearest below.
   */
  private nextMounted(r: Row): Element | null {
    const i = this.indexOf(r);
    for (let j = i + 1; j <= i + 8; j++) {
      const n = this.row(j);
      if (!n) break;
      if (n.el && n.el.parentNode === this.column) return n.el;
    }
    const end = this.measurer && this.measurer.parentNode === this.column ? this.measurer : null;
    const lastEl = (end ? end.previousElementSibling : this.column.lastElementChild) as RowEl | null;
    if (!lastEl?._row || this.indexOf(lastEl._row) < i) return end;
    let next: Row | null = null;
    let ni = Infinity;
    for (const m of this.mounted) {
      const j = this.indexOf(m);
      if (j > i && j < ni && m.el?.parentNode === this.column) {
        ni = j;
        next = m;
      }
    }
    return next?.el ?? end;
  }

  private unmount(r: Row): void {
    const el = r.el;
    if (!el) return;
    if (r.stream) {
      // The streaming row keeps its element (and its parsed blocks) until the stream ends.
      if (this.present(r)) return;
    }
    r.el = null;
    this.mounted.delete(r);
    el.remove();
    el._row = undefined;
  }

  /** Builds a mounted row's element again in place (new content, marks). */
  private rebuild(r: Row): void {
    if (!r.el || r.stream) return;
    const old = r.el;
    this.mounted.delete(r);
    r.el = null;
    const el = this.build(r);
    el._row = r;
    r.el = el;
    r.y = NaN;
    this.mounted.add(r);
    const control = old.contains(document.activeElement) ? document.activeElement : null;
    const selector = control?.matches('.commands') ? '.commands' : control?.matches('button[data-t]') ? 'button[data-t]' : null;
    old.replaceWith(el);
    if (selector) el.querySelector<HTMLElement>(selector)?.focus({ preventScroll: true });
  }

  // ---- input ------------------------------------------------------------------------------------

  private onClick(e: MouseEvent): void {
    const target = e.target as HTMLElement;
    const rowEl = target.closest('.row') as RowEl | null;
    const r = rowEl?._row;
    if (!r || rowEl!.parentElement !== this.column) return;
    const a = target.closest('a[href]') as HTMLAnchorElement | null;
    if (a) {
      e.preventDefault();
      const href = a.getAttribute('href') ?? '';
      if (this.hooks.link) this.hooks.link(href, e, r);
      else if (/^https?:\/\//i.test(href)) window.open(href, '_blank');
      return;
    }
    const sel = window.getSelection();
    const selecting = !!sel && !sel.isCollapsed && rowEl!.contains(sel.anchorNode);
    const act = (target.closest('[data-act]') as HTMLElement | null)?.dataset.act;
    if (act === 'commands' && r.group) {
      this.disclose(r, true);
      return;
    }
    if (act === 'output') {
      if (r.meta.task) this.hooks.viewOutput?.(r.meta.task, r.meta.line ?? '');
      return;
    }
    if (act === 'subagent') {
      try {
        this.hooks.openSubagent?.((JSON.parse(this.body(r)) as ToolBody).input);
      } catch {
        // not a tool row
      }
      return;
    }
    if (act === 'more' || (act === 'pill' && !selecting)) {
      if (r.extra?.t === 'outgoing') {
        const key = 'outgoing:' + r.extra.id;
        this.expansion.set(key, !(this.expansion.get(key) ?? false));
        r.mg = -1;
        this.dirty.add(r);
        this.toggled.push(r);
        this.request();
      } else this.toggle(r);
      return;
    }
    const thumb = target.closest('.thumb.loaded') as HTMLElement | null;
    if (thumb) {
      this.openImage(r, Number(thumb.dataset.img));
      return;
    }
    const hdr = target.closest('[data-t]');
    if (!hdr || r.zone !== 1 || !r.meta.open || selecting) return;
    if (isQuietKind(r.meta.k)) this.disclose(r, false);
    else this.toggle(r);
    this.clickHook?.(r, e);
  }

  // Only pointer/keyboard disclosures animate. Search, navigation and restored
  // expansion use the final layout immediately. Keep the expanded DOM for
  // both directions so a second click can reverse the same animation.
  private disclose(row: Row, group: boolean): void {
    const m = this.motion;
    if (m && m.row === row && m.group === group && m.animations.length) {
      m.opening = !m.opening;
      for (const a of m.animations) a.reverse();
      return;
    }
    this.finishMotion();
    const opening = !(group ? row.group!.open : row.expanded);
    if (row.meta.card && opening) row.foldedCardHeight = row.h;
    const animate = !!this.raf && !matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (opening || !animate) {
      if (group) this.setGroupOpen(row.group!, opening);
      else this.toggle(row, opening);
    }
    if (animate) {
      this.motion = { row, group, opening, animations: [] };
      this.request();
    }
  }

  private finishMotion(commit = true): void {
    const m = this.motion;
    if (!m) return;
    this.motion = undefined;
    for (const a of m.animations) a.cancel();
    if (!commit || m.opening || !this.present(m.row)) return;
    if (!m.group) this.toggle(m.row, false);
    else if (m.row.group?.first === m.row.pos) this.setGroupOpen(m.row.group, false);
  }

  // The virtualizer has measured the open rows once. Reveal them with one
  // moving clip edge and slide the following rows by the same distance.
  // Independent translate leaves the virtualizer's transform untouched.
  private animateDisclosure(): void {
    const m = this.motion;
    if (!m || m.animations.length) return;
    const { row, group, opening, animations } = m;
    if (!row.el || (group && row.group?.first !== row.pos)) return this.finishMotion();
    const last = group ? this.itemAt(row.group!.last)! : row;
    const nested = !group && row.group?.first === row.pos;
    const start = row.y + (row.foldedCardHeight ?? this.lineH) + (nested ? this.lineH + 2 : 0);
    const end = this.topOf(last) + last.h;
    const edge = Math.min(end, this.top + this.vh + 12);
    if (edge <= start) return this.finishMotion();
    const timing: KeyframeAnimationOptions = {
      duration: 185, easing: 'cubic-bezier(.25, .1, .25, 1)', fill: 'both',
      direction: opening ? 'normal' : 'reverse',
    };
    const play = (el: Element, frames: PropertyIndexedKeyframes) => animations.push(el.animate(frames, timing));
    for (const r of this.mounted) {
      if (r.y < row.y || !r.el) continue;
      if (r.y < end) {
        const clip = (y: number) => `inset(-2px -6px ${r.y + r.h - y}px -6px)`;
        play(r.el, { clipPath: [clip(start), clip(edge)] });
      } else if (r.y - end + start <= this.top + this.vh) {
        play(r.el, { translate: [`0 ${start - end}px`, `0 ${edge - end}px`] });
      }
    }
    const body = row.el.querySelector(group ? '.tool' : row.meta.card ? '.dresult' : '.cbody, .think-text');
    if (body) play(body, { opacity: [0, 1] });
    const chevron = row.el.querySelector(group ? '.commands .chev' : '[data-t] .chev');
    if (chevron) play(chevron, { transform: ['rotate(0deg)', 'rotate(90deg)'] });
    animations[0].onfinish = () => {
      if (this.motion === m) this.request();
    };
  }

  private openImage(r: Row, i: number): void {
    if (r.extra?.t === 'outgoing') {
      const image = r.extra.images?.[i];
      if (image) void showPendingImage(image);
      return;
    }
    const key = r.meta.images?.[i];
    if (key && this.imageUrl) void loadImage(this.imageUrl(key)).then((img) => img && showImageViewer(img));
  }

  /** Opens or closes a row (a card, thinking, a notification's body, a long message); in the same frame. */
  toggle(r: Row, open = !r.expanded): void {
    if (open && r.group && !r.group.open) this.setGroupOpen(r.group, true);
    if (r.zone !== 1 || open === r.expanded) return;
    r.expanded = open;
    this.expansion.set(r.meta.id, open);
    this.dirty.add(r);
    this.toggled.push(r);
    this.request();
  }

  /**
   * Builds open rows again whose content depends on a hook's answer (a
   * subagent became known, so a card gains its button): mounted ones in the
   * next frame, others are measured again when they mount. Walks the open
   * rows only.
   */
  refreshOpen(match: (m: RowMeta) => boolean): void {
    for (const [id, open] of this.expansion) {
      if (!open) continue;
      const r = this.ids.get(id);
      if (!r || r.zone !== 1 || !this.present(r) || !match(r.meta)) continue;
      if (r.el) this.dirty.add(r);
      else r.mg = -1;
    }
    this.request();
  }

  /** Search marks; rows in view are redrawn with them, the others when they mount. */
  setMarks(m: Marks): void {
    const old = this.marks;
    this.marks = m;
    // A copy: rebuilding takes a row out of the set and puts it back.
    for (const r of [...this.mounted]) {
      if (r.zone !== 1) continue;
      const id = r.meta.id;
      const was = !!old.query && old.matches.has(id);
      const is = !!m.query && m.matches.has(id);
      if (was !== is || (is && old.query !== m.query) || (old.selected === id) !== (m.selected === id)) this.rebuild(r);
    }
    this.request();
  }

  // ---- jump to a row -------------------------------------------------------------------------------

  /** Centers a row in the next frame, measured (TableTranscript.reveal); stops following the end. */
  center(r: Row, alignTop = false): void {
    this.finishMotion();
    if (r.group && !r.group.open) this.setGroupOpen(r.group, true);
    this.glide?.drop();
    this.follow = false;
    this.pinNow = false;
    this.reveal = { row: r, alignTop };
    this.request();
  }

  /** Marks a row for a moment: a focus-tinted rectangle fading in, held, fading out (2.6 s). */
  flash(id: string): void {
    const prev = this.flashId;
    this.flashId = id;
    if (prev) this.ids.get(prev)?.el?.classList.remove('flash');
    const el = this.ids.get(id)?.el;
    if (el) {
      el.classList.remove('flash');
      void el.offsetWidth;
      el.classList.add('flash');
    }
    if (this.flashTimer) clearTimeout(this.flashTimer);
    this.flashTimer = setTimeout(() => {
      if (this.flashId === id) {
        this.flashId = null;
        this.ids.get(id)?.el?.classList.remove('flash');
      }
    }, 2600);
  }

  /** Waits until queued rows are applied (the next frame). */
  settled(): Promise<void> {
    return new Promise((res) => {
      if (!this.raf) return res();
      requestAnimationFrame(() => requestAnimationFrame(() => res()));
    });
  }

  /**
   * Jump to message (nav.jump): finds the first row of entry `uuid`, loading
   * older pages (up to 40, polling every 100 ms) until it is there; then
   * centers it, centers it again 150 ms later, and flashes it. Gives up
   * silently. `open` opens the row (a search match).
   *
   * Rows from the worker are applied in the next frame (`apply` queues them),
   * so a row that find already reports can still be missing here: with rows
   * queued, the jump waits for them rather than giving up (it did when that
   * was the last page, and the match was then never shown).
   */
  async jump(uuid: string, opts: { open?: boolean; alignTop?: boolean; flash?: boolean; isCurrent?: () => boolean } = {}): Promise<boolean> {
    const alive = opts.isCurrent ?? (() => true);
    let pages = 0;
    for (;;) {
      if (!alive()) return false;
      const r = this.rowForEntry(uuid) ?? this.ids.get(uuid);
      if (r) {
        await sleep(50);
        if (!alive() || !this.present(r)) return false;
        if (opts.open && r.meta.open && !r.expanded) this.toggle(r, true);
        this.center(r, opts.alignTop);
        if (opts.flash !== false) this.flash(r.meta.id);
        await sleep(150);
        if (alive() && this.present(r)) this.center(r, opts.alignTop);
        return true;
      }
      const p = this.pager;
      if (this.queued.length) await this.settled();
      else if (p?.loadingOlder) await sleep(100);
      else if (p?.hasMore && pages < 40) {
        pages++;
        const first = this.firstItemId();
        await p.loadOlder();
        await this.settled();
        if (this.firstItemId() === first && !this.queued.length) return false;
      } else return false;
    }
  }

  // ---- structural changes (inside frame) ---------------------------------------------------------

  private newRow(meta: RowMeta, buf: Uint8Array, start: number, end: number, pos: number): Row {
    const expanded = this.expansion.get(meta.id) ?? false;
    const r: Row = { meta, buf, start, end, h: meta.est, mg: -1, expanded, el: null, y: NaN, pos, zone: 1 };
    if (this.isFixed(r)) r.h = this.lineH;
    return r;
  }

  private setItem(r: Row): void {
    this.slots[r.pos - this.slotBase] = r;
    const old = this.ids.get(r.meta.id);
    if (old && old !== r && old.el) this.unmount(old);
    this.ids.set(r.meta.id, r);
  }

  /** Grows the row array and the tree to hold positions [lo, hi). */
  private room(lo: number, hi: number): void {
    if (this.tree.ensure(lo, hi) || this.slotBase !== this.tree.base) {
      const base = this.tree.base;
      const next: (Row | undefined)[] = [];
      for (let p = this.lo; p < this.hi; p++) next[p - base] = this.slots[p - this.slotBase];
      this.slots = next;
      this.slotBase = base;
    }
  }

  private rowsOf(p: PackedRows, buf: Uint8Array, pos: number): Row[] {
    const out: Row[] = new Array(p.metas.length);
    for (let j = 0; j < p.metas.length; j++) out[j] = this.newRow(p.metas[j], buf, p.offsets[j], p.offsets[j + 1], pos + j);
    return out;
  }

  private setGroupOpen(group: CommandGroup, open: boolean): void {
    group.open = open;
    const first = this.itemAt(group.first)!;
    for (let p = group.last; p > group.first; p--) {
      this.itemAt(p)!.hidden = !open;
      this.updateSlot(p);
    }
    this.dirty.add(first);
    this.toggled.push(first);
    this.request();
  }

  private regroup(from: number, to: number): void {
    groupCommands(from, to, p => p >= this.lo && p < this.hi ? this.itemAt(p) : undefined, (p, group) => {
      const r = this.itemAt(p)!;
      const head = p === group?.first;
      const redraw = head || p === r.group?.first || !!group !== !!r.group;
      const wasHidden = r.hidden;
      r.group = group;
      r.hidden = !!group && !head && !group.open;
      if (redraw) {
        this.idleHeights.delete(r);
        r.mg = -1;
        if (this.isFixed(r)) r.h = this.lineH;
        if (r.el) this.dirty.add(r);
      }
      if (redraw || wasHidden !== r.hidden) this.updateSlot(p);
    });
  }

  private applyQueued(changed: Set<Row>): void {
    for (const { ops, buf } of this.queued) {
      for (const op of ops) {
        this.onBatch?.(op);
        switch (op.op) {
          case 'reset': {
            this.finishMotion(false);
            this.glide?.drop();
            for (const r of [...this.mounted]) if (r.zone === 1) this.unmount(r);
            const rows = this.rowsOf(op.rows, buf, op.pos);
            this.ids.clear();
            this.idleHeights.clear();
            this.lo = op.pos;
            this.hi = op.pos + rows.length;
            this.tree.reset(this.lo, this.hi);
            this.slots = [];
            this.slotBase = this.tree.base;
            for (const r of rows) this.setItem(r);
            this.regroup(op.pos, op.pos + rows.length);
            for (const r of rows) this.tree.set(r.pos, this.slotValue(r));
            this.hasMore = op.hasMore;
            this.follow = true;
            this.pinNow = true;
            this.reveal = null;
            this.extrasDirty = true;
            break;
          }
          case 'prepend': {
            this.hasMore = op.hasMore;
            this.extrasDirty = true;
            const rows = this.rowsOf(op.rows, buf, op.pos);
            if (!rows.length) break;
            const lo = op.pos;
            this.room(lo, this.hi);
            this.lo = lo;
            for (const r of rows) this.setItem(r);
            this.regroup(op.pos, op.pos + rows.length);
            for (const r of rows) this.tree.set(r.pos, this.slotValue(r));
            break;
          }
          case 'append': {
            const rows = this.rowsOf(op.rows, buf, op.pos);
            if (!rows.length) break;
            const empty = this.hi === this.lo;
            if (empty) {
              this.tree.reset(op.pos, op.pos + rows.length);
              this.slots = [];
              this.slotBase = this.tree.base;
              this.lo = op.pos;
            } else this.room(this.lo, op.pos + rows.length);
            const prevLast = this.lastVisiblePos();
            this.hi = op.pos + rows.length;
            for (const r of rows) this.setItem(r);
            this.regroup(op.pos, op.pos + rows.length);
            for (const r of rows) this.tree.set(r.pos, this.slotValue(r));
            if (prevLast >= 0) this.updateSlot(prevLast);
            // The final row of the block being streamed has arrived: it replaces the streaming row.
            const pt = this.partial;
            if (pt && pt.t === 'partial' && pt.msg) {
              const k = pt.kind === 'text' ? KIND.assistant : pt.kind === 'thinking' ? KIND.thinking : KIND.tool;
              if (rows.some((r) => r.meta.msg === pt.msg && r.meta.k === k)) {
                this.partial = null;
                this.extrasDirty = true;
              }
            }
            this.extrasDirty ||= empty;
            break;
          }
          case 'update': {
            const r = this.itemAt(op.pos);
            if (!r || op.pos < this.lo || op.pos >= this.hi) break;
            const [nr] = this.rowsOf(op.rows, buf, op.pos);
            r.meta = nr.meta;
            r.buf = buf;
            r.start = nr.start;
            r.end = nr.end;
            this.regroup(r.pos, r.pos + 1);
            if (r.el) this.dirty.add(r);
            if (this.isFixed(r)) r.h = this.lineH;
            else r.mg = -1;
            changed.add(r);
            break;
          }
          case 'remove': {
            const r = this.itemAt(op.pos);
            if (!r || r.hidden) break;
            this.unmount(r);
            this.idleHeights.delete(r);
            r.hidden = true;
            r.h = 0;
            if (this.ids.get(r.meta.id) === r) this.ids.delete(r.meta.id);
            this.updateSlot(op.pos);
            // The row above now has a different neighbor.
            for (let p = op.pos - 1; p >= this.lo; p--) {
              if (!this.itemAt(p)!.hidden) {
                this.updateSlot(p);
                break;
              }
            }
            break;
          }
        }
      }
    }
    this.queued.length = 0;
    this.itemsChanged = true;
  }

  /** Rebuilds the head (loading, empty) and foot (outgoing, streaming or activity) rows that changed. */
  private applyExtras(changed: Set<Row>): void {
    this.extrasDirty = false;
    const wantHead: Extra[] = [];
    if (this.hasMore) wantHead.push({ t: 'loading' });
    if (this.loaded && this.hi === this.lo && !this.partial && !this.busy && !this.outgoing.length) wantHead.push({ t: 'empty' });
    // A steer sent while a long reply streams belongs *after* that reply.
    // Otherwise its bubble first appears above the entire unfinished block.
    const wantFoot: Extra[] = [...this.outgoing];
    if (this.partial) {
      const i = this.outgoing.findIndex(m => !this.beforePartial.has(m.id));
      wantFoot.splice(i < 0 ? wantFoot.length : i, 0, this.partial);
    } else if (this.activity) wantFoot.push(this.activity);
    const lastBefore = this.lastVisiblePos();
    const footWas = this.foot.length;
    this.head = this.diffExtras(this.head, wantHead, 0, changed);
    this.foot = this.diffExtras(this.foot, wantFoot, 2, changed);
    if (lastBefore >= 0 && (footWas === 0) !== (this.foot.length === 0)) this.updateSlot(lastBefore);
  }

  private extraKey(x: Extra): string {
    switch (x.t) {
      case 'outgoing': return 'out:' + x.id;
      case 'partial': return 'partial:' + x.kind;
      default: return x.t;
    }
  }

  private diffExtras(have: Row[], want: Extra[], zone: 0 | 2, changed: Set<Row>): Row[] {
    const byKey = new Map(have.map((r) => [this.extraKey(r.extra!), r]));
    const out: Row[] = [];
    for (const x of want) {
      const key = this.extraKey(x);
      let r = byKey.get(key);
      if (r) {
        byKey.delete(key);
        if (!sameExtra(r.extra!, x)) {
          r.extra = x;
          if (r.stream && x.t === 'partial') {
            r.stream.set(x.text);
            if (r.stream.flush()) {
              this.streamParseMs = r.stream.parseMs;
              r.mg = -1;
              changed.add(r);
            }
          } else {
            if (r.el && (x.t === 'activity' || x.t === 'partial')) this.renderActivity(r.el, x);
            else if (r.el) this.rebuild(r);
            r.mg = -1;
            changed.add(r);
          }
        }
      } else {
        r = {
          meta: { k: EXTRA, id: key, est: 24 }, buf: new Uint8Array(0), start: 0, end: 0, h: 24, mg: -1,
          expanded: false, el: null, y: NaN, pos: NaN, zone, extra: x,
        };
        if (x.t === 'partial' && x.kind === 'text') {
          // The text stream keeps its element (and its finished blocks) for its whole life.
          const el = document.createElement('div') as RowEl;
          el.className = 'row md streaming';
          r.stream = new StreamingMarkdown(el);
          r.stream.set(x.text);
          r.stream.flush();
          this.streamParseMs = r.stream.parseMs;
          el._row = r;
          r.el = el;
          r.h = 0;
          this.mounted.add(r);
          this.column.insertBefore(el, this.measurer && this.measurer.parentNode === this.column ? this.measurer : null);
        }
        changed.add(r);
      }
      out.push(r);
    }
    for (const r of byKey.values()) {
      const s = r.stream;
      r.stream = undefined;
      if (s) {
        // Gone: drop its element.
        r.el?.remove();
        if (r.el) r.el._row = undefined;
        r.el = null;
        this.mounted.delete(r);
      } else this.unmount(r);
    }
    return out;
  }

  // ---- per-frame update ---------------------------------------------------------------------------

  /**
   * `desired`: the scroll offset a driver asks for this frame, or null to keep
   * the position (or follow the end, or take a user scroll).
   */
  frame(desired: number | null): FrameStats {
    const st = this.stats;
    const t0 = performance.now();
    // Not laid out (hidden): nothing can be measured; wait for a size.
    if (!this.scroller.clientHeight) {
      this.glideTarget = null;
      this.resized = true;
      st.ms = 0;
      return st;
    }
    st.mounted = 0;
    st.measured = 0;
    st.shift = 0;
    this.expectedMoves.length = 0;
    // Retire the filled animations in the same frame as the collapsed DOM.
    if (this.resized || this.motion?.animations[0]?.playState === 'finished') this.finishMotion();
    if (this.resized) this.applyResize();

    let top = desired ?? this.top;
    let userTop: number | null = null;
    const glideTo = this.glideTarget;
    this.glideTarget = null;
    if (desired == null && this.written >= 0) {
      // A scroll that did not come from us (wheel, scroll bar, keys), or a wheel glide's step.
      let actual = glideTo ?? this.scroller.scrollTop;
      if (Math.abs(actual - this.written) > 0.5) {
        // Another scroll during a glide ends the glide where it shows, plus that scroll's own move.
        if (glideTo === null && this.glide) actual -= this.glide.drop();
        this.finishMotion();
        top = actual;
        userTop = actual;
        // Against the scroller's own end: a taller view (an approval card gone) clamps
        // scrollTop by itself, which is not the reader leaving the end.
        const domMax = Math.max(0, this.scroller.scrollHeight - this.scroller.clientHeight);
        this.follow = Math.min(domMax, this.maxTopWritten) - actual <= AT_BOTTOM;
        this.pinNow = false;
        this.reveal = null;
      }
    }
    top = Math.min(Math.max(0, top), this.maxTop());

    // A disclosure changes the height below the pointer. Following the end
    // during this frame would move its header up by exactly that height.
    const disclosure = !this.reveal && this.toggled.some(r => isQuietKind(r.meta.k));
    if (disclosure) this.follow = false;

    // Anchor: the row at the top of the view, by identity. Rows above a toggled row stay put.
    let anchorIdx = this.rowAt(top);
    for (const r of this.toggled) {
      const i = this.indexOf(r);
      if (i >= 0 && i - 1 < anchorIdx) anchorIdx = Math.max(0, i - 1);
    }
    // Not the loading row: older rows arrive below it, and the reader's place is the first message.
    if (anchorIdx >= 0 && anchorIdx < this.head.length && this.hi > this.lo) anchorIdx = this.head.length;
    let anchor = anchorIdx >= 0 ? this.row(anchorIdx) : null;
    const anchorOff = anchor ? this.topOf(anchor) - top : 0;
    const top0 = top;

    // Structural changes from the worker, and the rows around the items.
    const changed = new Set<Row>();
    if (this.queued.length) this.applyQueued(changed);
    if (this.extrasDirty) this.applyExtras(changed);
    if (anchor && (!this.present(anchor) || anchor.hidden)) anchor = null;
    if (anchor === null && !this.follow && this.total) anchor = this.row(this.rowAt(top));
    const anchorTop = () => (anchor ? this.topOf(anchor) - anchorOff : top);

    // Heights measured off-screen while idle.
    if (this.idleHeights.size) {
      for (const [r, h] of this.idleHeights) {
        if (this.isMeasured(r) || r.el || !this.present(r)) continue;
        r.h = h;
        r.mg = this.wgen;
        this.updateSlot(r.pos);
      }
      this.idleHeights.clear();
    }

    // Requested DOM changes (open / close).
    for (const r of this.dirty) {
      if (r.hidden) continue;
      if (r.el) this.rebuild(r);
      r.mg = -1;
      changed.add(r);
    }
    this.dirty.clear();

    const targetTop = (): number => {
      if (this.reveal && this.present(this.reveal.row)) {
        const r = this.reveal.row;
        if (this.reveal.alignTop) return this.topOf(r) - TOP;
        return this.topOf(r) + r.h / 2 - this.vh / 2;
      }
      if (this.follow) {
        if (userTop !== null) return userTop;
        if (this.pinNow || this.contentHeight() !== this.lastCh || this.vh !== this.lastVh) return this.maxTop();
        return this.top;
      }
      return anchorTop();
    };
    const revealing = !!this.reveal;
    top = Math.min(Math.max(0, targetTop()), this.maxTop());

    // Mount, measure and correct until the visible range plus overscan is laid out.
    for (let pass = 0; pass < 8; pass++) {
      const n = this.total;
      if (!n) break;
      const over = this.vh * this.opts.overscan;
      // A glide also needs the rows from where it shows to where it goes.
      const first = Math.max(0, this.rowAt(top - Math.max(0, this.lag) - over));
      const last = Math.min(n - 1, this.rowAt(top + this.vh + Math.max(0, -this.lag) + over));
      const toMeasure: Row[] = [];
      for (let i = first; i <= last; i++) {
        const r = this.row(i)!;
        if (r.hidden) continue;
        if (!r.el) this.mount(r);
        if (!this.isMeasured(r) || (changed.has(r) && pass === 0)) toMeasure.push(r);
      }
      if (pass === 0) {
        for (const r of changed) {
          if (!this.present(r) || toMeasure.includes(r)) continue;
          if (r.el || this.isFixed(r)) toMeasure.push(r);
        }
      }
      if (!toMeasure.length) break;
      for (const r of toMeasure) {
        const fixed = this.isFixed(r);
        // One layout for the batch.
        const hNew = fixed ? this.lineH : this.opts.fault === 'measure' ? r.h : r.el!.getBoundingClientRect().height;
        if (!fixed) r.mg = this.wgen;
        st.measured++;
        const wasChanged = changed.has(r);
        if (hNew === r.h && !wasChanged) continue;
        const before = r.h;
        r.h = hNew;
        const d = r.zone === 1 ? this.updateSlot(r.pos) : hNew - before;
        if (wasChanged && d) this.expectedMoves.push({ i: this.indexOf(r), d });
      }
      if (this.opts.fault !== 'anchor') top = Math.min(Math.max(0, targetTop()), this.maxTop());
    }
    if (!this.follow && !revealing && top !== top0) {
      // Content above the anchor changed size: the view moved with it.
      st.shift += top - top0;
      this.onShift?.(top - top0);
    }
    top = Math.min(Math.max(0, top), this.maxTop());
    this.reveal = null;
    this.pinNow = false;

    // Unmount rows far away (keeping a row holding the selection).
    const keep = this.vh * this.opts.keep;
    const kFirst = this.rowAt(top - Math.max(0, this.lag) - keep);
    const kLast = this.rowAt(top + this.vh + Math.max(0, -this.lag) + keep);
    for (const r of this.mounted) {
      if (!this.present(r) || r.hidden) {
        this.unmount(r);
        continue;
      }
      if (r.stream) continue;
      const i = this.indexOf(r);
      if ((i < kFirst || i > kLast) && !this.holdsSelection(r)) this.unmount(r);
    }

    // Writes: content height, row positions, scroll offset.
    const ch = this.contentHeight();
    // Short tails with pending history grow upwards. Keep their last row
    // at the same screen position when the first older page arrives.
    const inset = this.hasMore && ch < this.vh ? this.vh - ch + 'px' : '';
    if (this.column.style.marginTop !== inset) this.column.style.marginTop = inset;
    if (ch !== this.lastCh) {
      this.column.style.height = ch + 'px';
      this.lastCh = ch;
    }
    this.lastVh = this.vh;
    for (const r of this.mounted) {
      const y = this.topOf(r);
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
    this.animateDisclosure();
    this.toggled.length = 0;
    const atBottom = this.maxTopWritten - top <= AT_BOTTOM;
    if (disclosure && this.maxTopWritten - top <= 1) this.follow = true;
    if (atBottom !== this.atBottomShown) {
      this.atBottomShown = atBottom;
      this.onAtBottom?.(atBottom);
    }
    // Older pages: within a viewport of the top, not while at the bottom unless everything fits.
    if (this.hasMore && this.hi > this.lo && top < this.vh && (!atBottom || ch <= this.vh)) this.onNearTop?.();
    if (this.itemsChanged) {
      this.itemsChanged = false;
      this.onItemsChanged?.();
    }
    this.onViewport?.();
    st.ms = performance.now() - t0;
    return st;
  }

  /**
   * A wheel glide's step (glide.ts): scrolls to `to` now, as a user scroll
   * does (following the end, anchoring, older pages), with the rows from the
   * shown position `from` to `to` mounted and measured. Returns where the
   * content shown at `from` is now relative to the new offset (`top` minus
   * its position): the distance the glide has left to draw.
   */
  wheelTo(to: number, from: number): number {
    const i = this.rowAt(from);
    const r = i >= 0 ? this.row(i) : null;
    const off = r ? from - this.topOf(r) : 0;
    this.lag = to - from;
    this.glideTarget = to;
    this.frame(null);
    const shown = r && this.present(r) && !r.hidden ? this.topOf(r) + off : from;
    this.lag = this.top - shown;
    return this.lag;
  }

  /** A glide's animation started (glide.ts): `lag` left to draw, heading down (1) or up (-1). */
  glideStarted(g: GlideLink, lag: number, heading: -1 | 1): void {
    this.glide = g;
    this.lag = lag;
    this.heading = heading;
  }

  /** The glide ended or was dropped: the usual mounted range again. */
  glideEnded(): void {
    const was = this.glide !== null || this.lag !== 0;
    this.glide = null;
    this.lag = 0;
    this.heading = 0;
    if (was) this.request();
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
    if (this.hi === this.lo) return 0;
    if (!this.measurer) {
      this.measurer = document.createElement('div');
      this.measurer.className = 'measurer';
      this.column.appendChild(this.measurer);
    }
    const h = this.head.length;
    const centerPos = Math.min(this.hi - 1, Math.max(this.lo, this.lo + this.rowAt(this.top) - h));
    const upEnd = Math.max(this.lo, this.lo + this.rowAt(this.top - this.opts.premeasureRange) - h);
    const downEnd = Math.min(this.hi - 1, this.lo + this.rowAt(this.top + this.vh + this.opts.premeasureRange) - h);
    const picks: Row[] = [];
    let up = centerPos;
    let down = centerPos + 1;
    // Nearest first, both ways; during a glide two rows ahead for each behind.
    const order = this.heading > 0 ? 'ddu' : this.heading < 0 ? 'uud' : 'ud';
    while ((up >= upEnd || down <= downEnd) && picks.length < 64) {
      for (const way of order) {
        const p = way === 'u' ? up-- : down++;
        if (p < upEnd || p > downEnd || p < this.lo || p >= this.hi) continue;
        const r = this.itemAt(p)!;
        if (!r.hidden && !this.isMeasured(r) && !r.el && !this.idleHeights.has(r)) picks.push(r);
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
      // Width-dependent rows keep their old height as the estimate and are
      // measured again when they come near the view: one counter, not a walk over the rows.
      this.wgen++;
      this.idleHeights.clear();
    }
  }

  /** Removes all rows (another session is shown). */
  clear(): void {
    this.finishMotion(false);
    this.glide?.drop();
    this.glideTarget = null;
    for (const r of [...this.mounted]) {
      r.stream = undefined;
      this.unmount(r);
    }
    this.mounted.clear();
    this.slots = [];
    this.lo = this.hi = 0;
    this.tree.reset(0, 0);
    this.slotBase = this.tree.base;
    this.head = [];
    this.foot = [];
    this.ids.clear();
    this.expansion.clear();
    this.partial = null;
    this.activity = null;
    this.outgoing = [];
    this.busy = false;
    this.column.classList.remove('busy');
    this.loaded = false;
    this.queued.length = 0;
    this.idleHeights.clear();
    this.dirty.clear();
    this.toggled.length = 0;
    this.hasMore = false;
    this.follow = true;
    this.pinNow = true;
    this.reveal = null;
    this.marks = { query: '', matches: new Set(), selected: null };
    this.flashId = null;
    this.top = 0;
    this.written = -1;
    this.lastCh = -1;
    this.extrasDirty = true;
    closeImageViewer();
    this.request();
  }
}

function sameExtra(a: Extra, b: Extra): boolean {
  if (a.t !== b.t) return false;
  switch (a.t) {
    case 'outgoing': {
      const o = b as typeof a;
      return a.text === o.text && a.sent === o.sent && a.images === o.images;
    }
    case 'partial': {
      const o = b as typeof a;
      return a.text === o.text && a.name === o.name && a.size === o.size;
    }
    case 'activity': {
      const o = b as typeof a;
      return a.text === o.text && a.waiting === o.waiting;
    }
    default:
      return true;
  }
}

export { ST, toolLineHtml };
