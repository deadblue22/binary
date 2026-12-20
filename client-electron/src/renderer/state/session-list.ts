// The session list model behind the sidebar, kept incrementally.
//
// Layout follows the Swift sidebar's defaults (Stores/SidebarModel.swift,
// SidebarBuilder.build with filter Recent, sort by recent activity, grouping
// by groups): a "Pinned" section and one section per group (tag), both
// merged across servers, then one section per server with its ungrouped
// sessions, ending in "N older hidden · Show more". Sessions started from
// another session nest under it (folded by default). A search query turns
// each server's section into a flat list of matches.
//
// Cost: a session update re-places that one session (binary search and an
// array splice in its section's sorted list), plus its children when its
// visibility changes. Time-driven changes (a row leaving "just now", a
// session leaving the 3-day Recent window) come from a timer heap, one
// session at a time. Nothing per update or per frame walks every session;
// only mode changes (query, show older, server order) rebuild.

import type { Layout, Summary } from '../../shared/wire.ts';
import { JUST_NOW_S } from '../ui/format.ts';
import { isOpenTitle } from '../ui/title-status.ts';
import { shownState, status } from '../ui/status.ts';

export const RECENT_WINDOW_MS = 3 * 86400_000;
const MAX_DEPTH = 4;

export interface Node {
  key: string;
  server: string;
  s: Summary;
  /** Section holding this node as a root row, if it is one. */
  section: Section | null;
  /** Sort key it was inserted with. */
  jn: boolean;
  at: number;
  /** Shown in the list (a root, or nested under a shown ancestor). */
  shown: boolean;
  /** Counted in its server's "older hidden". */
  older: boolean;
  /** Changes whenever what its row shows may change. */
  version: number;
  justNowSince?: { since: number; seen: number };
  /** When its pending timer fires (0: none). */
  timer: number;
}

export interface Section {
  key: string;
  kind: 'pinned' | 'group' | 'server';
  title: string;
  server?: string;
  roots: Node[];
  collapsed: boolean;
  version: number;
}

export type ListRow =
  | { t: 'header'; section: Section; count: number }
  | { t: 'session'; node: Node; depth: number; section: Section; children: number; childPending: number; expanded: boolean }
  | { t: 'older'; server: string; count: number; showing: boolean }
  | { t: 'empty'; server: string; text: 'recent' | 'matches' | 'none' };

export interface ServerEntry {
  id: string;
  name: string;
  online: boolean;
  nodes: Map<string, Node>;
  pinned: Set<string>;
  archived: Set<string>;
  groupOrder: string[];
  groupOrderAt: number;
  older: number;
  showingOlder: boolean;
  /** Sum of pending approvals, and sessions busy (shown running, waiting or elsewhere): for the server header. */
  pending: number;
  busy: number;
  /** Sessions by parent id. */
  children: Map<string, Set<Node>>;
}

const keyOf = (server: string, id: string) => server + '\n' + id;
const groupOf = (s: Summary) => (s.tag ?? '').trim() || undefined;

function cmp(a: Node, b: Node): number {
  if (a.jn !== b.jn) return a.jn ? -1 : 1;
  if (a.at !== b.at) return b.at - a.at;
  if (a.s.id !== b.s.id) return a.s.id < b.s.id ? -1 : 1;
  return a.server < b.server ? -1 : a.server > b.server ? 1 : 0;
}

/** Index where `n` (with its current key) is or would go. */
function lowerBound(list: Node[], n: Node): number {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (cmp(list[mid], n) < 0) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** A min-heap of times at which a session's placement may change by itself. */
class TimerHeap {
  private a: { t: number; node: Node }[] = [];
  push(t: number, node: Node): void {
    const a = this.a;
    a.push({ t, node });
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (a[p].t <= a[i].t) break;
      [a[p], a[i]] = [a[i], a[p]];
      i = p;
    }
  }
  peek(): number {
    return this.a.length ? this.a[0].t : Infinity;
  }
  pop(): Node | undefined {
    const a = this.a;
    if (!a.length) return undefined;
    const top = a[0];
    const last = a.pop()!;
    if (a.length) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < a.length && a[l].t < a[m].t) m = l;
        if (r < a.length && a[r].t < a[m].t) m = r;
        if (m === i) break;
        [a[m], a[i]] = [a[i], a[m]];
        i = m;
      }
    }
    return top.node;
  }
  clear(): void {
    this.a = [];
  }
  get size(): number {
    return this.a.length;
  }
}

