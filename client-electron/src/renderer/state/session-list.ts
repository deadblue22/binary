// The session list model behind the sidebar, kept incrementally
// (Stores/SidebarModel.swift SidebarBuilder, MirrorIndex, ActivityPeriod).
//
// What it lists follows the Swift builder: facet counts, flat lists (search,
// Activity View, Archived), the grouped list (Recent, Follow-up, All) with
// pinned sessions and groups merged across servers, then each server's own
// sessions (one list, or one section per project folder), children nested
// under their parent, mirrors hidden behind the copy that runs, the four
// sorts with the "just now" rule.
//
// Cost. Each session is a node that knows where it is: its root list (a
// sorted array) if it is a root row, its nesting parent, and what it adds to
// its ancestors' counters. A session update re-classifies that node, moves
// it with a binary search and a splice, and walks up its ancestors to fix
// their counters; its descendants are visited only when what they depend on
// changed (the parent's group, folder, visibility). Time-driven moves ("just
// now" ending, the Recent window closing) come from a timer heap, one session
// at a time. The rows of the list are never materialized: display blocks
// (headers, a slice of a root list, footer lines) hold their row counts and
// heights, and a frame asks for the rows of a pixel range, which costs the
// number of blocks plus the rows returned. Query, filter, sort and grouping
// changes rebuild.

import type { SearchResult, SearchSnippet, SubagentInfo, Summary } from '../../shared/wire.ts';
import { JUST_NOW_S } from '../ui/format.ts';
import { isDone as titleIsDone, isOpenTitle, titleStatus } from '../ui/title-status.ts';
import { busyTasks, externalClaude, isUnseen, shownState, status } from '../ui/status.ts';
import { Organizer, standardCompare, type OrgChange, type SessionSort } from './sidebar-organizer.ts';

export const RECENT_WINDOW_MS = 3 * 86400_000;
/** Nesting stops after this many levels under a root row. */
export const MAX_DEPTH = 4;
/** How many recent subagents show before "Show all". */
export const AGENT_PREVIEW = 5;

// ---- SessionActivity (the status filter's states) -------------------------------------

export type Activity = 'running' | 'starting' | 'waiting' | 'error' | 'liveIdle' | 'background' | 'idle' | 'history' | 'interrupted';
export const ACTIVITIES: Activity[] = ['running', 'starting', 'waiting', 'error', 'liveIdle', 'background', 'idle', 'history', 'interrupted'];
/** One click away in the filter bar. */
export const QUICK_ACTIVITIES: Activity[] = ['running', 'liveIdle', 'background', 'waiting'];

/** First match wins: approvals waiting, handoff history, the turn's state, then idle with background work or a live process. */
export function sessionActivity(s: Summary): Activity {
  if (s.pending > 0) return 'waiting';
  if (s.requiresHandoff) return s.agentSource === 'Binary' ? 'interrupted' : 'history';
  switch (shownState(s)) {
    case 'running':
    case 'external':
      return 'running';
    case 'starting':
      return 'starting';
    case 'waiting':
      return 'waiting';
    case 'error':
      return 'error';
    default:
      return busyTasks(s).length ? 'background' : s.live ? 'liveIdle' : 'idle';
  }
}

// ---- project folders ---------------------------------------------------------------------

/** Stands in for every scratch folder (not a real path). */
export const SCRATCH = '<scratch>';
const SCRATCH_ROOTS = ['/tmp', '/private/tmp', '/var/folders', '/private/var/folders'];
const SCRATCH_MARKER = '/Library/Application Support/Claude/scratch-workspaces';

/** Folders under the temp dirs and Claude desktop's scratch workspaces. */
export function isScratch(cwd: string): boolean {
  return SCRATCH_ROOTS.some((r) => cwd === r || cwd.startsWith(r + '/')) || cwd.includes(SCRATCH_MARKER + '/') || cwd.endsWith(SCRATCH_MARKER);
}

/** The project a session's folder belongs to: a worktree counts as its repository's; scratch folders are one project. */
export function projectFolder(cwd: string): string {
  if (isScratch(cwd)) return SCRATCH;
  let f = cwd;
  const i = f.indexOf('/.claude/worktrees/');
  const j = i >= 0 ? i : f.indexOf('/.binary/worktrees/');
  if (j >= 0) f = f.slice(0, j);
  while (f.length > 1 && f.endsWith('/')) f = f.slice(0, -1);
  return f;
}

export const projectDir = (s: Summary) => s.mainDir ?? s.cwd;
export const groupOf = (s: Summary) => (s.tag ?? '').trim() || undefined;
const lastComponent = (p: string) => {
  const t = p.replace(/\/+$/, '');
  if (!t) return p.startsWith('/') ? '/' : '';
  return t.slice(t.lastIndexOf('/') + 1);
};
const parentPath = (p: string) => {
  const t = p.replace(/\/+$/, '');
  const i = t.lastIndexOf('/');
  return i <= 0 ? (t.startsWith('/') ? '/' : '') : t.slice(0, i);
};

/**
 * Section names for project folders listed together: the saved project's
 * name, else the folder's; two unsaved folders with the same name show their
 * parent too ("parent/name"). `noFolder` / `scratch` are the translated labels.
 */
export function projectNames(folders: string[], saved: Record<string, string>, noFolder: string, scratch: string): Map<string, string> {
  const counts = new Map<string, number>();
  for (const f of folders) if (saved[f] === undefined) counts.set(lastComponent(f), (counts.get(lastComponent(f)) ?? 0) + 1);
  const out = new Map<string, string>();
  for (const f of folders) {
    let name = !f ? noFolder : f === SCRATCH ? scratch : saved[f] ?? lastComponent(f);
    if (saved[f] === undefined && (counts.get(name) ?? 0) > 1) {
      const up = lastComponent(parentPath(f));
      if (up && up !== '/') name = up + '/' + name;
    }
    out.set(f, name);
  }
  return out;
}

// ---- other rules ------------------------------------------------------------------------

/** Read-only history imported from another program. */
export const isExternalHistory = (s: Summary) => !!s.requiresHandoff && s.agentSource !== 'Binary';
/** The title leads with a done status; Follow-up leaves these out. */
export const isDoneTitle = (s: Summary) => {
  const st = titleStatus(s.title);
  return !!st && titleIsDone(st);
};
/** The Recent list keeps a session: pinned, live, not idle, waiting, active within the window, or an open `[status]`. */
export function isRecent(s: Summary, pinned: boolean, now: number): boolean {
  return pinned || s.live || status(s) !== 'idle' || s.pending > 0 || Date.parse(s.updatedAt) > now - RECENT_WINDOW_MS || isOpenTitle(s.title);
}
// Match the displayed purple state. Handoff history and actionable approvals stay visible.
const runningElsewhere = (s: Summary) => s.state === 'external' && !s.pending && !s.requiresHandoff && shownState(s) === 'external';
const idleImportedClaude = (s: Summary) => externalClaude(s) && !s.live && !s.pending && !s.queued?.length &&
  !s.requiresHandoff && shownState(s) === 'idle';
const isBusyNode = (s: Summary) => {
  const st = shownState(s);
  return st === 'running' || st === 'starting' || st === 'waiting' || st === 'external';
};
/** The agent's id ("claude" when the server sends none). */
export const providerOf = (s: Summary) => s.agent ?? 'claude';
/** The id the agent itself uses (Codex and Antigravity ids carry a prefix here). */
export function nativeId(s: Summary): string {
  const p = providerOf(s);
  return p !== 'claude' && s.id.startsWith(p + '-') ? s.id.slice(p.length + 1) : s.id;
}
const PROVIDER_NAMES: Record<string, string> = { claude: 'Claude Code', codex: 'Codex', agy: 'Antigravity' };
export const providerName = (id: string) => PROVIDER_NAMES[id] ?? id;

/** Local match: substring of title, folder, agent, preview or group; prefix of the id. */
export function matchesQuery(s: Summary, q: string): boolean {
  const lc = (x?: string) => (x ?? '').toLowerCase();
  return lc(s.title).includes(q) || lc(s.cwd).includes(q) || lc(providerName(providerOf(s))).includes(q) || lc(s.preview).includes(q) ||
    s.id.startsWith(q) || nativeId(s).startsWith(q) || lc(groupOf(s)).includes(q);
}

// ---- content search hits, subagents ----------------------------------------------------------

export type SearchScope = 'all' | 'titles' | 'messages';
export type ContentHit = SearchResult;
export type Snippet = SearchSnippet;
export type { SubagentInfo };

/** Subagents shown under a session: the latest few, unless opened fully. */
export function shownAgents(all: SubagentInfo[], showAll: boolean): SubagentInfo[] {
  return !showAll && all.length > AGENT_PREVIEW + 1 ? all.slice(0, AGENT_PREVIEW) : all;
}

// ---- model types -----------------------------------------------------------------------------

interface Key {
  jn: boolean;
  at: number;
  created: number;
  title: string;
  cwd: string;
  id: string;
  server: string;
}

type Cmp = (a: Key, b: Key) => number;

function cmpRecent(a: Key, b: Key): number {
  if (a.jn !== b.jn) return a.jn ? -1 : 1;
  if (a.at !== b.at) return b.at - a.at;
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  return a.server < b.server ? -1 : a.server > b.server ? 1 : 0;
}

/** The sorts (SidebarBuilder.sorter): total orders, ties broken by recency, then id, then server. */
export function comparator(sort: SessionSort): Cmp {
  switch (sort) {
    case 'updated':
      return cmpRecent;
    case 'created':
      return (a, b) => (a.created !== b.created ? b.created - a.created : cmpRecent(a, b));
    case 'title':
      return (a, b) => standardCompare(a.title, b.title) || cmpRecent(a, b);
    case 'project':
      return (a, b) => standardCompare(a.cwd, b.cwd) || cmpRecent(a, b);
  }
}

