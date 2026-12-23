// How the sidebar organizes sessions (Stores/SessionOrganizer.swift): sort,
// filter, grouping and display options, per-server pinned / archived /
// expanded / folded state, the group order shared by every server, and the
// folds of groups and projects. Persisted to sidebar.json; pinned, archived
// and the group order also sync with the servers (PUT /layout, the `layout`
// event): field by field, the newer stamp wins, and the first sync unions
// what this client kept with what the server has.
//
// Pure: persistence and requests go through callbacks, so tests drive it
// directly. `hiddenServers` in sidebar.json belongs to
// state/server-visibility.ts; this module writes only its own keys.

import type { Layout } from '../../shared/wire.ts';

export type SessionSort = 'updated' | 'created' | 'title' | 'project';
export type SessionFilter = 'recent' | 'followUp' | 'all' | 'archived';
export type SessionGrouping = 'groups' | 'project';

export const SORTS: SessionSort[] = ['updated', 'created', 'title', 'project'];
export const FILTERS: SessionFilter[] = ['recent', 'followUp', 'all', 'archived'];

/** Keys edited in Settings. Never reload layouts or folds on a preference change. */
export function sidebarPreferences(file: unknown) {
  const s = (file ?? {}) as Record<string, unknown>;
  return {
    grouping: (s.grouping === 'project' ? 'project' : 'groups') as SessionGrouping,
    showMirrors: s.showMirrors === true,
    hideExternalHistory: s.hideExternalHistory === true,
    hideRunningElsewhere: s.hideRunningElsewhere === true,
    showStatusTags: s.showStatusTags !== false,
    showAgentIcons: s.showAgentIcons !== false,
    keepUnseenInFollowUp: s.keepUnseenInFollowUp === true,
  };
}
export type SidebarPreferences = ReturnType<typeof sidebarPreferences>;

export interface ServerLayout {
  pinned: Set<string>;
  archived: Set<string>;
  /** When pinned / archived last changed, as the server stamps them (ms); 0 when never synced. */
  pinnedAt: number;
  archivedAt: number;
  /** Legacy per-server group order (before groups spanned servers). */
  groups: string[];
  collapsed: Set<string>;
  /** Sessions whose nested rows (child sessions and subagents) are shown. */
  expanded: Set<string>;
  /** The whole server section is folded down to its header. */
  sectionCollapsed: boolean;
}

/** PUT /layout body. */
export interface LayoutUpdate {
  pinned?: string[];
  archived?: string[];
  groupOrder?: string[];
  at: Partial<Record<'pinned' | 'archived' | 'groupOrder', number>>;
}

/** What changed, for the list model. */
export type OrgChange =
  /** Pinned or archived changed for these sessions. */
  | { t: 'ids'; server: string; ids: string[] }
  | { t: 'expanded'; server: string; id: string }
  /** A fold (pinned, group, server, project, Other Projects). */
  | { t: 'folds' }
  /** The group order. */
  | { t: 'order' }
  /** Sort, filter, grouping or another option that changes what is listed. */
  | { t: 'config' }
  /** Only how rows look (status tags, agent icons). */
  | { t: 'display' };

export interface OrganizerHooks {
  /** Persist these keys of sidebar.json (a merge; other keys stay). */
  save?(patch: Record<string, unknown>): void;
  /** PUT /layout to a server; resolves to the layout it answers with. */
  send?(server: string, u: LayoutUpdate): Promise<Layout | undefined>;
  /** The configured servers, in order (where the group order is spread). */
  servers?(): string[];
  now?(): number;
}

const emptyLayout = (): ServerLayout => ({ pinned: new Set(), archived: new Set(), pinnedAt: 0, archivedAt: 0, groups: [], collapsed: new Set(), expanded: new Set(), sectionCollapsed: false });

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
/** `localizedStandardCompare`. */
export const standardCompare = (a: string, b: string) => collator.compare(a, b);

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const sameSet = (a: Set<string>, b: Set<string>) => a.size === b.size && [...a].every((x) => b.has(x));
const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