export class SessionListModel {
  servers: ServerEntry[] = [];
  private byId = new Map<string, ServerEntry>();
  private sections = new Map<string, Section>();
  /** Sections in display order. */
  order: Section[] = [];
  private orderDirty = true;
  query = '';
  private q = '';
  /** Expanded parents, by node key. */
  expanded = new Set<string>();
  collapsedSections = new Set<string>();
  private timers = new TimerHeap();
  /** Bumped on any change; views compare it to skip work. */
  version = 0;
  now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  // ---- servers ------------------------------------------------------------------

  setServers(list: { id: string; name: string }[]): void {
    const next: ServerEntry[] = [];
    for (const { id, name } of list) {
      let e = this.byId.get(id);
      if (!e) {
        e = { id, name, online: false, nodes: new Map(), pinned: new Set(), archived: new Set(), groupOrder: [], groupOrderAt: 0, older: 0, showingOlder: false, pending: 0, busy: 0, children: new Map() };
        this.byId.set(id, e);
      }
      e.name = name;
      next.push(e);
    }
    for (const [id, e] of this.byId) if (!next.includes(e)) {
      for (const n of e.nodes.values()) this.unplace(n);
      this.byId.delete(id);
      this.sections.delete('server:' + id);
    }
    this.servers = next;
    for (const e of next) this.section('server:' + e.id, 'server', e.name, e.id).title = e.name;
    this.orderDirty = true;
    this.version++;
  }

  setOnline(server: string, online: boolean): void {
    const e = this.byId.get(server);
    if (!e || e.online === online) return;
    e.online = online;
    const sec = this.sections.get('server:' + server);
    if (sec) sec.version++;
    this.version++;
  }

  server(id: string): ServerEntry | undefined {
    return this.byId.get(id);
  }

  // ---- sessions -----------------------------------------------------------------

  /** A full list for a server (on connect). O(n log n), once per connection. */
  setSessions(server: string, list: Summary[]): void {
    const e = this.byId.get(server);
    if (!e) return;
    const seen = new Set<string>();
    for (const s of list) {
      seen.add(s.id);
      this.upsert(server, s, false);
    }
    for (const id of [...e.nodes.keys()]) if (!seen.has(id)) this.remove(server, id);
    this.version++;
  }

  /** One session changed (a `session` event). */
  upsert(server: string, s: Summary, bump = true): void {
    const e = this.byId.get(server);
    if (!e) return;
    let n = e.nodes.get(s.id);
    const fresh = !n;
    if (n) this.tally(e, n.s, -1);
    this.tally(e, s, 1);
    const oldParent = n?.s.parentId;
    const oldGroup = n ? groupOf(n.s) : undefined;
    if (!n) {
      n = { key: keyOf(server, s.id), server, s, section: null, jn: false, at: 0, shown: false, older: false, version: 0, timer: 0 };
      e.nodes.set(s.id, n);
    } else {
      n.s = s;
    }
    n.version++;
    const parent = s.parentId && s.parentId !== s.id ? s.parentId : undefined;
    if (fresh || oldParent !== s.parentId) {
      if (oldParent) e.children.get(oldParent)?.delete(n);
      if (parent) {
        let set = e.children.get(parent);
        if (!set) e.children.set(parent, (set = new Set()));
        set.add(n);
      }
    }
    this.place(n);
    // Children in another group than their parent stand on their own.
    if (!fresh && oldGroup !== groupOf(s)) for (const c of e.children.get(s.id) ?? []) this.place(c);
    // An ancestor row shows this child's count and pending approvals.
    this.touchAncestors(n);
    if (bump) this.version++;
  }