export interface Node {
  key: string;
  server: string;
  e: ServerEntry;
  s: Summary;
  /** Effective parent id (parentId, or one recovered from a hidden mirror), as indexed in e.children. */
  pid?: string;
  // Classification.
  inAll: boolean;
  treeOk: boolean;
  cand: boolean;
  olderC: boolean;
  pinned: boolean;
  archived: boolean;
  group?: string;
  folder: string;
  /** A hidden mirror: the server shown instead. */
  target?: string;
  hidden: boolean;
  /** Nesting parent (null: none, or independent of it). */
  np: Node | null;
  /** Whether its children see a shown ancestor through it (as last placed). */
  chain: boolean;
  hit?: ContentHit;
  // Placement.
  list: RootList | null;
  k: Key | null;
  // Aggregates over nested descendants (pending, busy), and direct nested children.
  aggP: number;
  aggB: number;
  kids: number;
  /** What this node adds to `cTo` (its nesting parent). */
  cTo: Node | null;
  cP: number;
  cB: number;
  /** What it adds to its list's busy count while a root there. */
  listB: number;
  // Facet contributions.
  fa: Activity | null;
  fg: string | null;
  /** Changes whenever what its row shows may change. */
  version: number;
  timer: number;
  jns?: { since: number; seen: number };
}

export interface ServerEntry {
  id: string;
  name: string;
  online: boolean;
  os?: string;
  nodes: Map<string, Node>;
  /** Nodes by effective parent id. */
  children: Map<string, Set<Node>>;
  /** Parent links recovered from hidden mirrors on other servers. */
  extraParents: Map<string, string>;
  /** Sessions left out of Recent for age (shown with "Show more"). */
  older: number;
  showingOlder: boolean;
  /** Sums for the header: pending approvals; sessions with a turn running. */
  pending: number;
  busy: number;
  elsewhere: number;
  idleImports: number;
  /** Nodes hidden as mirrors here. */
  mirrors: Set<Node>;
  /** Group names in use here, with counts. */
  groups: Map<string, number>;
  projects: { starred: string[]; names: Record<string, string> };
  subagents: Map<string, { list: SubagentInfo[]; at: string }>;
  supportsSubagents: boolean;
}

export type ListKind = 'pinned' | 'group' | 'project' | 'ungrouped' | 'flat' | 'timeline';

export interface RootList {
  key: string;
  kind: ListKind;
  server?: string;
  folder?: string;
  name?: string;
  roots: Node[];
  version: number;
  /** Sessions with a turn running among its rows and their nested rows. */
  busy: number;
  /** Roots with rows under them (expanded, or with search snippets). */
  extra: Set<Node>;
  segs?: { v: number; epoch: number; segs: Seg[] };
}

export interface TreePos {
  isLast: boolean;
  /** For each ancestor level above, whether a line continues past it. */
  continues: boolean[];
}

export type HeaderKind = 'pinned' | 'group' | 'server' | 'project' | 'other' | 'period' | 'section';
export type Period = 'today' | 'yesterday' | 'week' | 'month' | 'older';

export type ListRow =
  | { t: 'header'; h: HeaderKind; key: string; title: string; collapsed: boolean; list?: RootList; server?: string; folder?: string; period?: Period; others?: RootList[]; indent: number; zone?: string; count: number }
  | { t: 'session'; node: Node; depth: number; pos?: TreePos; kids: number; childPending: number; expanded: boolean; expandable: boolean; zone?: string; tag: boolean; pin: boolean; indent: number }
  | { t: 'subagent'; server: string; session: string; info: SubagentInfo; zone?: string; depth: number; pos: TreePos; parent: Node }
  | { t: 'more'; parent: Node; depth: number; pos: TreePos; text: 'all' | 'latest'; total: number }
  | { t: 'loading'; parent: Node; depth: number; supported: boolean }
  | { t: 'snippet'; node: Node; snippet: Snippet }
  | { t: 'older'; server: string; count: number; showing: boolean }
  | { t: 'mirrors'; server: string; count: number; hosts: string[] }
  | { t: 'empty'; text: EmptyText; zone?: string; indent: number; server?: string };

export type EmptyText = 'matches' | 'recent' | 'none' | 'archived' | 'drop' | 'project';

interface Seg {
  /** Index of the root (in the list) the rows follow. */
  rank: number;
  rows: ListRow[];
  h: number;
}

/** A run of rows: an optional header, a slice of a root list, then footer lines. */
interface Block {
  key: string;
  head: ListRow | null;
  list: RootList | null;
  /** Slice of the list (timeline periods); -1 to = to the end. */
  from: number;
  to: number;
  foot: () => ListRow[];
  zone?: string;
  indent: number;
  tag: boolean;
  pin: boolean;
  // Laid out:
  footRows: ListRow[];
  segs: Seg[];
  body: number;
  bodyH: number;
  n: number;
  h: number;
  i: number;
  y: number;
}

/** Row heights (px), from the text size (theme). Root rows and headers include the 2 px gap between them. */
export interface RowMetrics {
  root: number;
  nested: number;
  agent: number;
  more: number;
  snippet: number;
  line: number;
  server: number;
  group: number;
  period: number;
  gap: number;
}

export const DEFAULT_METRICS: RowMetrics = { root: 32, nested: 26, agent: 26, more: 24, snippet: 24, line: 28, server: 32, group: 36, period: 28, gap: 2 };

/** Metrics for a row-title and row-meta size in px. */
export function rowMetrics(rowTitle: number, rowMeta: number, caption: number, callout: number): RowMetrics {
  const line = (px: number) => Math.ceil(px * 1.25);
  return {
    gap: 2,
    root: Math.max(30, line(rowTitle) + 12) + 2,
    nested: Math.max(26, line(rowTitle) + 8),
    agent: Math.max(26, line(rowTitle) + 8),
    more: Math.max(24, line(rowMeta) + 8),
    snippet: line(rowMeta) + 9,
    line: line(rowMeta) + 12 + 2,
    server: Math.max(20, line(caption) + 8) + 8 + 2,
    group: Math.max(20, line(callout)) + 10 + 4 + 2,
    period: line(caption) + 11 + 2,
  };
}

/** Where a session's row sits: its area and the rows it is nested under (outermost first). */
export interface RowPlace {
  area: { t: 'pinned' } | { t: 'group'; name: string } | { t: 'project'; id: string; other: boolean } | { t: 'server'; foldable: boolean } | { t: 'timeline' };
  ancestors: Node[];
}

export interface SessionRef {
  server: string;
  session: string;
  agent?: string;
}

const keyOf = (server: string, id: string) => server + '\n' + id;

function lowerBound(list: Node[], k: Key, cmp: Cmp): number {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (cmp(list[mid].k!, k) < 0) lo = mid + 1;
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
  pop(): { t: number; node: Node } | undefined {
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
    return top;
  }
  clear(): void {
    this.a = [];
  }
}

/** Start of the local day `offset` days from the one holding `now`. */
function dayStart(now: number, offset: number): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + offset);
  return d.getTime();
}

type Mode = 'grouped' | 'flat' | 'timeline';

export interface ModelOptions {
  now?: () => number;
  /** Sessions that can be read but not driven (SSH, folder gone): mirrors are decided by it. */
  viewOnly?: (server: string, s: Summary) => boolean;
}

export class SessionListModel {
  servers: ServerEntry[] = [];
  private byId = new Map<string, ServerEntry>();
  private lists = new Map<string, RootList>();
  private readonly pinnedView: RootList = { key: 'pinned', kind: 'pinned', roots: [], version: 0, busy: 0, extra: new Set() };
  /** Nodes by session id across servers (mirrors). */
  private ids = new Map<string, Node[]>();
  /** Group names in use on the shown servers. */
  private groupUse = new Map<string, number>();
  readonly org: Organizer;
  now: () => number;
  viewOnly: (server: string, s: Summary) => boolean;
  /** Bumped on any change; views compare it to skip work. */
  version = 0;
  /** Bumped when every row may look different (display options, language). */
  displayVersion = 0;

  // View state (not saved): search, content hits, agent and status filters.
  query = '';
  private q = '';
  searchScope: SearchScope = 'all';
  private expandedHits = new Set<string>();
  private hits: Map<string, Map<string, ContentHit>> | null = null;
  agent: string | null = null;
  /** A temporary view restriction. Every server stays connected and indexed. */
  serverScope: string | null = null;
  activity = new Set<Activity>();
  /** Sessions whose whole subagent list is open (node keys). */
  showAllAgents = new Set<string>();

  activityCounts = new Map<Activity, number>();
  agentCounts = new Map<string, number>();

  private mode: Mode = 'grouped';
  private cmp: Cmp = cmpRecent;
  private timers = new TimerHeap();
  private orderDirty = true;
  private blocks: Block[] = [];
  private laid = -1;
  private totalRows = 0;
  private totalH = 0;
  private metrics: RowMetrics = DEFAULT_METRICS;
  /** Bumped when rows under roots may change for reasons other than their list (expand, subagents, hits). */
  private epoch = 0;
  private placing = new Set<Node>();
  /** Folders that two project sections would both be called by (recomputed with the order). */
  private names = new Map<string, string>();
  /** Labels (translated by the view). */
  labels = { pinned: 'Pinned', other: 'Other Projects', noFolder: 'No Folder', scratch: 'Scratch', ungrouped: 'Ungrouped', projects: 'Projects' };
  /** For Activity View: when the day ranges were last computed. */
  day = 0;

