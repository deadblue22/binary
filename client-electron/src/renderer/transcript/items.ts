// binaryd entries -> transcript items, incrementally. Mirrors the Swift
// client's TranscriptBuilder (Stores/SessionController.swift): one row per
// user message, per assistant text / thinking / tool_use block, per system
// and result entry, with each tool_result attached to its tool_use's row.
//
// Unlike the Swift builder, which rebuilds every row on every change, this
// model emits operations: rows appended, a page of older rows prepended,
// a row updated in place (a tool call getting its result) or removed (an
// orphan result row whose call arrived with an older page). Item lookups
// are by Map and binary search, so a live update costs the same in a
// 20,000-row transcript as in a 20-row one.
//
// Every item has a position that never changes: a snapshot numbers its rows
// from 0, appended rows continue upwards and older pages count downwards
// from the first. The view keys its rows by position, so a page of history
// never renumbers the rows already shown.

import type { Block, Entry } from '../../shared/wire.ts';
import { tr } from '../../shared/i18n.ts';

export type Item =
  | { kind: 'user'; id: string; pos: number; text: string; images: (string | null)[]; time?: string }
  | { kind: 'assistant'; id: string; pos: number; text: string; messageId?: string }
  | { kind: 'thinking'; id: string; pos: number; text: string; messageId?: string }
  | { kind: 'tool'; id: string; pos: number; use: Block; result: Block | null; orphan?: boolean; messageId?: string }
  | { kind: 'system'; id: string; pos: number; subtype: string; text: string; isError: boolean; event?: string; outputTaskId?: string }
  | { kind: 'result'; id: string; pos: number; entry: Entry };

export type ItemOp =
  | { op: 'reset'; items: Item[]; hasMore: boolean }
  | { op: 'append'; items: Item[] }
  | { op: 'prepend'; items: Item[]; hasMore: boolean }
  | { op: 'update'; pos: number; item: Item }
  | { op: 'remove'; pos: number };

/** What find (⌘F) looks in besides messages (TranscriptSearch.Options). */
export interface FindOptions {
  tools: boolean;
  thinking: boolean;
}

type ItemDraft = Item extends infer T ? (T extends Item ? Omit<T, 'pos'> : never) : never;

/** Antigravity appends this terminal-only footer to assistant text. */
export function withoutBoardHint(text: string): string {
  return text.replace(/(?:^|(?:\r?\n){2})Run \/swarm board \(default shortcut alt\+s\) to open the live board\.\s*$/, '');
}

export class TranscriptModel {
  private readonly agy: boolean;
  constructor(agy = false) { this.agy = agy; }

  items: Item[] = [];
  hasMore = false;
  /** Oldest loaded entry's seq, for paging. */
  firstSeq = 0;
  private seen = new Set<string>();
  /** tool_use id -> its row. */
  private tools = new Map<string, Item & { kind: 'tool' }>();
  /** tool_use id -> a row showing a result whose call is not loaded (yet). */
  private orphans = new Map<string, Item & { kind: 'tool' }>();
  private nextPos = 0;
  private firstPos = 0;

  /** A snapshot: everything is replaced. */
  reset(entries: Entry[], hasMore: boolean): ItemOp[] {
    this.items = [];
    this.seen.clear();
    this.tools.clear();
    this.orphans.clear();
    this.nextPos = 0;
    this.firstPos = 0;
    this.hasMore = hasMore;
    this.firstSeq = entries[0]?.seq ?? 0;
    const added: Item[] = [];
    this.build(entries, added, () => {}, () => this.nextPos++);
    this.items = added;
    return [{ op: 'reset', items: added, hasMore }];
  }

  /** New entries at the end (live). */
  append(entries: Entry[]): ItemOp[] {
    const ops: ItemOp[] = [];
    const added: Item[] = [];
    const pending = new Set<Item>();
    this.build(
      entries,
      added,
      (item) => {
        if (!pending.has(item)) ops.push({ op: 'update', pos: item.pos, item });
      },
      () => this.nextPos++,
      pending,
    );
    if (!this.items.length && entries.length) this.firstSeq = entries[0].seq;
    if (added.length) {
      for (const it of added) this.items.push(it);
      ops.push({ op: 'append', items: added });
    }
    return ops;
  }

  /** A page of older entries, oldest first. */
  prepend(entries: Entry[], hasMore: boolean): ItemOp[] {
    this.hasMore = hasMore;
    const fresh = entries.filter((e) => !this.seen.has(e.uuid));
    if (fresh.length) this.firstSeq = fresh[0].seq;
    const ops: ItemOp[] = [];
    const page: Item[] = [];
    // Positions below the current first row; assigned in order afterwards.
    const local = new TranscriptModel(this.agy);
    local.build(fresh, page, () => {}, () => 0);
    for (const e of fresh) this.seen.add(e.uuid);
    // Calls in this page whose result is already shown as an orphan row:
    // the result moves onto the call, the orphan row goes.
    for (const it of page) {
      if (it.kind !== 'tool' || it.orphan) continue;
      const tid = it.use.id;
      if (!tid) continue;
      this.tools.set(tid, it);
      const orphan = this.orphans.get(tid);
      if (orphan && !it.result) {
        it.result = orphan.result;
        this.orphans.delete(tid);
        const index = this.indexOf(orphan);
        if (index >= 0) {
          this.items.splice(index, 1);
          ops.push({ op: 'remove', pos: orphan.pos });
        }
      }
    }
    for (const [tid, o] of local.orphans) if (!this.orphans.has(tid)) this.orphans.set(tid, o);
    let pos = this.firstPos - page.length;
    this.firstPos = pos;
    for (const it of page) it.pos = pos++;
    if (page.length) this.items = page.concat(this.items);
    ops.push({ op: 'prepend', items: page, hasMore });
    return ops;
  }