  remove(server: string, id: string): void {
    const e = this.byId.get(server);
    const n = e?.nodes.get(id);
    if (!e || !n) return;
    this.unplace(n);
    this.tally(e, n.s, -1);
    if (n.older) {
      e.older--;
      n.older = false;
    }
    e.nodes.delete(id);
    if (n.s.parentId) e.children.get(n.s.parentId)?.delete(n);
    // Its children may become roots.
    for (const c of e.children.get(id) ?? []) this.place(c);
    this.version++;
  }

  private tally(e: ServerEntry, s: Summary, sign: 1 | -1): void {
    e.pending += sign * s.pending;
    const st = shownState(s);
    if (st === 'running' || st === 'starting' || st === 'waiting' || st === 'external') e.busy += sign;
    const sec = this.sections.get('server:' + e.id);
    if (sec) sec.version++;
  }

  setLayout(server: string, layout: Layout): void {
    const e = this.byId.get(server);
    if (!e) return;
    const changed = new Set<string>();
    const diff = (from: Set<string>, to: string[]) => {
      const next = new Set(to);
      for (const id of from) if (!next.has(id)) changed.add(id);
      for (const id of next) if (!from.has(id)) changed.add(id);
      return next;
    };
    e.pinned = diff(e.pinned, layout.pinned);
    e.archived = diff(e.archived, layout.archived);
    if (layout.at.groupOrder >= e.groupOrderAt) {
      e.groupOrder = layout.groupOrder;
      e.groupOrderAt = layout.at.groupOrder;
      this.orderDirty = true;
    }
    for (const id of changed) {
      const n = e.nodes.get(id);
      if (n) {
        n.version++;
        this.place(n);
      }
    }
    this.version++;
  }

  setQuery(q: string): void {
    if (q === this.query) return;
    this.query = q;
    this.q = q.trim().toLowerCase();
    this.rebuild();
  }

  toggleOlder(server: string): void {
    const e = this.byId.get(server);
    if (!e) return;
    e.showingOlder = !e.showingOlder;
    for (const n of e.nodes.values()) this.place(n);
    this.version++;
  }

  toggleExpanded(n: Node): void {
    if (this.expanded.has(n.key)) this.expanded.delete(n.key);
    else this.expanded.add(n.key);
    n.version++;
    if (n.section) n.section.version++;
    this.version++;
  }

  toggleSection(sec: Section): void {
    sec.collapsed = !sec.collapsed;
    if (sec.collapsed) this.collapsedSections.add(sec.key);
    else this.collapsedSections.delete(sec.key);
    sec.version++;
    this.version++;
  }

  /** Re-places every session (query or mode changes). */
  rebuild(): void {
    for (const sec of this.sections.values()) sec.roots = [];
    this.timers.clear();
    for (const e of this.servers) {
      e.older = 0;
      for (const n of e.nodes.values()) {
        n.section = null;
        n.older = false;
        n.shown = false;
        n.timer = 0;
      }
    }
    for (const e of this.servers) for (const n of e.nodes.values()) this.place(n);
    this.orderDirty = true;
    this.version++;
  }

  /** Applies time-driven changes that are due; returns whether anything changed. */
  tick(): boolean {
    const now = this.now();
    let any = false;
    while (this.timers.peek() <= now) {
      const n = this.timers.pop()!;
      if (this.byId.get(n.server)?.nodes.get(n.s.id) !== n) continue;
      n.timer = 0;
      this.place(n);
      any = true;
    }
    if (any) this.version++;
    return any;
  }

  // ---- placement ------------------------------------------------------------------