  /** Translated labels for headers the model names. */
  setLabels(l: SessionListModel['labels']): void {
    this.labels = l;
    this.orderDirty = true;
    this.version++;
  }

  constructor(org: Organizer = new Organizer(), opts: ModelOptions = {}) {
    this.org = org;
    this.now = opts.now ?? Date.now;
    this.viewOnly = opts.viewOnly ?? ((_server, s) => !!s.sshHost || s.cwdExists === false);
    this.mode = this.modeNow();
    this.cmp = comparator(this.mode === 'timeline' ? 'updated' : org.sort);
    org.listen((c) => this.onOrg(c));
  }

  // ---- servers -------------------------------------------------------------------------------

  setServers(list: { id: string; name: string; os?: string }[]): void {
    const next: ServerEntry[] = [];
    let changed = list.length !== this.servers.length;
    for (const { id, name, os } of list) {
      let e = this.byId.get(id);
      if (!e) {
        e = { id, name, online: false, os, nodes: new Map(), children: new Map(), extraParents: new Map(), older: 0, showingOlder: false, pending: 0, busy: 0, elsewhere: 0, idleImports: 0, mirrors: new Set(), groups: new Map(), projects: { starred: [], names: {} }, subagents: new Map(), supportsSubagents: true };
        this.byId.set(id, e);
        changed = true;
      }
      if (os !== undefined) e.os = os;
      e.name = name;
      next.push(e);
    }
    let removed = false;
    for (const [id, e] of this.byId) {
      if (next.includes(e)) continue;
      this.byId.delete(id);
      removed = true;
    }
    if (!changed && !removed && next.every((e, i) => this.servers[i] === e)) {
      this.version++;
      return;
    }
    this.servers = next;
    if (this.serverScope && !this.byId.has(this.serverScope)) this.serverScope = null;
    if (removed) this.rebuild();
    else {
      this.orderDirty = true;
      this.version++;
    }
  }

  setOnline(server: string, online: boolean): void {
    const e = this.byId.get(server);
    if (!e || e.online === online) return;
    e.online = online;
    this.remirrorAll();
    this.orderDirty = true;
    this.version++;
  }

  /** The server's OS (from /info): a Mac lists desktop mirrors of Linux sessions. */
  setInfo(server: string, info: { os?: string }): void {
    const e = this.byId.get(server);
    if (!e || e.os === info.os) return;
    e.os = info.os;
    this.remirrorAll();
    this.version++;
  }

  server(id: string): ServerEntry | undefined {
    return this.byId.get(id);
  }

  node(server: string, id: string): Node | undefined {
    return this.byId.get(server)?.nodes.get(id);
  }

  /** Starred folders and saved names of a server's projects (ProjectStore.sidebarProjects). */
  setProjects(server: string, p: { starred: string[]; names: Record<string, string> }): void {
    const e = this.byId.get(server);
    if (!e) return;
    if (JSON.stringify(e.projects) === JSON.stringify(p)) return;
    e.projects = p;
    if (this.org.grouping === 'project') this.rebuild();
  }

  // ---- sessions ------------------------------------------------------------------------------

  /** A full list for a server (on connect). */
  setSessions(server: string, list: Summary[]): void {
    const e = this.byId.get(server);
    if (!e) return;
    if (!e.nodes.size) {
      // First list: add them all, then place them in one pass.
      for (const s of list) this.addNode(e, s);
      for (const n of e.nodes.values()) this.reparent(n);
      this.rebuild();
      return;
    }
    const seen = new Set<string>();
    for (const s of list) {
      seen.add(s.id);
      this.upsert(server, s, false);
    }
    for (const id of [...e.nodes.keys()]) if (!seen.has(id)) this.remove(server, id);
    this.version++;
  }

  private addNode(e: ServerEntry, s: Summary): Node {
    const n: Node = {
      key: keyOf(e.id, s.id), server: e.id, e, s, inAll: false, treeOk: false, cand: false, olderC: false, pinned: false, archived: false, folder: '',
      hidden: false, np: null, chain: false, list: null, k: null, aggP: 0, aggB: 0, kids: 0, cTo: null, cP: 0, cB: 0, listB: 0, fa: null, fg: null, version: 0, timer: 0,
    };
    e.nodes.set(s.id, n);
    let same = this.ids.get(s.id);
    if (!same) this.ids.set(s.id, (same = []));
    same.push(n);
    this.tally(n, 1);
    return n;
  }

  /** One session changed (a `session` event, or a summary from its stream). */
  upsert(server: string, s: Summary, bump = true): void {
    const e = this.byId.get(server);
    if (!e) return;
    let n = e.nodes.get(s.id);
    if (!n) n = this.addNode(e, s);
    else {
      this.tally(n, -1);
      n.s = s;
      this.tally(n, 1);
    }
    n.version++;
    this.reparent(n);
    this.place(n);
    this.remirror(s.id);
    if (bump) this.version++;
  }

  remove(server: string, id: string): void {
    const e = this.byId.get(server);
    const n = e?.nodes.get(id);
    if (!e || !n) return;
    this.withdraw(n);
    this.unfacet(n);
    this.unplace(n);
    if (n.olderC) e.older--;
    n.olderC = false;
    this.tally(n, -1);
    if (n.hidden) e.mirrors.delete(n);
    e.nodes.delete(id);
    if (n.pid) e.children.get(n.pid)?.delete(n);
    const same = this.ids.get(id);
    if (same) {
      const i = same.indexOf(n);
      if (i >= 0) same.splice(i, 1);
      if (!same.length) this.ids.delete(id);
    }
    // Its children stand on their own now.
    for (const c of [...(e.children.get(id) ?? [])]) this.place(c);
    this.remirror(id);
    this.version++;
  }

  /** Something outside the summary changed (its folder found missing): re-place it. */
  touch(server: string, id: string): void {
    const n = this.node(server, id);
    if (!n) return;
    n.version++;
    this.place(n);
    this.remirror(id);
    this.version++;
  }

  /** Header sums and group names in use. */
  private tally(n: Node, sign: 1 | -1): void {
    const e = n.e;
    e.pending += sign * n.s.pending;
    if (isBusyNode(n.s)) e.busy += sign;
    if (runningElsewhere(n.s)) e.elsewhere += sign;
    else if (idleImportedClaude(n.s)) e.idleImports += sign;
    const g = groupOf(n.s);
    if (g) {
      const c = (e.groups.get(g) ?? 0) + sign;
      if (c > 0) e.groups.set(g, c);
      else e.groups.delete(g);
      const u = (this.groupUse.get(g) ?? 0) + sign;
      if (u > 0) this.groupUse.set(g, u);
      else this.groupUse.delete(g);
      if (u === 0 || (sign === 1 && u === 1)) this.orderDirty = true;
    }
  }

  /** Group names in use on the listed servers. */
  groupsInUse(): string[] {
    return [...this.groupUse.keys()];
  }

  /** Keeps e.children in step with the node's effective parent. */
  private reparent(n: Node): void {
    const e = n.e;
    const pid = n.s.parentId ?? e.extraParents.get(n.s.id);
    const next = pid && pid !== n.s.id ? pid : undefined;
    if (next === n.pid) return;
    if (n.pid) e.children.get(n.pid)?.delete(n);
    n.pid = next;
    if (next) {
      let set = e.children.get(next);
      if (!set) e.children.set(next, (set = new Set()));
      set.add(n);
    }
  }

  // ---- view filters (rebuild) ---------------------------------------------------------------

  setQuery(q: string): void {
    if (q === this.query) return;
    this.query = q;
    const t = q.trim().toLowerCase();
    if (t !== this.q) {
      // Hits belong to the query they were found for.
      this.q = t;
      this.expandedHits.clear();
      if (!t) this.searchScope = 'all';
      this.hits = null;
      this.rebuild();
    }
  }

  setSearchScope(scope: SearchScope): void {
    if (scope === this.searchScope) return;
    this.searchScope = scope;
    this.rebuild();
  }

  toggleMatches(n: Node): void {
    if (this.expandedHits.has(n.key)) this.expandedHits.delete(n.key);
    else this.expandedHits.add(n.key);
    this.touchUp(n);
    this.version++;
  }

  /** Content search hits for the current query (null: none). */
  setHits(hits: Map<string, Map<string, ContentHit>> | null): void {
    if (hits === this.hits) return;
    this.hits = hits;
    if (this.q) this.rebuild();
  }

  setServerScope(server: string | null): void {
    if (server === this.serverScope || (server && !this.byId.has(server))) return;
    this.serverScope = server;
    this.rebuild();
  }

  setAgent(agent: string | null): void {
    if (agent === this.agent) return;
    this.agent = agent;
    this.rebuild();
  }

  setActivity(set: Iterable<Activity>): void {
    const next = new Set(set);
    if (next.size === this.activity.size && [...next].every((x) => this.activity.has(x))) return;
    this.activity = next;
    this.rebuild();
  }

  /** "Show more" / "Show less" under a server's Recent list (not saved). */
  setShowingOlder(server: string, on: boolean): void {
    const e = this.byId.get(server);
    if (!e || e.showingOlder === on) return;
    e.showingOlder = on;
    for (const n of e.nodes.values()) if (n.olderC) this.place(n);
    this.version++;
  }

  setMetrics(m: RowMetrics): void {
    if (JSON.stringify(m) === JSON.stringify(this.metrics)) return;
    this.metrics = m;
    this.epoch++;
    this.version++;
  }