export class Organizer {
  private layouts = new Map<string, ServerLayout>();
  sort: SessionSort = 'updated';
  filter: SessionFilter = 'recent';
  activityView = false;
  grouping: SessionGrouping = 'groups';
  showMirrors = false;
  hideExternalHistory = false;
  hideRunningElsewhere = false;
  showStatusTags = true;
  showAgentIcons = true;
  keepUnseenInFollowUp = false;
  groupOrder: string[] = [];
  groupOrderAt = 0;
  collapsedGroups = new Set<string>();
  pinnedCollapsed = false;
  /** `"<server>|<folder>"`. */
  collapsedProjects = new Set<string>();
  /** Servers whose Other Projects fold is open. */
  openOtherProjects = new Set<string>();
  /** The servers' layouts as last received (null fields: older servers that keep none). */
  readonly remote = new Map<string, Layout>();
  private listeners = new Set<(c: OrgChange) => void>();
  private hooks: OrganizerHooks;
  private loading = false;
  /** The group order stamp last sent to each server. */
  private pushedOrder = new Map<string, number>();

  constructor(hooks: OrganizerHooks = {}) {
    this.hooks = hooks;
  }

  setHooks(h: OrganizerHooks): void {
    this.hooks = { ...this.hooks, ...h };
  }

  listen(fn: (c: OrgChange) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(c: OrgChange): void {
    for (const fn of this.listeners) fn(c);
  }

  private now(): number {
    return Math.round((this.hooks.now ?? Date.now)());
  }

  /** The stamp for a change made now: later than `known` even when this clock is behind the one that set it. */
  stamp(after: number): number {
    return Math.max(this.now(), after + 1);
  }

  // ---- persistence -----------------------------------------------------------------

  /** Reads sidebar.json as the Swift client writes it (legacy files: per-server group orders unioned). */
  load(file: unknown): void {
    const s = (file && typeof file === 'object' ? file : {}) as Record<string, unknown>;
    this.loading = true;
    try {
      const pick = <T extends string>(v: unknown, all: readonly T[], d: T): T => (all.includes(v as T) ? (v as T) : d);
      const bool = (v: unknown, d: boolean) => (typeof v === 'boolean' ? v : d);
      this.sort = pick(s.sort, SORTS, 'updated');
      this.filter = pick(s.filter, FILTERS, 'recent');
      this.activityView = bool(s.activityView, false);
      Object.assign(this, sidebarPreferences(s));
      this.collapsedProjects = new Set(strings(s.collapsedProjects));
      this.openOtherProjects = new Set(strings(s.openOtherProjects));
      this.pinnedCollapsed = bool(s.pinnedCollapsed, false);
      this.layouts.clear();
      const servers = s.servers && typeof s.servers === 'object' ? (s.servers as Record<string, Record<string, unknown>>) : {};
      for (const [id, v] of Object.entries(servers)) {
        if (!v || typeof v !== 'object') continue;
        this.layouts.set(id, {
          pinned: new Set(strings(v.pinned)),
          archived: new Set(strings(v.archived)),
          pinnedAt: typeof v.pinnedAt === 'number' ? v.pinnedAt : 0,
          archivedAt: typeof v.archivedAt === 'number' ? v.archivedAt : 0,
          groups: strings(v.groups),
          collapsed: new Set(strings(v.collapsed)),
          expanded: new Set(strings(v.expanded)),
          sectionCollapsed: bool(v.sectionCollapsed, false),
        });
      }
      if (Array.isArray(s.groupOrder)) {
        this.groupOrder = strings(s.groupOrder);
        this.groupOrderAt = typeof s.groupOrderAt === 'number' ? s.groupOrderAt : 0;
        this.collapsedGroups = new Set(strings(s.collapsedGroups));
      } else {
        // Before groups spanned servers: each server kept its own order.
        this.groupOrder = [];
        this.groupOrderAt = 0;
        this.collapsedGroups = new Set();
        for (const l of this.layouts.values()) {
          for (const g of l.groups) if (!this.groupOrder.includes(g)) this.groupOrder.push(g);
          for (const g of l.collapsed) this.collapsedGroups.add(g);
        }
      }
    } finally {
      this.loading = false;
    }
    this.emit({ t: 'config' });
  }

  /** Every key this module owns in sidebar.json (sets sorted, as Swift's sortedKeys encoder leaves arrays as they are). */
  serialize(): Record<string, unknown> {
    const servers: Record<string, unknown> = {};
    for (const [id, l] of [...this.layouts].sort(([a], [b]) => (a < b ? -1 : 1))) {
      servers[id] = {
        archived: [...l.archived], archivedAt: l.archivedAt, collapsed: [...l.collapsed], expanded: [...l.expanded],
        groups: l.groups, pinned: [...l.pinned], pinnedAt: l.pinnedAt, sectionCollapsed: l.sectionCollapsed,
      };
    }
    return {
      activityView: this.activityView, collapsedGroups: [...this.collapsedGroups], collapsedProjects: [...this.collapsedProjects],
      filter: this.filter, groupOrder: this.groupOrder, groupOrderAt: this.groupOrderAt, grouping: this.grouping,
      hideExternalHistory: this.hideExternalHistory, hideRunningElsewhere: this.hideRunningElsewhere,
      keepUnseenInFollowUp: this.keepUnseenInFollowUp, openOtherProjects: [...this.openOtherProjects],
      pinnedCollapsed: this.pinnedCollapsed, servers, showAgentIcons: this.showAgentIcons, showMirrors: this.showMirrors,
      showStatusTags: this.showStatusTags, sort: this.sort,
    };
  }

  private save(): void {
    if (!this.loading) this.hooks.save?.(this.serialize());
  }

  // ---- options -----------------------------------------------------------------------

  /** Settings already saved these fields. Leave unrelated in-memory layout changes intact. */
  applyPreferences(prefs: SidebarPreferences): void {
    const config = this.grouping !== prefs.grouping || this.showMirrors !== prefs.showMirrors ||
      this.hideExternalHistory !== prefs.hideExternalHistory || this.hideRunningElsewhere !== prefs.hideRunningElsewhere ||
      this.keepUnseenInFollowUp !== prefs.keepUnseenInFollowUp;
    if (!config && this.showAgentIcons === prefs.showAgentIcons && this.showStatusTags === prefs.showStatusTags) return;
    Object.assign(this, prefs);
    if (config) this.emit({ t: 'config' });
    else this.emit({ t: 'display' });
  }

  set<K extends 'sort' | 'filter' | 'activityView' | keyof SidebarPreferences>(key: K, value: this[K]): void {
    if (this[key] === value) return;
    (this as Record<string, unknown>)[key] = value;
    this.save();
    this.emit(key === 'showStatusTags' || key === 'showAgentIcons' ? { t: 'display' } : { t: 'config' });
  }

  // ---- per server ----------------------------------------------------------------------

  layout(server: string): ServerLayout {
    return this.layouts.get(server) ?? emptyLayout();
  }

  private edit(server: string, f: (l: ServerLayout) => void): void {
    const old = this.layouts.get(server) ?? emptyLayout();
    const l: ServerLayout = { ...old, pinned: new Set(old.pinned), archived: new Set(old.archived), collapsed: new Set(old.collapsed), expanded: new Set(old.expanded), groups: [...old.groups] };
    f(l);
    const known = this.remote.get(server)?.at;
    // Never synced with this server (no stamp, no layout from it yet): the change
    // stays unstamped, so the first sync adds it to the server's set (a union)
    // instead of replacing that set with this client's.
    const unsynced = (at: number) => at === 0 && !this.remote.has(server);
    const u: LayoutUpdate = { at: {} };
    const changed: string[] = [];
    const diff = (a: Set<string>, b: Set<string>) => {
      for (const x of a) if (!b.has(x)) changed.push(x);
      for (const x of b) if (!a.has(x)) changed.push(x);
    };
    if (!sameSet(l.pinned, old.pinned)) {
      diff(old.pinned, l.pinned);
      if (!unsynced(old.pinnedAt)) {
        l.pinnedAt = this.stamp(Math.max(old.pinnedAt, known?.pinned ?? 0));
        u.pinned = [...l.pinned].sort();
        u.at.pinned = l.pinnedAt;
      }
    }
    if (!sameSet(l.archived, old.archived)) {
      diff(old.archived, l.archived);
      if (!unsynced(old.archivedAt)) {
        l.archivedAt = this.stamp(Math.max(old.archivedAt, known?.archived ?? 0));
        u.archived = [...l.archived].sort();
        u.at.archived = l.archivedAt;
      }
    }
    if (!changed.length && sameSet(l.expanded, old.expanded) && l.sectionCollapsed === old.sectionCollapsed && sameSet(l.collapsed, old.collapsed) && sameList(l.groups, old.groups)) return;
    this.layouts.set(server, l);
    this.save();
    if (u.pinned || u.archived) this.push(server, u);
    if (changed.length) this.emit({ t: 'ids', server, ids: [...new Set(changed)] });
  }

  isPinned(server: string, id: string): boolean {
    return this.layout(server).pinned.has(id);
  }

  isArchived(server: string, id: string): boolean {
    return this.layout(server).archived.has(id);
  }

  /** Pinning removes archived. */
  setPinned(refs: { server: string; session: string }[], on: boolean): void {
    for (const [server, ids] of byServer(refs)) {
      this.edit(server, (l) => {
        for (const id of ids) {
          if (on) {
            l.pinned.add(id);
            l.archived.delete(id);
          } else l.pinned.delete(id);
        }
      });
    }
  }

  /** Archiving unpins (the caller stops live processes). */
  setArchived(refs: { server: string; session: string }[], on: boolean): void {
    for (const [server, ids] of byServer(refs)) {
      this.edit(server, (l) => {
        for (const id of ids) {
          if (on) {
            l.archived.add(id);
            l.pinned.delete(id);
          } else l.archived.delete(id);
        }
      });
    }
  }

  isExpanded(server: string, id: string): boolean {
    return this.layout(server).expanded.has(id);
  }

  setExpanded(server: string, id: string, on: boolean): void {
    if (this.isExpanded(server, id) === on) return;
    this.edit(server, (l) => (on ? l.expanded.add(id) : l.expanded.delete(id)));
    this.emit({ t: 'expanded', server, id });
  }

  isServerCollapsed(server: string): boolean {
    return this.layout(server).sectionCollapsed;
  }

  setServerCollapsed(server: string, on: boolean): void {
    if (this.isServerCollapsed(server) === on) return;
    this.edit(server, (l) => (l.sectionCollapsed = on));
    this.emit({ t: 'folds' });
  }

  /** ⌥-click: this server open, every other one folded. */
  collapseOthers(server: string, all: string[]): void {
    for (const s of all) this.setServerCollapsed(s, s !== server);
  }

  expandAll(all: string[]): void {
    for (const s of all) this.setServerCollapsed(s, false);
  }

  // ---- folds ------------------------------------------------------------------------------

  setPinnedCollapsed(on: boolean): void {
    if (this.pinnedCollapsed === on) return;
    this.pinnedCollapsed = on;
    this.save();
    this.emit({ t: 'folds' });
  }

  isCollapsed(group: string): boolean {
    return this.collapsedGroups.has(group);
  }

  toggleCollapsed(group: string): void {
    if (this.collapsedGroups.has(group)) this.collapsedGroups.delete(group);
    else this.collapsedGroups.add(group);
    this.save();
    this.emit({ t: 'folds' });
  }

  isProjectCollapsed(id: string): boolean {
    return this.collapsedProjects.has(id);
  }

  setProjectCollapsed(id: string, on: boolean): void {
    if (on === this.collapsedProjects.has(id)) return;
    if (on) this.collapsedProjects.add(id);
    else this.collapsedProjects.delete(id);
    this.save();
    this.emit({ t: 'folds' });
  }

  isOtherProjectsCollapsed(server: string): boolean {
    return !this.openOtherProjects.has(server);
  }

  setOtherProjectsCollapsed(server: string, on: boolean): void {
    if (on === this.isOtherProjectsCollapsed(server)) return;
    if (on) this.openOtherProjects.delete(server);
    else this.openOtherProjects.add(server);
    this.save();
    this.emit({ t: 'folds' });
  }

  // ---- groups (shared by all servers) ----------------------------------------------------

  /** Group names in display order: the saved order, then the other groups in use, by name. */
  orderedGroups(inUse: Iterable<string>): string[] {
    const saved = new Set(this.groupOrder);
    const rest = [...new Set(inUse)].filter((g) => !saved.has(g)).sort(standardCompare);
    return [...this.groupOrder, ...rest];
  }

  addGroup(name: string): void {
    let changed = false;
    if (!this.groupOrder.includes(name)) {
      this.groupOrder = [...this.groupOrder, name];
      this.groupOrderChanged();
      changed = true;
    }
    if (this.collapsedGroups.delete(name)) changed = true;
    this.save();
    if (changed) this.emit({ t: 'order' });
  }

  setGroupOrder(order: string[]): void {
    if (sameList(order, this.groupOrder)) return;
    this.groupOrder = order;
    this.groupOrderChanged();
    this.save();
    this.emit({ t: 'order' });
  }

  renameGroup(old: string, name: string): void {
    const before = this.groupOrder;
    const i = this.groupOrder.indexOf(old);
    if (i >= 0) {
      const o = [...this.groupOrder];
      o[i] = name;
      this.groupOrder = o.filter((g, j) => g !== name || j === i);
    } else if (!this.groupOrder.includes(name)) this.groupOrder = [...this.groupOrder, name];
    if (!sameList(before, this.groupOrder)) this.groupOrderChanged();
    if (this.collapsedGroups.delete(old)) this.collapsedGroups.add(name);
    this.save();
    this.emit({ t: 'order' });
  }

  removeGroup(name: string): void {
    if (this.groupOrder.includes(name)) {
      this.groupOrder = this.groupOrder.filter((g) => g !== name);
      this.groupOrderChanged();
    }
    this.collapsedGroups.delete(name);
    this.save();
    this.emit({ t: 'order' });
  }

  // ---- sync with servers -------------------------------------------------------------------

  /**
   * A server's layout (the `layout` event, or the answer to a PUT): per
   * field, whichever side changed it last wins, and what is newer here goes
   * back. What this client kept before it ever synced is added to the
   * server's (the first sync is a union), not dropped.
   */
  receive(server: string, layout: Layout): void {
    // Fields a server leaves out (older or newer than this client expects) read as empty and never stamped.
    const whole = !!layout.at && Array.isArray(layout.pinned) && Array.isArray(layout.archived) && Array.isArray(layout.groupOrder);
    const remote: Layout = whole ? layout : { ...layout, pinned: layout.pinned ?? [], archived: layout.archived ?? [], groupOrder: layout.groupOrder ?? [], at: { pinned: 0, archived: 0, groupOrder: 0, projects: 0, ...(layout.at as Partial<Layout['at']> | undefined) } };
    this.remote.set(server, remote);
    const old = this.layout(server);
    const l: ServerLayout = { ...old, pinned: new Set(old.pinned), archived: new Set(old.archived) };
    const u: LayoutUpdate = { at: {} };
    const changed = new Set<string>();
    const sync = (field: 'pinned' | 'archived'): void => {
      const atKey = field === 'pinned' ? 'pinnedAt' : 'archivedAt';
      const theirs = new Set(remote[field]);
      const theirAt = remote.at[field] ?? 0;
      const local = l[field];
      const before = new Set(local);
      let send = false;
      if (l[atKey] === 0) {
        for (const x of theirs) local.add(x);
        if (sameSet(local, theirs)) l[atKey] = theirAt;
        else {
          l[atKey] = this.stamp(theirAt);
          send = true;
        }
      } else if (theirAt > l[atKey]) {
        l[field] = theirs;
        l[atKey] = theirAt;
      } else if (theirAt !== l[atKey]) send = true;
      for (const x of before) if (!l[field].has(x)) changed.add(x);
      for (const x of l[field]) if (!before.has(x)) changed.add(x);
      if (send) {
        u[field] = [...l[field]].sort();
        u.at[field] = l[atKey];
      }
    };
    sync('pinned');
    sync('archived');
    const differs = !sameSet(l.pinned, old.pinned) || !sameSet(l.archived, old.archived) || l.pinnedAt !== old.pinnedAt || l.archivedAt !== old.archivedAt;
    if (differs) {
      this.layouts.set(server, l);
      this.save();
    }
    // The group order spans servers: the newest copy wins on all of them.
    const theirOrder = remote.groupOrder ?? [];
    const theirOrderAt = remote.at.groupOrder ?? 0;
    let orderChanged = false;
    if (this.groupOrderAt === 0) {
      const union = [...theirOrder, ...this.groupOrder.filter((g) => !theirOrder.includes(g))];
      orderChanged = !sameList(union, this.groupOrder);
      this.groupOrder = union;
      this.groupOrderAt = sameList(union, theirOrder) ? theirOrderAt : this.stamp(theirOrderAt);
      this.save();
    } else if (theirOrderAt > this.groupOrderAt) {
      orderChanged = !sameList(theirOrder, this.groupOrder);
      this.groupOrder = theirOrder;
      this.groupOrderAt = theirOrderAt;
      this.save();
    }
    if (u.pinned || u.archived) this.push(server, u);
    this.spreadGroupOrder();
    if (changed.size) this.emit({ t: 'ids', server, ids: [...changed] });
    if (orderChanged) this.emit({ t: 'order' });
  }

  /** The group order changed here: stamp it and send it everywhere. */
  private groupOrderChanged(): void {
    if (this.loading) return;
    // No server's layout seen yet and never synced: unstamped, so the first sync unions it with the server's order.
    if (this.groupOrderAt === 0 && !this.remote.size) return;
    let known = 0;
    for (const l of this.remote.values()) known = Math.max(known, l.at.groupOrder ?? 0);
    this.groupOrderAt = this.stamp(Math.max(this.groupOrderAt, known));
    this.spreadGroupOrder();
  }

  /** Sends the group order to the servers holding an older one. */
  private spreadGroupOrder(): void {
    const ids = this.hooks.servers?.() ?? [...this.remote.keys()];
    for (const id of ids) {
      const l = this.remote.get(id);
      // Already on its way there (the answer is pending).
      if (!l || (l.at.groupOrder ?? 0) >= this.groupOrderAt || this.pushedOrder.get(id) === this.groupOrderAt) continue;
      this.pushedOrder.set(id, this.groupOrderAt);
      this.push(id, { groupOrder: this.groupOrder, at: { groupOrder: this.groupOrderAt } });
    }
  }

  /** Only to servers that keep layouts (they sent one); older ones don't. */
  private push(server: string, u: LayoutUpdate): void {
    const send = this.hooks.send;
    if (!send || !this.remote.has(server)) return;
    // The answer is the server's layout now; taking it settles both sides.
    void send(server, u).then((l) => {
      if (l && JSON.stringify(l) !== JSON.stringify(this.remote.get(server))) this.receive(server, l);
    }, () => {});
  }
}

function byServer(refs: { server: string; session: string }[]): Map<string, string[]> {
  const m = new Map<string, string[]>();
  for (const r of refs) {
    let a = m.get(r.server);
    if (!a) m.set(r.server, (a = []));
    a.push(r.session);
  }
  return m;
}