  private section(key: string, kind: Section['kind'], title: string, server?: string): Section {
    let sec = this.sections.get(key);
    if (!sec) {
      sec = { key, kind, title, server, roots: [], collapsed: this.collapsedSections.has(key), version: 0 };
      this.sections.set(key, sec);
      this.orderDirty = true;
    }
    return sec;
  }

  private matches(n: Node): boolean {
    const q = this.q;
    const s = n.s;
    const lc = (x?: string) => (x ?? '').toLowerCase();
    return lc(s.title).includes(q) || lc(s.cwd).includes(q) || lc(s.agent ?? 'claude').includes(q) || lc(s.preview).includes(q) ||
      s.id.toLowerCase().startsWith(q) || lc(groupOf(s)).includes(q);
  }

  /** Swift's recency: sessions updated in the last 45 s sort first, by when they first became "just now". */
  private recency(n: Node, now: number): { jn: boolean; at: number } {
    const u = Date.parse(n.s.updatedAt) || 0;
    if (now - u >= JUST_NOW_S * 1000) {
      n.justNowSince = undefined;
      return { jn: false, at: u };
    }
    const e = n.justNowSince;
    if (e && u - e.seen < JUST_NOW_S * 1000) {
      e.seen = Math.max(u, e.seen);
      return { jn: true, at: e.since };
    }
    n.justNowSince = { since: u, seen: u };
    return { jn: true, at: u };
  }

  private isRecent(n: Node, e: ServerEntry, now: number): boolean {
    const s = n.s;
    return e.pinned.has(s.id) || s.live || status(s) !== 'idle' || s.pending > 0 || Date.parse(s.updatedAt) > now - RECENT_WINDOW_MS || isOpenTitle(s.title);
  }

  /** Shown on its own merits (before nesting). */
  private candidate(n: Node, e: ServerEntry, now: number): boolean {
    if (this.q) return this.matches(n);
    if (e.archived.has(n.s.id) && n.s.pending === 0) return false;
    return this.isRecent(n, e, now) || e.showingOlder;
  }

  /** Stands on its own instead of under its parent: pinned, or in another group than the parent. */
  private independent(n: Node, e: ServerEntry): boolean {
    const p = n.s.parentId ? e.nodes.get(n.s.parentId) : undefined;
    if (!p) return false;
    return e.pinned.has(n.s.id) || groupOf(n.s) !== groupOf(p.s);
  }