  get rowMetrics(): RowMetrics {
    return this.metrics;
  }

  /** A subagent list arrived (or failed: `supported` false when the server has no such API). */
  setSubagents(server: string, id: string, list: SubagentInfo[] | null, at: string, supported = true): void {
    const e = this.byId.get(server);
    if (!e) return;
    if (!supported) e.supportsSubagents = false;
    e.subagents.set(id, { list: list ?? e.subagents.get(id)?.list ?? [], at });
    const n = e.nodes.get(id);
    if (n) n.version++;
    this.epoch++;
    this.version++;
  }

  subagents(server: string, id: string): SubagentInfo[] | undefined {
    return this.byId.get(server)?.subagents.get(id)?.list;
  }

  setShowAllAgents(n: Node, on: boolean): void {
    if (on === this.showAllAgents.has(n.key)) return;
    if (on) this.showAllAgents.add(n.key);
    else this.showAllAgents.delete(n.key);
    n.version++;
    this.epoch++;
    this.version++;
  }

  /** Whether the list shows flat (search, Activity View, Archived), so it never nests. */
  get flat(): boolean {
    return this.mode !== 'grouped';
  }

  get timeline(): boolean {
    return this.mode === 'timeline';
  }

  /** An agent or status filter narrows the list. */
  get filtered(): boolean {
    return !!this.agent || this.activity.size > 0;
  }

  get searching(): boolean {
    return !!this.q;
  }

  private modeNow(): Mode {
    if (this.org.activityView) return 'timeline';
    if (this.q || this.org.filter === 'archived') return 'flat';
    return 'grouped';
  }

  private onOrg(c: OrgChange): void {
    switch (c.t) {
      case 'ids': {
        const e = this.byId.get(c.server);
        if (!e) return;
        for (const id of c.ids) {
          const n = e.nodes.get(id);
          if (n) {
            n.version++;
            this.place(n);
          }
        }
        break;
      }
      case 'expanded': {
        const n = this.node(c.server, c.id);
        if (n) {
          n.version++;
          this.syncExtra(n);
          this.touchUp(n);
        }
        this.epoch++;
        break;
      }
      case 'folds':
      case 'order':
        this.orderDirty = true;
        break;
      case 'config':
        this.rebuild();
        return;
      case 'display':
        this.displayVersion++;
        break;
    }
    this.version++;
  }

  /** Re-places every session (query, filter, sort or grouping changes). */
  rebuild(): void {
    this.mode = this.modeNow();
    // Activity View is by recency whatever the sort (SidebarBuilder.timeline uses sorter(.updated)); its day ranges rely on it.
    this.cmp = comparator(this.mode === 'timeline' ? 'updated' : this.org.sort);
    this.lists.clear();
    this.timers.clear();
    this.activityCounts.clear();
    this.agentCounts.clear();
    this.remirrorAll(false);
    const all: Node[] = [];
    for (const e of this.servers) {
      e.older = 0;
      for (const n of e.nodes.values()) {
        n.list = null;
        n.k = null;
        n.np = null;
        n.cTo = null;
        n.cP = n.cB = n.aggP = n.aggB = n.kids = n.listB = 0;
        n.fa = n.fg = null;
        n.olderC = false;
        n.timer = 0;
        n.inAll = n.treeOk = n.cand = false;
        n.version++;
        all.push(n);
      }
    }
    const now = this.now();
    // Classify everything first, so nesting sees every parent's own state.
    for (const n of all) this.classify(n, now);
    for (const n of all) this.nest(n);
    for (const n of all) {
      n.chain = this.chainOut(n);
      this.facet(n);
      if (n.olderC) n.e.older++;
      const target = this.targetOf(n);
      n.k = this.keyFor(n, now);
      if (target) {
        target.roots.push(n);
        n.list = target;
        // Nested rows' busy counts arrive with the contributions below.
        n.listB = isBusyNode(n.s) ? 1 : 0;
        target.busy += n.listB;
        this.syncExtra(n);
      }
      this.schedule(n, now);
    }
    for (const L of this.lists.values()) L.roots.sort((a, b) => this.cmp(a.k!, b.k!));
    for (const n of all) this.contribute(n);
    this.epoch++;
    this.orderDirty = true;
    this.version++;
  }

  /** Applies time-driven changes that are due; returns whether anything changed. */
  tick(): boolean {
    const now = this.now();
    let any = false;
    while (this.timers.peek() <= now) {
      const { t, node: n } = this.timers.pop()!;
      if (n.timer !== t || this.byId.get(n.server)?.nodes.get(n.s.id) !== n) continue;
      n.timer = 0;
      n.version++;
      this.place(n);
      any = true;
    }
    // Activity View: the day ranges move at midnight.
    if (this.mode === 'timeline' && dayStart(now, 0) !== this.day) any = true;
    if (any) this.version++;
    return any;
  }

  // ---- classification and placement ----------------------------------------------------------

  private classify(n: Node, now: number): void {
    const s = n.s;
    const e = n.e;
    const org = this.org;
    const lay = org.layout(e.id);
    n.pinned = lay.pinned.has(s.id);
    n.archived = lay.archived.has(s.id);
    n.group = groupOf(s);
    n.folder = projectFolder(projectDir(s));
    n.hidden = !!n.target && !org.showMirrors;
    const hit = this.q && this.searchScope !== 'titles' ? this.hits?.get(e.id)?.get(s.id) : undefined;
    n.hit = hit;
    const act = sessionActivity(s);
    const agent = providerOf(s);
    const matches = !this.q || !!hit || (this.searchScope === 'titles' ? s.title.toLowerCase().includes(this.q)
      : this.searchScope === 'all' && matchesQuery(s, this.q));
    const base = (!this.serverScope || e.id === this.serverScope) && !n.hidden && matches &&
      !(org.hideExternalHistory && isExternalHistory(s)) && !(org.hideRunningElsewhere && (runningElsewhere(s) || idleImportedClaude(s))) &&
      !(org.activityView && !this.q && !this.activity.size && n.archived);
    const agentOk = !this.agent || agent === this.agent;
    const stateOk = !this.activity.size || this.activity.has(act);
    n.fa = base && agentOk ? act : null;
    n.fg = base && stateOk ? agent : null;
    n.inAll = base && agentOk && stateOk;
    if (this.mode !== 'grouped') {
      n.treeOk = n.inAll;
      n.cand = this.mode === 'flat' && !this.q ? n.inAll && n.archived : n.inAll;
      n.olderC = false;
      return;
    }
    const followUp = org.filter === 'followUp';
    const dropped = followUp && isDoneTitle(s) && !(org.keepUnseenInFollowUp && isUnseen(s));
    // Archived sessions come back while they wait for an approval; that goes for nested ones too.
    n.treeOk = n.inAll && !(n.archived && s.pending === 0) && !dropped;
    const everything = org.filter === 'all' || this.activity.size > 0;
    const recent = isRecent(s, n.pinned, now);
    n.olderC = n.treeOk && !everything && !recent;
    n.cand = n.treeOk && (everything || recent || e.showingOlder);
  }

  /** The nesting parent: the parent listed too, unless this one stands on its own. */
  private nest(n: Node): void {
    n.np = null;
    if (this.mode !== 'grouped' || !n.inAll || !n.pid) return;
    const p = n.e.nodes.get(n.pid);
    if (!p || p === n || !p.inAll) return;
    // Pinned, in another group, or (by project) in another project folder: on its own.
    if (n.pinned || n.group !== p.group || (this.org.grouping === 'project' && !n.group && n.folder !== p.folder)) return;
    // Ancestor walks stop on cycles: the link that would close one is dropped.
    let a: Node | null = p;
    for (let i = 0; a && i < 256; i++, a = a.np) if (a === n) return;
    n.np = p;
  }

  /** A shown ancestor holds this row (nested), as long as every node between is shown in trees. */
  private hasShownAncestor(n: Node): boolean {
    let a = n.np;
    for (let i = 0; a && i < 256; i++, a = a.np) {
      if (!a.treeOk) return false;
      if (a.cand) return true;
    }
    return false;
  }

  /** Whether the node's children see a shown ancestor through it. */
  private chainOut(n: Node): boolean {
    return n.inAll && n.treeOk && (n.cand || this.hasShownAncestor(n));
  }

  private isRoot(n: Node): boolean {
    return n.cand && (this.mode !== 'grouped' || !this.hasShownAncestor(n));
  }

  private list(key: string, kind: ListKind, extra: Partial<RootList> = {}): RootList {
    let L = this.lists.get(key);
    if (!L) {
      L = { key, kind, roots: [], version: 0, busy: 0, extra: new Set(), ...extra };
      this.lists.set(key, L);
      this.orderDirty = true;
    }
    return L;
  }

  private targetOf(n: Node): RootList | null {
    if (!this.isRoot(n)) return null;
    const e = n.e;
    if (this.mode === 'timeline') return this.list('timeline', 'timeline');
    if (this.mode === 'flat') return this.list('f:' + e.id, 'flat', { server: e.id });
    if (n.group) return this.list('g:' + n.group, 'group', { name: n.group });
    if (n.pinned) return this.list('pinned', 'pinned');
    if (this.org.grouping === 'project') return this.list(`p:${e.id}|${n.folder}`, 'project', { server: e.id, folder: n.folder });
    return this.list('u:' + e.id, 'ungrouped', { server: e.id });
  }