  /**
   * Ids of the rows containing `query` (case-insensitive), newest first, one
   * per row (TranscriptSearch.matches): user and assistant text, thinking and
   * tool calls (name, input as pretty JSON, result) when asked, system rows
   * as subtype + text, result rows' text.
   */
  find(query: string, options: FindOptions): string[] {
    if (!query) return [];
    const q = query.toLowerCase();
    const out: string[] = [];
    for (let i = this.items.length - 1; i >= 0; i--) {
      const it = this.items[i];
      const text = searchText(it, options);
      if (text !== null && text.toLowerCase().includes(q)) out.push(it.id);
    }
    return out;
  }

  /** Index of an item, by binary search on its position (positions only grow downwards). */
  indexOf(item: Item): number {
    let lo = 0;
    let hi = this.items.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const p = this.items[mid].pos;
      if (p === item.pos) return this.items[mid] === item ? mid : -1;
      if (p < item.pos) lo = mid + 1;
      else hi = mid - 1;
    }
    return -1;
  }

  private build(entries: Entry[], out: Item[], updated: (item: Item) => void, pos: () => number, pending?: Set<Item>): void {
    const push = (d: ItemDraft) => {
      const it = { ...d, pos: pos() } as Item;
      out.push(it);
      pending?.add(it);
      return it;
    };
    const attach = (b: Block): boolean => {
      const tid = b.toolUseId;
      if (!tid) return false;
      const call = this.tools.get(tid);
      if (!call) return false;
      call.result = b;
      updated(call);
      return true;
    };
    for (const e of entries) {
      if (this.seen.has(e.uuid)) continue;
      this.seen.add(e.uuid);
      const blocks = e.blocks ?? [];
      switch (e.kind) {
        case 'user': {
          const texts: string[] = [];
          const images: (string | null)[] = [];
          blocks.forEach((b, i) => {
            if (b.type === 'tool_result') {
              if (attach(b)) return;
              const orphan = push({
                kind: 'tool', id: `${e.uuid}-${i}`, use: { type: 'tool_use', name: tr('Tool result') }, result: b, orphan: true,
              }) as Item & { kind: 'tool' };
              if (b.toolUseId) this.orphans.set(b.toolUseId, orphan);
            } else if (b.type === 'image') images.push(b.image ?? null);
            else if (b.text) texts.push(b.text);
          });
          if (texts.length || images.length) push({ kind: 'user', id: e.uuid, text: texts.join('\n\n'), images, time: e.time });
          break;
        }
        case 'assistant':
          blocks.forEach((b, i) => {
            const id = `${e.uuid}-${i}`;
            if (b.type === 'text') {
              const text = this.agy ? withoutBoardHint(b.text ?? '') : b.text ?? '';
              if (text || !this.agy) push({ kind: 'assistant', id, text, messageId: e.messageId });
            } else if (b.type === 'thinking') push({ kind: 'thinking', id, text: b.text ?? '', messageId: e.messageId });
            else if (b.type === 'tool_use') {
              const it = push({ kind: 'tool', id, use: b, result: null, messageId: e.messageId }) as Item & { kind: 'tool' };
              if (b.id) this.tools.set(b.id, it);
            } else if (b.type === 'tool_result') attach(b);
          });
          break;
        case 'system':
          push({ kind: 'system', id: e.uuid, subtype: e.subtype ?? '', text: e.text ?? '', isError: e.isError ?? false, event: e.event, outputTaskId: e.outputTaskId });
          break;
        case 'result':
          push({ kind: 'result', id: e.uuid, entry: e });
          break;
      }
    }
  }
}

/** Keys sorted at every level, two-space indent: the Swift client's `JSONValue.pretty`. */
export function prettyJSON(v: unknown): string {
  const sort = (x: unknown): unknown => {
    if (Array.isArray(x)) return x.map(sort);
    if (x && typeof x === 'object') {
      const o: Record<string, unknown> = {};
      for (const k of Object.keys(x as object).sort()) o[k] = sort((x as Record<string, unknown>)[k]);
      return o;
    }
    return x;
  };
  return v === undefined ? '' : JSON.stringify(sort(v), null, 2);
}

/** The text find looks in for one row, or null when the options leave the row out. */
export function searchText(it: Item, options: FindOptions): string | null {
  switch (it.kind) {
    case 'user':
    case 'assistant':
      return it.text;
    case 'thinking':
      return options.thinking ? it.text : null;
    case 'tool': {
      if (!options.tools) return null;
      const parts: string[] = [];
      if (it.use.name != null) parts.push(it.use.name);
      if (it.use.input !== undefined) parts.push(prettyJSON(it.use.input));
      if (it.result?.text != null) parts.push(it.result.text);
      return parts.join('\n');
    }
    case 'system':
      return it.subtype + '\n' + it.text;
    case 'result':
      return it.entry.text ?? '';
  }
}