  private hasShownAncestor(n: Node, e: ServerEntry): boolean {
    if (this.q || this.independent(n, e)) return false;
    const seen = new Set([n.s.id]);
    let cur = n.s.parentId;
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const p = e.nodes.get(cur);
      if (!p) return false;
      if (p.shown) return true;
      cur = p.s.parentId;
    }
    return false;
  }

  private unplace(n: Node): void {
    const sec = n.section;
    if (!sec) return;
    const i = lowerBound(sec.roots, n);
    if (sec.roots[i] === n) sec.roots.splice(i, 1);
    else {
      // The key changed under us (should not happen): fall back to a scan.
      const j = sec.roots.indexOf(n);
      if (j >= 0) sec.roots.splice(j, 1);
    }
    sec.version++;
    n.section = null;
    if (!sec.roots.length && sec.kind !== 'server') this.orderDirty = true;
  }

  private place(n: Node): void {
    const e = this.byId.get(n.server);
    if (!e) return;
    const now = this.now();
    const wasShown = n.shown;
    const cand = this.candidate(n, e, now);
    const older = !this.q && !(e.archived.has(n.s.id) && n.s.pending === 0) && !this.isRecent(n, e, now);
    if (older !== n.older) {
      e.older += older ? 1 : -1;
      n.older = older;
      const sec = this.sections.get('server:' + e.id);
      if (sec) sec.version++;
    }
    n.shown = cand;
    const root = cand && !this.hasShownAncestor(n, e);
    let target: Section | null = null;
    if (root) {
      const g = groupOf(n.s);
      if (this.q) target = this.section('server:' + e.id, 'server', e.name, e.id);
      else if (e.pinned.has(n.s.id)) target = this.section('pinned', 'pinned', 'Pinned');
      else if (g) target = this.section('group:' + g, 'group', g);
      else target = this.section('server:' + e.id, 'server', e.name, e.id);
    }
    const r = this.recency(n, now);
    if (n.section !== target || n.jn !== r.jn || n.at !== r.at) {
      this.unplace(n);
      n.jn = r.jn;
      n.at = r.at;
      if (target) {
        if (!target.roots.length) this.orderDirty = true;
        target.roots.splice(lowerBound(target.roots, n), 0, n);
        target.version++;
        n.section = target;
      }
    } else if (target) target.version++;
    // When it will move by itself: leaving "just now", or leaving the Recent window.
    // One pending timer per session: an earlier one re-places it and schedules the next.
    const u = Date.parse(n.s.updatedAt) || 0;
    const due = r.jn ? u + JUST_NOW_S * 1000 + 1 : !older && u > now - RECENT_WINDOW_MS ? u + RECENT_WINDOW_MS + 1 : 0;
    if (due && (!n.timer || n.timer > due)) {
      n.timer = due;
      this.timers.push(due, n);
    }
    // Its children's nesting depends on whether it is shown.
    if (wasShown !== n.shown) for (const c of e.children.get(n.s.id) ?? []) this.place(c);
  }

  private touchAncestors(n: Node): void {
    const e = this.byId.get(n.server)!;
    let cur = n.s.parentId;
    const seen = new Set<string>([n.s.id]);
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const p = e.nodes.get(cur);
      if (!p) return;
      p.version++;
      if (p.section) p.section.version++;
      cur = p.s.parentId;
    }
  }

  // ---- rows --------------------------------------------------------------------------

  private orderSections(): void {
    if (!this.orderDirty) return;
    this.orderDirty = false;
    const out: Section[] = [];
    if (!this.q) {
      const pinned = this.sections.get('pinned');
      if (pinned?.roots.length) out.push(pinned);
      // Groups: the newest saved order across servers first, then the rest by name.
      let order: string[] = [];
      let at = -1;
      for (const e of this.servers) if (e.groupOrderAt > at) {
        at = e.groupOrderAt;
        order = e.groupOrder;
      }
      const groups = [...this.sections.values()].filter((s) => s.kind === 'group' && s.roots.length);
      const rank = new Map(order.map((g, i) => [g, i]));
      groups.sort((a, b) => {
        const ra = rank.get(a.title) ?? Infinity;
        const rb = rank.get(b.title) ?? Infinity;
        if (ra !== rb) return ra - rb;
        return a.title.localeCompare(b.title, undefined, { numeric: true, sensitivity: 'base' });
      });
      out.push(...groups);
    }
    for (const e of this.servers) out.push(this.section('server:' + e.id, 'server', e.name, e.id));
    this.order = out;
  }

  /** Rows a session's expanded subtree adds below it. */
  private subtree(n: Node, depth: number, out: { node: Node; depth: number }[]): void {
    if (depth > MAX_DEPTH || !this.expanded.has(n.key)) return;
    const e = this.byId.get(n.server)!;
    const kids = [...(e.children.get(n.s.id) ?? [])].filter((c) => !this.independent(c, e) && c.section === null).sort(cmp);
    for (const c of kids) {
      out.push({ node: c, depth });
      this.subtree(c, depth + 1, out);
    }
  }

  private extras(sec: Section): { node: Node; rank: number; rows: { node: Node; depth: number }[] }[] {
    const out: { node: Node; rank: number; rows: { node: Node; depth: number }[] }[] = [];
    if (this.q || sec.collapsed) return out;
    for (const key of this.expanded) {
      const [server, id] = key.split('\n');
      const n = this.byId.get(server)?.nodes.get(id);
      if (!n || n.section !== sec) continue;
      const rows: { node: Node; depth: number }[] = [];
      this.subtree(n, 1, rows);
      if (rows.length) out.push({ node: n, rank: lowerBound(sec.roots, n), rows });
    }
    return out.sort((a, b) => a.rank - b.rank);
  }

  private footer(sec: Section): ListRow[] {
    if (sec.kind !== 'server' || sec.collapsed) return [];
    const e = this.byId.get(sec.server!)!;
    const out: ListRow[] = [];
    if (!this.q && e.older > 0) out.push({ t: 'older', server: e.id, count: e.older, showing: e.showingOlder });
    if (e.online && !sec.roots.length && (e.older === 0 || e.showingOlder)) out.push({ t: 'empty', server: e.id, text: this.q ? 'matches' : 'recent' });
    return out;
  }

  private sectionCount(sec: Section, extras: ReturnType<SessionListModel['extras']>): number {
    if (sec.collapsed) return 1;
    let n = 1 + sec.roots.length + this.footer(sec).length;
    for (const x of extras) n += x.rows.length;
    return n;
  }

  /** Number of rows. O(sections + expanded parents). */
  count(): number {
    this.orderSections();
    let n = 0;
    for (const sec of this.order) n += this.sectionCount(sec, this.extras(sec));
    return n;
  }

  /** Rows [from, to). O(sections + expanded parents + log n + rows returned). */
  rows(from: number, to: number): ListRow[] {
    this.orderSections();
    const out: ListRow[] = [];
    let base = 0;
    for (const sec of this.order) {
      if (base >= to) break;
      const extras = this.extras(sec);
      const size = this.sectionCount(sec, extras);
      if (base + size <= from) {
        base += size;
        continue;
      }
      const footer = this.footer(sec);
      for (let i = Math.max(from, base); i < Math.min(to, base + size); i++) {
        const k = i - base;
        if (k === 0) {
          out.push({ t: 'header', section: sec, count: sec.roots.length });
          continue;
        }
        // Body index b: roots interleaved with expanded subtrees.
        let b = k - 1;
        let row: ListRow | undefined;
        for (const x of extras) {
          if (b <= x.rank) break;
          if (b <= x.rank + x.rows.length) {
            const sub = x.rows[b - x.rank - 1];
            row = this.sessionRow(sub.node, sub.depth, sec);
            break;
          }
          b -= x.rows.length;
        }
        if (!row) {
          if (b < sec.roots.length) row = this.sessionRow(sec.roots[b], 0, sec);
          else row = footer[b - sec.roots.length];
        }
        if (row) out.push(row);
      }
      base += size;
    }
    return out;
  }

  private sessionRow(n: Node, depth: number, sec: Section): ListRow {
    const e = this.byId.get(n.server)!;
    const kids = this.q ? [] : [...(e.children.get(n.s.id) ?? [])].filter((c) => !this.independent(c, e));
    const expanded = this.expanded.has(n.key);
    let childPending = 0;
    if (!expanded) {
      const stack = [...kids];
      const seen = new Set<Node>();
      while (stack.length) {
        const c = stack.pop()!;
        if (seen.has(c)) continue;
        seen.add(c);
        childPending += c.s.pending;
        for (const g of e.children.get(c.s.id) ?? []) stack.push(g);
      }
    }
    return { t: 'session', node: n, depth, section: sec, children: kids.length, childPending, expanded };
  }

  /** The flat index of a session's row, if shown (for scrolling to the selection). */
  indexOf(server: string, id: string): number {
    const n = this.byId.get(server)?.nodes.get(id);
    if (!n || !n.section) return -1;
    this.orderSections();
    let base = 0;
    for (const sec of this.order) {
      const extras = this.extras(sec);
      if (sec === n.section) {
        if (sec.collapsed) return -1;
        const rank = lowerBound(sec.roots, n);
        let before = 0;
        for (const x of extras) if (x.rank < rank) before += x.rows.length;
        return base + 1 + rank + before;
      }
      base += this.sectionCount(sec, extras);
    }
    return -1;
  }
}