  /** Swift's recency: rows updated in the last 45 s sort first, by when they first became "just now". */
  private recency(n: Node, now: number): { jn: boolean; at: number } {
    const u = Date.parse(n.s.updatedAt) || 0;
    if (now - u >= JUST_NOW_S * 1000) {
      n.jns = undefined;
      return { jn: false, at: u };
    }
    const j = n.jns;
    if (j && u - j.seen < JUST_NOW_S * 1000) {
      j.seen = Math.max(u, j.seen);
      return { jn: true, at: j.since };
    }
    n.jns = { since: u, seen: u };
    return { jn: true, at: u };
  }

  private keyFor(n: Node, now: number): Key {
    const r = this.recency(n, now);
    return { jn: r.jn, at: r.at, created: Date.parse(n.s.createdAt) || 0, title: n.s.title, cwd: n.s.cwd, id: n.s.id, server: n.server };
  }

  private schedule(n: Node, now: number): void {
    const u = Date.parse(n.s.updatedAt) || 0;
    const due = n.k?.jn ? u + JUST_NOW_S * 1000 + 1 : u > now - RECENT_WINDOW_MS ? u + RECENT_WINDOW_MS + 1 : 0;
    if (due && due > now && (!n.timer || n.timer > due || n.timer <= now)) {
      n.timer = due;
      this.timers.push(due, n);
    }
  }

  private facet(n: Node): void {
    if (n.fa) this.activityCounts.set(n.fa, (this.activityCounts.get(n.fa) ?? 0) + 1);
    if (n.fg) this.agentCounts.set(n.fg, (this.agentCounts.get(n.fg) ?? 0) + 1);
  }

  private unfacet(n: Node): void {
    if (n.fa) this.activityCounts.set(n.fa, (this.activityCounts.get(n.fa) ?? 1) - 1);
    if (n.fg) this.agentCounts.set(n.fg, (this.agentCounts.get(n.fg) ?? 1) - 1);
    n.fa = n.fg = null;
  }

  /** Adds `dp` pending and `db` busy to `a` and on up its contribution chain, touching every row on the way. */
  private bubble(a: Node | null, dp: number, db: number): void {
    for (let i = 0; a && i < 256; i++) {
      a.aggP += dp;
      a.aggB += db;
      a.version++;
      if (a.list) {
        a.list.busy += db;
        a.listB += db;
        a.list.version++;
      }
      if (!a.cTo) break;
      a.cP += dp;
      a.cB += db;
      a = a.cTo;
    }
  }

  private withdraw(n: Node): void {
    const p = n.cTo;
    if (!p) return;
    p.kids--;
    this.bubble(p, -n.cP, -n.cB);
    n.cTo = null;
    n.cP = n.cB = 0;
  }

  private contribute(n: Node): void {
    if (!n.np || !n.treeOk) return;
    n.cTo = n.np;
    n.cP = n.s.pending + n.aggP;
    n.cB = (isBusyNode(n.s) ? 1 : 0) + n.aggB;
    n.np.kids++;
    this.bubble(n.np, n.cP, n.cB);
  }

  /** Bumps the rows above a node, up to its root list. */
  private touchUp(n: Node): void {
    let a: Node | null = n;
    for (let i = 0; a && i < 256; i++, a = a.np) {
      a.version++;
      if (a.list) a.list.version++;
    }
  }

  private unplace(n: Node): void {
    const L = n.list;
    if (!L) return;
    let i = lowerBound(L.roots, n.k!, this.cmp);
    if (L.roots[i] !== n) i = L.roots.indexOf(n);
    if (i >= 0) L.roots.splice(i, 1);
    if (i === 0 && L.kind === 'project') this.orderDirty = true;
    if (!L.roots.length) this.orderDirty = true;
    L.busy -= n.listB;
    n.listB = 0;
    L.extra.delete(n);
    L.version++;
    n.list = null;
  }

  private insert(n: Node, L: RootList): void {
    const i = lowerBound(L.roots, n.k!, this.cmp);
    L.roots.splice(i, 0, n);
    if (L.roots.length === 1 || (i === 0 && L.kind === 'project')) this.orderDirty = true;
    n.list = L;
    n.listB = (isBusyNode(n.s) ? 1 : 0) + n.aggB;
    L.busy += n.listB;
    L.version++;
    this.syncExtra(n);
  }

  /** Whether the node has rows under it in its list (expanded, or search snippets). */
  private syncExtra(n: Node): void {
    const L = n.list;
    if (!L) return;
    const has = this.mode !== 'timeline' && (this.org.isExpanded(n.server, n.s.id) || (this.mode === 'flat' && !!n.hit));
    if (has) L.extra.add(n);
    else L.extra.delete(n);
    L.version++;
  }

  private place(n: Node): void {
    if (this.placing.has(n)) return;
    this.placing.add(n);
    try {
      const e = n.e;
      const now = this.now();
      const before = { inAll: n.inAll, chain: n.chain, group: n.group, folder: n.folder };
      this.withdraw(n);
      this.unfacet(n);
      const wasOlder = n.olderC;
      const wasHidden = n.hidden;
      this.classify(n, now);
      this.nest(n);
      this.facet(n);
      if (wasOlder !== n.olderC) e.older += n.olderC ? 1 : -1;
      if (wasHidden !== n.hidden) {
        if (n.hidden) e.mirrors.add(n);
        else e.mirrors.delete(n);
      }
      const target = this.targetOf(n);
      const k = this.keyFor(n, now);
      const old = n.k;
      const moved = !old || this.cmp(old, k) !== 0 || old.jn !== k.jn || old.at !== k.at;
      if (n.list !== target || moved) {
        this.unplace(n);
        n.k = k;
        if (target) this.insert(n, target);
      } else {
        n.k = k;
        if (target) {
          const lb = (isBusyNode(n.s) ? 1 : 0) + n.aggB;
          target.busy += lb - n.listB;
          n.listB = lb;
          target.version++;
          this.syncExtra(n);
        }
      }
      this.contribute(n);
      this.schedule(n, now);
      this.touchUp(n);
      // Children depend on whether and how this one is listed.
      n.chain = this.chainOut(n);
      const after = { inAll: n.inAll, chain: n.chain, group: n.group, folder: n.folder };
      if (before.inAll !== after.inAll || before.chain !== after.chain || before.group !== after.group || before.folder !== after.folder) {
        for (const c of [...(e.children.get(n.s.id) ?? [])]) this.place(c);
      }
    } finally {
      this.placing.delete(n);
    }
  }

  // ---- mirrors --------------------------------------------------------------------------------

  private onlineShown(): number {
    let c = 0;
    for (const e of this.servers) if (e.online) c++;
    return c;
  }

  /** A desktop SSH mirror: has sshHost, or a Linux home path listed by a Mac server. */
  private isMirror(n: Node): boolean {
    return !!n.s.sshHost || (n.e.os === 'darwin' && n.s.cwd.startsWith('/home/'));
  }

  /** Mirror targets and recovered parents for one session id (MirrorIndex, for that id). */
  private mirrorsOf(id: string): { targets: Map<Node, string | undefined>; parents: Map<Node, string | undefined> } {
    const nodes = (this.ids.get(id) ?? []).filter((n) => this.byId.get(n.server) === n.e);
    const targets = new Map<Node, string | undefined>();
    const parents = new Map<Node, string | undefined>();
    for (const n of nodes) {
      targets.set(n, undefined);
      parents.set(n, undefined);
    }
    if (nodes.length < 2 || this.onlineShown() < 2) return { targets, parents };
    const order = new Map(this.servers.map((e, i) => [e.id, i]));
    nodes.sort((a, b) => (order.get(a.server) ?? 0) - (order.get(b.server) ?? 0));
    const listed = nodes.filter((n) => n.e.online);
    const live = listed.find((n) => !this.viewOnly(n.server, n.s));
    for (const c of nodes) {
      if (!this.viewOnly(c.server, c.s)) continue;
      const others = listed.filter((o) => o.server !== c.server);
      if (!others.length) continue;
      let to: Node | undefined;
      if (live && live.server !== c.server) to = live;
      else if (this.isMirror(c)) to = others.find((o) => !this.isMirror(o));
      if (!to) continue;
      targets.set(c, to.server);
      const p = c.s.parentId;
      if (p && !to.s.parentId && to.e.nodes.has(p)) parents.set(to, p);
    }
    return { targets, parents };
  }

  /** Re-applies the mirror rules for one session id; re-places the copies that changed. */
  private remirror(id: string, place = true): void {
    const { targets, parents } = this.mirrorsOf(id);
    for (const [n, t] of targets) {
      const p = parents.get(n);
      const tChanged = n.target !== t;
      const pChanged = n.e.extraParents.get(id) !== p;
      if (!tChanged && !pChanged) continue;
      n.target = t;
      if (p) n.e.extraParents.set(id, p);
      else n.e.extraParents.delete(id);
      if (pChanged) this.reparent(n);
      if (place) {
        n.version++;
        this.place(n);
      } else {
        n.hidden = !!n.target && !this.org.showMirrors;
        if (n.hidden) n.e.mirrors.add(n);
        else n.e.mirrors.delete(n);
      }
    }
  }

  private remirrorAll(place = true): void {
    if (!place) for (const e of this.servers) e.mirrors.clear();
    for (const id of this.ids.keys()) this.remirror(id, place);
    if (!place) {
      for (const e of this.servers) {
        e.mirrors.clear();
        for (const n of e.nodes.values()) {
          n.hidden = !!n.target && !this.org.showMirrors;
          if (n.hidden) e.mirrors.add(n);
        }
      }
    }
  }

  /** Where a hidden copy's selection goes: the copy shown instead. */
  redirect(ref: SessionRef): SessionRef | null {
    if (this.org.showMirrors) return null;
    const t = this.node(ref.server, ref.session)?.target;
    return t ? { ...ref, server: t } : null;
  }

  /** Hidden copies on a server (the header's count leaves them out). */
  hiddenMirrors(server: string): Node[] {
    return this.org.showMirrors ? [] : [...(this.byId.get(server)?.mirrors ?? [])];
  }

  /** The server header's numbers: sessions (minus hidden copies), running ones, approvals waiting. */
  serverStats(server: string): { total: number; busy: number; pending: number } {
    const e = this.byId.get(server);
    if (!e) return { total: 0, busy: 0, pending: 0 };
    const hidden = this.hiddenMirrors(server);
    const other = this.org.hideRunningElsewhere ? e.elsewhere - hidden.filter(n => runningElsewhere(n.s)).length : 0;
    const idle = this.org.hideRunningElsewhere ? e.idleImports - hidden.filter(n => idleImportedClaude(n.s)).length : 0;
    return { total: e.nodes.size - hidden.length - other - idle, busy: e.busy - hidden.filter(n => isBusyNode(n.s)).length - other, pending: e.pending };
  }

  // ---- display blocks --------------------------------------------------------------------------

  // Tagged pins still belong to their group. Build shortcuts from just the pinned IDs,
  // using the already filtered roots so counts and expansion follow the original trees.
  private refreshPinnedView(): void {
    const P = this.pinnedView;
    const hadPins = P.roots.length > 0;
    P.roots.length = P.busy = 0;
    P.extra.clear();
    for (const e of this.servers) {
      for (const id of this.org.layout(e.id).pinned) {
        const n = e.nodes.get(id);
        if (!n?.list) continue;
        P.roots.push(n);
        P.busy += n.listB;
        if (n.list.extra.has(n)) P.extra.add(n);
      }
    }
    P.roots.sort((a, b) => this.cmp(a.k!, b.k!));
    P.version++;
    if (hadPins !== (P.roots.length > 0)) this.orderDirty = true;
  }

  private orderSections(): void {
    const out: Block[] = [];
    const blank = (b: Partial<Block> & { key: string }): Block => ({
      head: null, list: null, from: 0, to: -1, foot: () => [], indent: 0, tag: false, pin: true,
      footRows: [], segs: [], body: 0, bodyH: 0, n: 0, h: 0, i: 0, y: 0, ...b,
    });
    const multi = !this.serverScope && this.servers.length > 1;
    if (this.mode === 'timeline') {
      this.blocks = out;
      this.orderDirty = false;
      return;
    }
    const org = this.org;
    if (this.q) {
      for (const e of this.servers) {
        const L = this.lists.get('f:' + e.id);
        if (!L?.roots.length) continue;
        const key = 'search:' + e.id;
        out.push(blank({ key, list: L, head: multi
          ? { t: 'header', h: 'section', key, title: e.name, list: L, collapsed: false, indent: 0, count: 0 }
          : null }));
      }
      if (!out.length) out.push(blank({ key: 'no-matches', foot: () => [{ t: 'empty', text: 'matches', indent: 0 }] }));
      this.blocks = out;
      this.orderDirty = false;
      return;
    }
    if (this.mode === 'grouped') {
      const P = this.pinnedView;
      if (P.roots.length) {
        const collapsed = org.pinnedCollapsed;
        out.push(blank({ key: 'pinned', head: { t: 'header', h: 'pinned', key: 'pinned', title: this.labels.pinned, collapsed, list: P, indent: 0, zone: 'pinned', count: 0 }, list: collapsed ? null : P, zone: 'pinned', tag: multi, pin: false }));
      }
      const inUse = new Set(this.groupUse.keys());
      for (const name of org.orderedGroups(inUse)) {
        const L = this.lists.get('g:' + name);
        const items = L?.roots.length ?? 0;
        if (!items && (inUse.has(name) || this.filtered)) continue;
        const collapsed = org.isCollapsed(name);
        const zone = 'g:' + name;
        out.push(blank({
          key: zone, head: { t: 'header', h: 'group', key: zone, title: name, collapsed, list: L, indent: 0, zone, count: 0 },
          list: collapsed || !L ? null : L, zone, tag: multi,
          foot: () => (!collapsed && !(L?.roots.length) ? [{ t: 'empty', text: 'drop', zone, indent: 0 }] : []),
        }));
      }
    }
    this.names.clear();
    for (const e of this.servers) {
      const id = e.id;
      if (this.serverScope && this.serverScope !== id) continue;
      if (!this.serverScope) out.push(blank({ key: 's:' + id, head: { t: 'header', h: 'server', key: 's:' + id, title: e.name, collapsed: org.isServerCollapsed(id), server: id, indent: 0, count: 0 } }));
      const mirrorsLine = (): ListRow[] => {
        const hidden = this.hiddenMirrors(id);
        if (!hidden.length) return [];
        const hosts = [...new Set(hidden.map((n) => n.target!).map((t) => this.byId.get(t)?.name ?? t))].sort();
        return [{ t: 'mirrors', server: id, count: hidden.length, hosts }];
      };
      if (this.mode === 'flat') {
        const L = this.list('f:' + id, 'flat', { server: id });
        out.push(blank({
          key: 'f:' + id, list: L,
          foot: () => [...(!L.roots.length ? [{ t: 'empty', text: this.q || this.activity.size ? 'matches' : 'archived', indent: 0, server: id } as ListRow] : []), ...mirrorsLine()],
        }));
        continue;
      }
      if (!this.serverScope && org.isServerCollapsed(id)) continue;
      if (this.serverScope && out.length) {
        const title = org.grouping === 'project' ? this.labels.projects : this.labels.ungrouped;
        out.push(blank({ key: 'section', head: { t: 'header', h: 'section', key: 'section', title, collapsed: false, indent: 0, count: 0 } }));
      }
      let projectsShown = 0;
      let othersShown = 0;
      if (org.grouping === 'project') {
        const starred = e.projects.starred;
        const starredSet = new Set(starred);
        const byFirst = (a: RootList, b: RootList) => this.cmp(a.roots[0].k!, b.roots[0].k!);
        const mine = [...this.lists.values()].filter((L) => L.kind === 'project' && L.server === id && L.roots.length);
        let starredFolders: string[];
        if (!this.activity.size) starredFolders = starred;
        else starredFolders = mine.filter((L) => starredSet.has(L.folder!)).sort(byFirst).map((L) => L.folder!);
        const others = mine.filter((L) => !starredSet.has(L.folder!)).sort(byFirst);
        const names1 = projectNames(starredFolders, e.projects.names, this.labels.noFolder, this.labels.scratch);
        const names2 = projectNames(others.map((L) => L.folder!), e.projects.names, this.labels.noFolder, this.labels.scratch);
        const project = (folder: string, name: string, indent: number) => {
          const L = this.list(`p:${id}|${folder}`, 'project', { server: id, folder });
          const pid = `${id}|${folder}`;
          const collapsed = org.isProjectCollapsed(pid);
          this.names.set(pid, name);
          out.push(blank({
            key: 'p:' + pid, head: { t: 'header', h: 'project', key: 'p:' + pid, title: name, collapsed, list: L, server: id, folder, indent, count: 0 },
            list: collapsed ? null : L, indent,
            foot: () => (!collapsed && !L.roots.length ? [{ t: 'empty', text: 'project', indent, server: id }] : []),
          }));
        };
        const level = this.serverScope ? 0 : 1;
        for (const f of starredFolders) project(f, names1.get(f)!, level);
        projectsShown = starredFolders.length;
        othersShown = others.length;
        if (!starredFolders.length) {
          for (const L of others) project(L.folder!, names2.get(L.folder!)!, level);
        } else if (others.length) {
          const collapsed = org.isOtherProjectsCollapsed(id);
          out.push(blank({ key: 'o:' + id, head: { t: 'header', h: 'other', key: 'o:' + id, title: this.labels.other, collapsed, server: id, others, indent: level, count: 0 } }));
          if (!collapsed) for (const L of others) project(L.folder!, names2.get(L.folder!)!, level + 1);
        }
      }
      const U = this.list('u:' + id, 'ungrouped', { server: id });
      out.push(blank({
        key: 'u:' + id, list: U,
        foot: () => {
          const rows: ListRow[] = [];
          if (!U.roots.length && !projectsShown && !othersShown && e.online && (e.older === 0 || e.showingOlder)) {
            rows.push({ t: 'empty', text: this.filtered ? 'matches' : org.filter === 'recent' ? 'recent' : 'none', indent: 0, server: id });
          }
          if (e.older > 0) rows.push({ t: 'older', server: id, count: e.older, showing: e.showingOlder });
          return [...rows, ...mirrorsLine()];
        },
      }));
    }
    this.blocks = out;
    this.orderDirty = false;
  }

  /** Activity View: the timeline split into day ranges, empty ones skipped. */
  private timelineBlocks(): Block[] {
    const now = this.now();
    this.day = dayStart(now, 0);
    const L = this.list('timeline', 'timeline');
    const bounds: [Period, number][] = [['today', dayStart(now, 0)], ['yesterday', dayStart(now, -1)], ['week', dayStart(now, -6)], ['month', dayStart(now, -29)], ['older', -Infinity]];
    const roots = L.roots;
    const upd = (n: Node) => Date.parse(n.s.updatedAt) || 0;
    const multi = !this.serverScope && this.servers.length > 1;
    const out: Block[] = [];
    if (!roots.length) {
      out.push({ key: 'empty', head: null, list: null, from: 0, to: 0, foot: () => [{ t: 'empty', text: 'matches', indent: 0 }], indent: 0, tag: false, pin: true, footRows: [], segs: [], body: 0, bodyH: 0, n: 0, h: 0, i: 0, y: 0 });
      return out;
    }
    let from = 0;
    for (const [period, start] of bounds) {
      // First row older than the range's start (rows run newest first).
      let lo = from;
      let hi = roots.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (upd(roots[mid]) >= start) lo = mid + 1;
        else hi = mid;
      }
      if (lo > from) {
        out.push({ key: 'd:' + period, head: { t: 'header', h: 'period', key: 'd:' + period, title: period, collapsed: false, period, indent: 0, count: lo - from }, list: L, from, to: lo, foot: () => [], indent: 0, tag: multi, pin: true, footRows: [], segs: [], body: 0, bodyH: 0, n: 0, h: 0, i: 0, y: 0 });
      }
      from = lo;
    }
    return out;
  }

  private rowH(r: ListRow): number {
    const m = this.metrics;
    switch (r.t) {
      case 'header':
        return r.h === 'server' ? m.server : r.h === 'period' || r.h === 'section' ? m.period : m.group;
      case 'session':
        return r.depth ? m.nested : m.root;
      case 'subagent':
        return m.agent;
      case 'more':
      case 'loading':
        return m.more;
      case 'snippet':
        return m.snippet;
      default:
        return m.line;
    }
  }

  /** Rows under a root: its nested tree (expanded rows), subagents, search snippets. */
  private extrasOf(r: Node, b: Block): ListRow[] {
    const out: ListRow[] = [];
    if (this.q) {
      const snippets = r.hit?.snippets ?? [];
      for (const snippet of this.expandedHits.has(r.key) ? snippets : snippets.slice(0, 1)) {
        out.push({ t: 'snippet', node: r, snippet });
      }
      return out;
    }
    if (this.mode === 'timeline') return out;
    const walk = (n: Node, depth: number, continues: boolean[]) => {
      if (!this.org.isExpanded(n.server, n.s.id)) return;
      const kids = depth < MAX_DEPTH ? this.visibleKids(n) : [];
      const all = n.e.subagents.get(n.s.id)?.list ?? [];
      const agents = shownAgents(all, this.showAllAgents.has(n.key));
      const canToggle = all.length > AGENT_PREVIEW + 1;
      if (!kids.length && !(n.s.subagentCount ?? 0) && !all.length) return;
      const count = kids.length + agents.length + (canToggle ? 1 : 0);
      const next = depth === 0 ? [] : continues;
      kids.forEach((c, i) => {
        const pos: TreePos = { isLast: i === count - 1, continues: next };
        out.push(this.sessionRow(c, depth + 1, b, pos));
        walk(c, depth + 1, [...next, !pos.isLast]);
      });
      agents.forEach((a, i) => {
        out.push({ t: 'subagent', server: n.server, session: n.s.id, info: a, zone: b.zone, depth: depth + 1, pos: { isLast: kids.length + i === count - 1, continues: next }, parent: n });
      });
      if (canToggle) out.push({ t: 'more', parent: n, depth: depth + 1, pos: { isLast: true, continues: next }, text: agents.length < all.length ? 'all' : 'latest', total: all.length });
      if (!all.length && !kids.length) out.push({ t: 'loading', parent: n, depth: depth + 1, supported: n.e.supportsSubagents });
    };
    walk(r, 0, []);
    return out;
  }

  /** Children shown in a node's tree, in list order. */
  private visibleKids(n: Node): Node[] {
    if (!n.kids) return [];
    const out: Node[] = [];
    for (const c of n.e.children.get(n.s.id) ?? []) if (c.np === n && c.treeOk) out.push(c);
    const now = this.now();
    for (const c of out) if (!c.k) c.k = this.keyFor(c, now);
    return out.sort((a, b) => this.cmp(a.k!, b.k!));
  }

  private segsOf(L: RootList, b: Block): Seg[] {
    const c = L.segs;
    if (c && c.v === L.version && c.epoch === this.epoch) return c.segs;
    const segs: Seg[] = [];
    for (const n of L.extra) {
      const rows = this.extrasOf(n, b);
      if (!rows.length) continue;
      let i = lowerBound(L.roots, n.k!, this.cmp);
      if (L.roots[i] !== n) i = L.roots.indexOf(n);
      if (i < 0) continue;
      let h = 0;
      for (const r of rows) h += this.rowH(r);
      segs.push({ rank: i, rows, h });
    }
    segs.sort((a, b2) => a.rank - b2.rank);
    L.segs = { v: L.version, epoch: this.epoch, segs };
    return segs;
  }

  private layout(): void {
    if (this.laid === this.version) return;
    if (this.mode === 'grouped') this.refreshPinnedView();
    if (this.mode === 'timeline') this.blocks = this.timelineBlocks();
    else if (this.orderDirty) this.orderSections();
    let i = 0;
    let y = 0;
    const m = this.metrics;
    for (const b of this.blocks) {
      b.i = i;
      b.y = y;
      const L = b.list;
      const to = L ? (b.to < 0 ? L.roots.length : b.to) : 0;
      const count = L ? to - b.from : 0;
      b.segs = L && L.extra.size ? this.segsOf(L, b).filter((s) => s.rank >= b.from && s.rank < to) : [];
      let extraRows = 0;
      let extraH = 0;
      for (const s of b.segs) {
        extraRows += s.rows.length;
        extraH += s.h;
      }
      b.body = count + extraRows;
      b.bodyH = count * m.root + extraH;
      b.footRows = b.foot();
      let fh = 0;
      for (const r of b.footRows) fh += this.rowH(r);
      const hh = b.head ? this.rowH(b.head) : 0;
      b.n = (b.head ? 1 : 0) + b.body + b.footRows.length;
      b.h = hh + b.bodyH + fh;
      i += b.n;
      y += b.h;
    }
    this.totalRows = i;
    this.totalH = y;
    this.laid = this.version;
  }

  // ---- rows --------------------------------------------------------------------------------------

  private sessionRow(n: Node, depth: number, b: Block, pos?: TreePos): ListRow {
    const expanded = this.q ? this.expandedHits.has(n.key) : this.mode !== 'timeline' && this.org.isExpanded(n.server, n.s.id);
    const kids = depth < MAX_DEPTH ? n.kids : 0;
    const agents = n.e.subagents.get(n.s.id)?.list.length ?? 0;
    const expandable = this.q ? (n.hit?.snippets.length ?? 0) > 1 : this.mode !== 'timeline' && (kids > 0 || (n.s.subagentCount ?? 0) > 0 || agents > 0);
    return {
      t: 'session', node: n, depth, pos, kids, childPending: expanded ? 0 : n.aggP, expanded, expandable,
      zone: b.zone, tag: depth === 0 && b.tag, pin: depth > 0 || b.pin, indent: b.indent,
    };
  }

  /** The row at body index `k` of block `b`. */
  private bodyRow(b: Block, k: number): ListRow {
    const L = b.list!;
    let roots = 0;
    let rows = 0;
    for (const s of b.segs) {
      const plainEnd = rows + (s.rank - b.from + 1 - roots);
      if (k < plainEnd) return this.sessionRow(L.roots[b.from + roots + (k - rows)], 0, b);
      if (k < plainEnd + s.rows.length) return s.rows[k - plainEnd];
      rows = plainEnd + s.rows.length;
      roots = s.rank - b.from + 1;
    }
    return this.sessionRow(L.roots[b.from + roots + (k - rows)], 0, b);
  }

  /** Body index and y offset (from the body's top) of the row at `y` px into the body. */
  private bodyAt(b: Block, y: number): { k: number; y: number } {
    const R = this.metrics.root;
    let roots = 0;
    let rows = 0;
    let at = 0;
    for (const s of b.segs) {
      const plain = s.rank - b.from + 1 - roots;
      if (y < at + plain * R) {
        const j = Math.floor((y - at) / R);
        return { k: rows + j, y: at + j * R };
      }
      at += plain * R;
      rows += plain;
      roots += plain;
      if (y < at + s.h) {
        for (const r of s.rows) {
          const h = this.rowH(r);
          if (y < at + h) return { k: rows, y: at };
          at += h;
          rows++;
        }
      } else {
        at += s.h;
        rows += s.rows.length;
      }
    }
    const left = b.body - rows;
    const j = Math.max(0, Math.min(left - 1, Math.floor((y - at) / R)));
    return { k: rows + j, y: at + j * R };
  }

  private rowIn(b: Block, k: number): ListRow {
    if (b.head) {
      if (k === 0) return b.head;
      k--;
    }
    if (k < b.body) return this.bodyRow(b, k);
    return b.footRows[k - b.body];
  }

  /** Number of rows. O(blocks) after a change. */
  count(): number {
    this.layout();
    return this.totalRows;
  }

  /** Total height in px. */
  height(): number {
    this.layout();
    return this.totalH;
  }

  /** Rows [from, to). */
  rows(from: number, to: number): ListRow[] {
    this.layout();
    const out: ListRow[] = [];
    for (const b of this.blocks) {
      if (b.i >= to) break;
      if (b.i + b.n <= from) continue;
      for (let k = Math.max(0, from - b.i); k < Math.min(b.n, to - b.i); k++) out.push(this.rowIn(b, k));
    }
    return out;
  }

  /** Rows overlapping [y0, y1) px, with their index, top and height. Costs blocks + rows returned. */
  rowsIn(y0: number, y1: number): { row: ListRow; i: number; y: number; h: number }[] {
    this.layout();
    const out: { row: ListRow; i: number; y: number; h: number }[] = [];
    // First block reaching y0 (binary search on tops).
    let lo = 0;
    let hi = this.blocks.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const b = this.blocks[mid];
      if (b.y + b.h <= y0) lo = mid + 1;
      else hi = mid;
    }
    for (let bi = lo; bi < this.blocks.length; bi++) {
      const b = this.blocks[bi];
      if (b.y >= y1) break;
      // Start inside the block at the row holding y0.
      let k = 0;
      let y = b.y;
      const hh = b.head ? this.rowH(b.head) : 0;
      if (y0 > b.y) {
        if (b.head && y0 < b.y + hh) k = 0;
        else if (y0 < b.y + hh + b.bodyH) {
          const at = this.bodyAt(b, y0 - b.y - hh);
          k = (b.head ? 1 : 0) + at.k;
          y = b.y + hh + at.y;
        } else {
          k = (b.head ? 1 : 0) + b.body;
          y = b.y + hh + b.bodyH;
        }
      }
      for (; k < b.n && y < y1; k++) {
        const row = this.rowIn(b, k);
        const h = this.rowH(row);
        out.push({ row, i: b.i + k, y, h });
        y += h;
      }
    }
    return out;
  }

  /** The top (px) of row `i`. Costs the blocks and the extra rows before it, not the root rows. */
  offsetOf(i: number): number {
    this.layout();
    for (const b of this.blocks) {
      if (i >= b.i + b.n) continue;
      let k = i - b.i;
      let y = b.y;
      if (b.head) {
        if (k <= 0) return y;
        y += this.rowH(b.head);
        k--;
      }
      if (k < b.body) return y + this.bodyOffset(b, k);
      y += b.bodyH;
      for (let j = 0; j < k - b.body; j++) y += this.rowH(b.footRows[j]);
      return y;
    }
    return this.totalH;
  }

  /** The top (px, from the body's top) of body row `k` of block `b` (as bodyRow lays them out). */
  private bodyOffset(b: Block, k: number): number {
    const R = this.metrics.root;
    let roots = 0;
    let rows = 0;
    let at = 0;
    for (const s of b.segs) {
      const plain = s.rank - b.from + 1 - roots;
      if (k < rows + plain) return at + (k - rows) * R;
      at += plain * R;
      rows += plain;
      roots += plain;
      if (k < rows + s.rows.length) {
        for (let j = 0; j < k - rows; j++) at += this.rowH(s.rows[j]);
        return at;
      }
      at += s.h;
      rows += s.rows.length;
    }
    return at + (k - rows) * R;
  }

  // ---- places, order, stepping ----------------------------------------------------------------

  /** The root row holding a node, and the rows between (outermost first); null when it is not listed. */
  private holder(n: Node): { root: Node; path: Node[] } | null {
    if (n.list) return { root: n, path: [] };
    if (this.mode !== 'grouped' || !n.treeOk) return null;
    const path: Node[] = [];
    let a = n.np;
    for (let i = 0; a && i < 256; i++, a = a.np) {
      if (!a.treeOk) return null;
      path.unshift(a);
      if (a.list) return path.length > MAX_DEPTH ? null : { root: a, path };
    }
    return null;
  }

  /** Prefer the first visible copy, falling back to the group when Pinned is folded. */
  private navigationList(root: Node): RootList {
    const L = root.list!;
    return L.kind === 'pinned' || (L.kind === 'group' && root.pinned && !this.org.pinnedCollapsed) ? this.pinnedView : L;
  }

  /** Where a session's row sits (SidebarBuilder.place): the area holding it and the rows above it. */
  placeOf(ref: SessionRef): RowPlace | null {
    const n = this.node(ref.server, ref.session);
    if (!n) return null;
    const h = this.holder(n);
    if (!h) return null;
    const L = this.navigationList(h.root);
    const area: RowPlace['area'] =
      L.kind === 'pinned' ? { t: 'pinned' } :
      L.kind === 'group' ? { t: 'group', name: L.name! } :
      L.kind === 'project' ? { t: 'project', id: `${L.server}|${L.folder}`, other: !!h.root.e.projects.starred.length && !h.root.e.projects.starred.includes(L.folder!) } :
      L.kind === 'timeline' ? { t: 'timeline' } :
      { t: 'server', foldable: L.kind === 'ungrouped' };
    return { area, ancestors: h.path };
  }

  /** The row index of a session (or subagent) row, -1 when not shown (folded away or not listed). */
  indexOf(ref: SessionRef): number {
    const n = this.node(ref.server, ref.session);
    if (!n) return -1;
    const h = this.holder(n);
    if (!h) return -1;
    this.layout();
    const L = this.navigationList(h.root);
    const rank = (() => {
      let i = lowerBound(L.roots, h.root.k!, this.cmp);
      if (L.roots[i] !== h.root) i = L.roots.indexOf(h.root);
      return i;
    })();
    for (const b of this.blocks) {
      if (b.list !== L) continue;
      const to = b.to < 0 ? L.roots.length : b.to;
      if (rank < b.from || rank >= to) continue;
      let before = 0;
      let seg: Seg | undefined;
      for (const s of b.segs) {
        if (s.rank < rank) before += s.rows.length;
        else if (s.rank === rank) seg = s;
      }
      const at = b.i + (b.head ? 1 : 0) + (rank - b.from) + before;
      if (h.root === n && !ref.agent) return at;
      if (!seg) return -1;
      const j = seg.rows.findIndex((r) => ref.agent ? r.t === 'subagent' && r.session === n.s.id && r.server === n.server && r.info.id === ref.agent : r.t === 'session' && r.node === n);
      return j < 0 ? -1 : at + 1 + j;
    }
    return -1;
  }

  // A shortcut and its group row share one SessionRef. Skip the second copy of the
  // whole tree, otherwise stepping past it can jump back up to Pinned indefinitely.
  private navigationRef(r: ListRow): SessionRef | null {
    if (r.t !== 'session' && r.t !== 'subagent') return null;
    if (r.zone?.startsWith('g:') && !this.org.pinnedCollapsed) {
      const n = r.t === 'session' ? r.node : r.parent;
      if (this.holder(n)?.root.pinned) return null;
    }
    return r.t === 'session' ? { server: r.node.server, session: r.node.s.id } : { server: r.server, session: r.session, agent: r.info.id };
  }

  /** Session and subagent rows in display order: what arrows step over and ⇧-click ranges span. */
  visibleOrder(): SessionRef[] {
    const out: SessionRef[] = [];
    for (const r of this.rows(0, this.count())) {
      const ref = this.navigationRef(r);
      if (ref) out.push(ref);
    }
    return out;
  }

  /** The row `d` session rows away from `ref` (clamped at the ends); with no selection, ↓ is the first and ↑ the last. */
  step(ref: SessionRef | null, d: number): SessionRef | null {
    const total = this.count();
    if (!total) return null;
    let i = ref ? this.indexOf(ref) : -1;
    if (i < 0) {
      // No selection (or not listed): the first row going down, the last going up.
      const range = d > 0 ? [0, total, 1] : [total - 1, -1, -1];
      for (let j = range[0]; j !== range[1]; j += range[2]) {
        const target = this.navigationRef(this.rows(j, j + 1)[0]);
        if (target) return target;
      }
      return null;
    }
    let last: SessionRef | null = null;
    let left = Math.abs(d);
    const dir = Math.sign(d) || 1;
    for (let j = i + dir; j >= 0 && j < total && left > 0; j += dir) {
      const target = this.navigationRef(this.rows(j, j + 1)[0]);
      if (!target) continue;
      last = target;
      left--;
    }
    return last ?? ref;
  }

  /** Session rows between two refs in display order (inclusive), for ⇧-click; null when either is not listed. */
  range(a: SessionRef, b: SessionRef): SessionRef[] | null {
    const order = this.visibleOrder().filter((r) => !r.agent);
    const same = (x: SessionRef, y: SessionRef) => x.server === y.server && x.session === y.session;
    const i = order.findIndex((r) => same(r, a));
    const j = order.findIndex((r) => same(r, b));
    if (i < 0 || j < 0) return null;
    return order.slice(Math.min(i, j), Math.max(i, j) + 1);
  }

  /** A project section's display name (computed with the section order). */
  projectName(server: string, folder: string): string {
    this.layout();
    return this.names.get(`${server}|${folder}`) ?? (folder ? lastComponent(folder) : this.labels.noFolder);
  }

  /** Group names in display order, as shown (for Move Up / Move Down and reordering). */
  shownGroups(): string[] {
    this.layout();
    return this.blocks.filter((b) => b.head?.t === 'header' && b.head.h === 'group').map((b) => (b.head as { title: string }).title);
  }

  /** Rows a group or Pinned zone currently has, for drop feedback (by zone key). */
  zoneOf(n: Node): string | undefined {
    const h = this.holder(n);
    const L = h?.root.list;
    if (!L) return undefined;
    return L.kind === 'pinned' ? 'pinned' : L.kind === 'group' ? 'g:' + L.name : undefined;
  }

  /** All sessions of a server tagged with a group (for rename and ungroup). */
  sessionsInGroup(server: string, name: string): string[] {
    const out: string[] = [];
    for (const n of this.byId.get(server)?.nodes.values() ?? []) if (groupOf(n.s) === name) out.push(n.s.id);
    return out;
  }

  /** Every ungrouped session of a project folder on its server, shown or not (Archive Project's Sessions). */
  projectSessions(server: string, folder: string): string[] {
    const out: string[] = [];
    for (const n of this.byId.get(server)?.nodes.values() ?? []) if (!groupOf(n.s) && projectFolder(projectDir(n.s)) === folder) out.push(n.s.id);
    return out;
  }
}
