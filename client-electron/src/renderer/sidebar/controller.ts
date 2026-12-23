// The sidebar's state and actions (Views/SidebarView.swift): search with
// content hits, the agent and status filters, the batch (⌘/⇧-click),
// notices, subagent lists, reveal on external selection, mirrors redirect,
// and every action the menus, drag and drop and prompts run. Views call in
// here; nothing here draws.

import { computed, effect, signal } from '@preact/signals';
import { tr } from '../../shared/i18n.ts';
import type { SubagentInfo, Summary } from '../../shared/wire.ts';
import { isLocalUrl } from '../../shared/protocol.ts';
import { NetError } from '../state/net-client.ts';
import { open as openAt, newSession, pick, sameRef, select, selection, takePicked, searchRequest, type SessionRef } from '../state/navigation.ts';
import { list, listVersion, net, organizer, scheduleList, servers, summaryOf, isViewOnly } from '../state/servers.ts';
import { hiddenServers, setServerHidden } from '../state/server-visibility.ts';
import { sidebarPreferences } from '../state/sidebar-organizer.ts';
import { onSidebarProjects, sidebarProjects } from '../state/sidebar-projects.ts';
import { AGENT_PREVIEW, nativeId, providerOf, rowMetrics, SCRATCH, shownAgents, type Activity, type ContentHit, type SearchScope, type ListRow, type Node } from '../state/session-list.ts';
import { registerAction } from '../state/actions.ts';
import { theme } from '../state/appearance.ts';
import { bridge, hasBridge } from '../ui/bridge.ts';
import { prompt } from '../ui/sheet.tsx';
import { confirm } from '../ui/dialogs.ts';
import { onFlush } from '../app/lifecycle.ts';
import type { SessionListView } from './list-view.ts';

export const query = signal('');
export const agentFilter = signal<string | null>(null);
export const activityFilter = signal<ReadonlySet<Activity>>(new Set());
/** Rows picked with ⌘/⇧-click, as `server\nid`. */
export const batch = signal<ReadonlySet<string>>(new Set());
export const notice = signal<string | null>(null);
/** Content search is running. */
export const searchRunning = signal(false);

let anchor: SessionRef | null = null;
let view: SessionListView | null = null;

const keyOf = (r: SessionRef) => r.server + '\n' + r.session;
const refOf = (n: Node): SessionRef => ({ server: n.server, session: n.s.id });

export function attachView(v: SessionListView | null): void {
  view = v;
}

export function switchServer(id: string | null): void {
  if (id === list.serverScope) return;
  list.setServerScope(id);
  batch.value = new Set();
  if (view) view.el.scrollTop = 0;
  scheduleList();
}

export function showNotice(text: string): void {
  notice.value = text;
  setTimeout(() => {
    if (notice.peek() === text) notice.value = null;
  }, 6000);
}

const fail = (err: unknown) => showNotice((err as Error)?.message ?? String(err));

// ---- setup ------------------------------------------------------------------------------

let saveTimer: ReturnType<typeof setTimeout> | undefined;
let pendingSave: Record<string, unknown> | null = null;

async function flushSave(): Promise<void> {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = undefined;
  const p = pendingSave;
  pendingSave = null;
  // Only this module's keys: hiddenServers stays as state/server-visibility.ts wrote it.
  if (p && hasBridge()) await bridge().patchFile('sidebar.json', p);
}

/** Reads sidebar.json and connects the organizer to persistence and the servers. Before startServers(). */
export async function initSidebarState(): Promise<void> {
  organizer.setHooks({
    save: (patch) => {
      pendingSave = patch;
      if (!saveTimer) saveTimer = setTimeout(() => void flushSave(), 150);
    },
    send: (server, u) => net.call.putLayout(server, u),
    servers: () => servers.peek().map((s) => s.view.id),
  });
  onFlush(flushSave);
  if (hasBridge()) {
    organizer.load(await bridge().readFile('sidebar.json'));
    bridge().onFileChanged((name, file) => {
      if (name !== 'sidebar.json') return;
      const prefs = sidebarPreferences(file);
      if (pendingSave) Object.assign(pendingSave, prefs);
      organizer.applyPreferences(prefs);
    });
  }
}

/** Starts what follows the list: projects, labels, metrics, search, selection. Main window only. */
export function startSidebar(): () => void {
  const offs: (() => void)[] = [];
  organizer.listen(() => scheduleList());
  list.setLabels({ pinned: tr('Pinned'), other: tr('Other Projects'), noFolder: tr('No Folder'), scratch: tr('Scratch'), ungrouped: tr('Ungrouped'), projects: tr('Projects') });
  // Projects (saved, starred) for grouping by project.
  const syncProjects = () => {
    const p = sidebarProjects();
    for (const e of list.servers) list.setProjects(e.id, p ? p.sidebarProjects(e.id) : { starred: [], names: {} });
    scheduleList();
  };
  offs.push(onSidebarProjects(syncProjects));
  offs.push(effect(() => {
    void servers.value;
    void hiddenServers.value;
    syncProjects();
  }));
  // Row heights follow the text size.
  offs.push(effect(() => {
    const s = theme.value.size;
    list.setMetrics(rowMetrics(s.rowTitle, s.rowMeta, s.caption, s.callout));
    scheduleList();
  }));
  // Filters (not saved): changing either clears the batch.
  offs.push(effect(() => {
    list.setAgent(agentFilter.value);
    list.setActivity(activityFilter.value);
    batch.value = new Set();
    scheduleList();
  }));
  const scope = computed(() => { void listVersion.value; return list.serverScope; });
  offs.push(effect(() => {
    void runSearch(query.value, scope.value);
  }));
  // Selection: a hidden mirror goes to the copy shown; leaving the batch clears it; one made elsewhere is revealed.
  offs.push(effect(() => {
    const s = selection.value;
    const picked = takePicked();
    if (s && list.serverScope && list.serverScope !== s.server && list.server(s.server)) switchServer(s.server);
    if (s && redirectIfMirror(s)) return;
    if (s && !batch.peek().has(keyOf(s))) batch.value = new Set();
    if (s && !sameRef(s, picked)) reveal(s);
  }));
  // A copy can become hidden after it was picked (its server came online later).
  offs.push(effect(() => {
    void listVersion.value;
    const s = selection.peek();
    if (s) redirectIfMirror(s);
  }));
  offs.push(registerAction('searchSessions', { run: () => (searchRequest.value += 1) }));
  offs.push(registerAction('togglePin', {
    enabled: () => !!selection.value && !selection.value.agent,
    run: () => {
      const ref = selection.peek();
      if (ref) setPinned([ref], !organizer.isPinned(ref.server, ref.session));
    },
  }));
  // Activity View: day ranges move at midnight and with the time zone (the model's 1 s tick sees both).
  return () => offs.forEach((f) => f());
}

// ---- content search ---------------------------------------------------------------------------

export function changeSearchScope(scope: SearchScope): void {
  list.setSearchScope(scope);
  batch.value = new Set();
  view?.resetSearch();
  scheduleList();
}

let searchGen = 0;

/** Queries shorter than 2 characters wait for more typing; one non-ASCII character is enough. */
export function searchReady(q: string): boolean {
  return [...q].length >= 2 || /[^\x00-\x7f]/.test(q);
}

/** Search only online servers in scope. Drop answers from a previous query or server. */
async function runSearch(raw: string, scope: string | null): Promise<void> {
  const gen = ++searchGen;
  const q = raw.trim();
  list.setQuery(raw);
  view?.resetSearch();
  scheduleList();
  batch.value = new Set();
  if (!searchReady(q)) {
    searchRunning.value = false;
    return;
  }
  searchRunning.value = true;
  await new Promise((r) => setTimeout(r, 250));
  if (gen !== searchGen) return;
  const online = list.servers.filter((e) => e.online && (!scope || e.id === scope)).map((e) => e.id);
  // Show each server's results as soon as they arrive. An old query or
  // scope must never replace a newer search.
  const hits = new Map<string, Map<string, ContentHit>>();
  let frame = 0;
  const publish = () => {
    frame = 0;
    if (gen !== searchGen) return;
    list.setHits(new Map(hits));
    scheduleList();
  };
  await Promise.all(online.map(async id => {
    const results = await net.call.search(id, q, 200).catch(() => []);
    if (gen !== searchGen) return;
    const m = new Map<string, ContentHit>();
    for (const r of results) if (!m.has(r.id)) m.set(r.id, r);
    hits.set(id, m);
    if (!frame) frame = requestAnimationFrame(publish);
  }));
  if (frame) {
    cancelAnimationFrame(frame);
    publish();
  }
  if (gen === searchGen) searchRunning.value = false;
}

// ---- subagents ---------------------------------------------------------------------------------

const subagentRequests = new Map<string, string>();

/** Loads an expanded session's subagents again when it changed (running first, then newest first). */
export function wantSubagents(n: Node): void {
  const e = n.e;
  if (!e.supportsSubagents || !(n.s.subagentCount ?? 0)) return;
  const at = n.s.updatedAt;
  if (subagentRequests.get(n.key) === at || e.subagents.get(n.s.id)?.at === at) return;
  subagentRequests.set(n.key, at);
  net.call.subagents(n.server, n.s.id).then(
    (raw) => {
      list.setSubagents(n.server, n.s.id, sortAgents(raw), at);
      scheduleList();
    },
    (err) => {
      const status = err instanceof NetError ? err.status : undefined;
      if (status === 404 || status === 405) {
        // An older binaryd has no subagent API; for one session on a newer one it just means none.
        list.setSubagents(n.server, n.s.id, [], at, summaryOf(n.server, n.s.id)?.subagentCount !== undefined);
        scheduleList();
      } else subagentRequests.delete(n.key);
    },
  );
}

export function sortAgents(list: SubagentInfo[]): SubagentInfo[] {
  return list.map((a, i) => ({ a, i })).sort((x, y) => {
    if (!!x.a.running !== !!y.a.running) return x.a.running ? -1 : 1;
    if ((x.a.swarmState === 'stopped') !== (y.a.swarmState === 'stopped')) return x.a.swarmState === 'stopped' ? 1 : -1;
    const xt = (x.a.swarmState || x.a.title.startsWith('Swarm Worker (')) && x.a.updatedAt || x.a.startedAt;
    const yt = (y.a.swarmState || y.a.title.startsWith('Swarm Worker (')) && y.a.updatedAt || y.a.startedAt;
    if (xt && yt && xt !== yt) return xt > yt ? -1 : 1;
    return y.i - x.i;
  }).map((x) => x.a);
}

// ---- selection ----------------------------------------------------------------------------------

function redirectIfMirror(ref: SessionRef): boolean {
  const to = list.redirect(ref);
  if (!to) return false;
  select(to);
  return true;
}

/** Opens what hides a selected row (folds, collapsed parents), then scrolls it into view. */
export function reveal(ref: SessionRef): void {
  const only = { server: ref.server, session: ref.session };
  let opened = false;
  const expand = (r: SessionRef) => {
    if (!organizer.isExpanded(r.server, r.session)) {
      organizer.setExpanded(r.server, r.session, true);
      opened = true;
    }
  };
  if (ref.agent) {
    expand(only);
    const n = list.node(ref.server, ref.session);
    const all = list.subagents(ref.server, ref.session) ?? [];
    if (n && !shownAgents(all, list.showAllAgents.has(n.key)).some((a) => a.id === ref.agent) && all.some((a) => a.id === ref.agent)) list.setShowAllAgents(n, true);
  }
  const place = list.placeOf(only);
  const area = place?.area;
  if (area?.t === 'pinned' && organizer.pinnedCollapsed) {
    organizer.setPinnedCollapsed(false);
    opened = true;
  } else if (area?.t === 'group' && organizer.isCollapsed(area.name)) {
    organizer.toggleCollapsed(area.name);
    opened = true;
  } else if (area?.t === 'project') {
    if (!list.serverScope && organizer.isServerCollapsed(ref.server)) {
      organizer.setServerCollapsed(ref.server, false);
      opened = true;
    }
    if (area.other && organizer.isOtherProjectsCollapsed(ref.server)) {
      organizer.setOtherProjectsCollapsed(ref.server, false);
      opened = true;
    }
    if (organizer.isProjectCollapsed(area.id)) {
      organizer.setProjectCollapsed(area.id, false);
      opened = true;
    }
  } else if (area?.t === 'server' && !list.serverScope && area.foldable && organizer.isServerCollapsed(ref.server)) {
    organizer.setServerCollapsed(ref.server, false);
    opened = true;
  }
  for (const a of place?.ancestors ?? []) expand(refOf(a));
  scheduleList();
  // Folds animate open first; the row's place is known even before it is mounted, so one scroll does it.
  setTimeout(() => {
    if (sameRef(selection.peek(), ref)) view?.scrollTo(ref);
  }, opened ? 250 : 50);
}

/** The toggle-in-batch modifier: ⌘ on macOS, Ctrl elsewhere. */
export function batchModifier(e: MouseEvent | KeyboardEvent): boolean {
  return hasBridge() && bridge().platform === 'darwin' ? e.metaKey : e.ctrlKey;
}

/** A click on a session or subagent row: ⌘ toggles it in the batch, ⇧ selects a range, a plain click opens it. */
export function click(ref: SessionRef, e: MouseEvent): void {
  if (batchModifier(e) && !ref.agent) {
    const next = new Set(batch.peek());
    const sel = selection.peek();
    if (!next.size && sel && !sel.agent) next.add(keyOf(sel));
    const k = keyOf(ref);
    if (next.has(k)) next.delete(k);
    else next.add(k);
    batch.value = next;
    anchor = ref;
    return;
  }
  if (e.shiftKey && !ref.agent) {
    const a = anchor ?? selection.peek();
    const range = a ? list.range(a, ref) : null;
    if (range) {
      batch.value = new Set(range.map(keyOf));
      return;
    }
  }
  batch.value = new Set();
  anchor = ref;
  pick(ref);
}

/** The rows an action on `ref` applies to: the batch, in display order, when `ref` is in it. */
export function targets(ref: SessionRef): SessionRef[] {
  const b = batch.peek();
  if (b.size > 1 && b.has(keyOf(ref))) return list.visibleOrder().filter((r) => !r.agent && b.has(keyOf(r)));
  return [{ server: ref.server, session: ref.session }];
}

// ---- actions --------------------------------------------------------------------------------------

export function setPinned(refs: SessionRef[], on: boolean): void {
  organizer.setPinned(refs, on);
}

/** Archiving clears a session away: its process stops too, even mid-turn (no confirmation). */
export function setArchived(refs: SessionRef[], on: boolean): void {
  if (on) for (const r of refs) if (summaryOf(r.server, r.session)?.live) void net.call.stop(r.server, r.session).catch(() => {});
  organizer.setArchived(refs, on);
  const s = selection.peek();
  if (on && s && refs.some((r) => r.server === s.server && r.session === s.session) && organizer.filter !== 'archived') batch.value = new Set();
}

/** PATCHes the tag one session at a time; a server that echoes another tag has no groups. */
export async function setGroup(server: string, ids: string[], tag: string): Promise<void> {
  const want = tag.trim();
  for (const id of ids) {
    const s = (await net.call.update(server, id, { tag })).session;
    if ((s.tag ?? '').trim() !== want) throw new Error(tr("This server doesn't support groups; it needs a newer binaryd with the tag field"));
  }
}

/** Moves sessions into a group ("" = out of any group), per server. */
export function move(refs: SessionRef[], group: string): void {
  const by = new Map<string, string[]>();
  for (const r of refs) if (!r.agent) by.set(r.server, [...(by.get(r.server) ?? []), r.session]);
  for (const [server, ids] of by) {
    if (group) organizer.addGroup(group);
    setGroup(server, ids, group).catch(fail);
  }
}

export async function renameSession(ref: SessionRef): Promise<void> {
  const s = summaryOf(ref.server, ref.session);
  if (!s) return;
  const text = (await prompt({ title: tr('Rename Session'), value: s.title, placeholder: tr('Title'), confirm: tr('Save') }))?.trim();
  if (!text) return;
  try {
    await net.call.update(ref.server, ref.session, { title: text });
  } catch (err) {
    fail(err);
  }
}

export async function newGroup(refs: SessionRef[] = []): Promise<void> {
  const text = (await prompt({
    title: tr('New Group'),
    message: refs.length ? tr('The {0} selected sessions move into this group.', refs.length) : tr("Groups live on the server (the session's tag) and show on every client."),
    placeholder: tr('Group name'),
    confirm: tr('Create'),
  }))?.trim();
  if (!text) return;
  organizer.addGroup(text);
  if (refs.length) move(refs, text);
}

/** Groups span servers: rename the tag wherever it is used. */
export async function renameGroup(old: string): Promise<void> {
  const text = (await prompt({ title: tr('Rename Group'), message: tr('Every session in the group moves to the renamed group.'), value: old, placeholder: tr('Group name'), confirm: tr('Save') }))?.trim();
  if (!text || text === old) return;
  try {
    for (const e of list.servers) {
      const ids = list.sessionsInGroup(e.id, old);
      if (ids.length) await setGroup(e.id, ids, text);
    }
    organizer.renameGroup(old, text);
  } catch (err) {
    fail(err);
  }
}

/** Ungroup: the tag comes off every member on every server. */
export async function ungroup(name: string): Promise<void> {
  try {
    for (const e of list.servers) {
      const ids = list.sessionsInGroup(e.id, name);
      if (ids.length) await setGroup(e.id, ids, '');
    }
    organizer.removeGroup(name);
  } catch (err) {
    fail(err);
  }
}

/** Move Up / Move Down: the shown order with one moved, then the saved groups not shown now. */
export function reorderGroup(name: string, to: number): void {
  const o = list.shownGroups();
  const i = o.indexOf(name);
  if (i < 0 || to < 0 || to >= o.length) return;
  o.splice(i, 1);
  o.splice(to, 0, name);
  organizer.setGroupOrder([...o, ...organizer.groupOrder.filter((g) => !o.includes(g))]);
}

/** Sessions dropped on a zone ('pinned' or 'g:<name>'), or a group dropped on another group's header. */
export function drop(zone: string, data: { sessions?: SessionRef[]; group?: string }): void {
  if (data.sessions?.length) {
    if (zone === 'pinned') setPinned(data.sessions, true);
    else if (zone.startsWith('g:')) {
      move(data.sessions, zone.slice(2));
      // Dragged out of Pinned into a group: it moves there, so it's no longer pinned.
      const pinned = data.sessions.filter((r) => organizer.isPinned(r.server, r.session));
      if (pinned.length) setPinned(pinned, false);
    }
    return;
  }
  const name = data.group;
  const target = zone.startsWith('g:') ? zone.slice(2) : null;
  if (!name || !target || name === target) return;
  // Dropped on a group below it: goes after that group; above: before it.
  const names = list.shownGroups();
  const downward = names.indexOf(name) < names.indexOf(target);
  const order = names.filter((g) => g !== name);
  const at = order.indexOf(target);
  order.splice(at < 0 ? order.length : downward ? at + 1 : at, 0, name);
  organizer.setGroupOrder([...order, ...organizer.groupOrder.filter((g) => !order.includes(g))]);
}

export function stop(refs: SessionRef[]): void {
  for (const r of refs) void net.call.stop(r.server, r.session).catch(fail);
}

export function takeover(ref: SessionRef): void {
  net.call.takeover(ref.server, ref.session).catch(fail);
}

export function copy(text: string): void {
  if (hasBridge()) void bridge().copyText(text);
}

export function showInFinder(path: string): void {
  if (hasBridge()) void bridge().showInFolder(path);
}

/** "This Mac": the server's host is this machine (Finder and default-app actions). */
export function isLocal(server: string): boolean {
  return isLocalUrl(servers.peek().find((s) => s.view.id === server)?.view.url ?? '');
}

export function resumeCommand(s: Summary): string {
  const p = providerOf(s);
  const cmd = p === 'codex' ? 'codex resume' : p === 'agy' ? 'agy --resume' : 'claude --resume';
  const q = /^[A-Za-z0-9_\-./=:@%+,]+$/.test(s.cwd) ? s.cwd : `'${s.cwd.replace(/'/g, `'\\''`)}'`;
  return `cd ${q} && ${cmd} ${nativeId(s)}`;
}

/** + on a group: a new session in it, from the folder of its latest session. */
export function newSessionInGroup(name: string): void {
  let latest: Node | undefined;
  for (const e of list.servers) {
    if (list.serverScope && e.id !== list.serverScope) continue;
    for (const id of list.sessionsInGroup(e.id, name)) {
      const n = e.nodes.get(id)!;
      if (!latest || n.s.updatedAt > latest.s.updatedAt) latest = n;
    }
  }
  newSession({ group: name, template: latest ? refOf(latest) : undefined });
}

/** + on a project: a new session in its folder; a starred project with no sessions becomes where new sessions start. */
export function newSessionInProject(server: string, folder: string): void {
  let latest: Node | undefined;
  const e = list.server(server);
  for (const id of list.projectSessions(server, folder)) {
    const n = e?.nodes.get(id);
    if (n && (!latest || n.s.updatedAt > latest.s.updatedAt)) latest = n;
  }
  if (!latest) {
    sidebarProjects()?.rememberPlace(server, folder);
    newSession();
    return;
  }
  newSession({ template: refOf(latest), folder: folder && folder !== SCRATCH ? folder : undefined });
}

/** Archives every ungrouped session of the project, so it leaves the list; they stay under Archived. */
export function archiveProject(server: string, folder: string, name: string): void {
  const refs = list.projectSessions(server, folder).map((session) => ({ server, session }));
  setArchived(refs, true);
  batch.value = new Set();
  showNotice(tr("Archived {0} sessions of {1}. Show → Archived lists them.", refs.length, name));
}

export async function deleteProject(server: string, folder: string): Promise<void> {
  const ok = await confirm({ message: tr('Delete this project?'), detail: tr('Only the saved project is removed; the folder and its sessions stay.'), confirm: tr('Delete'), destructive: true });
  if (ok) sidebarProjects()?.remove(server, folder);
}

export function openSnippet(n: Node, uuid: string): void {
  batch.value = new Set();
  openAt(refOf(n), uuid);
}

/** The pending chip: toggles the [waiting] status filter and clears the query and agent filter. */
export function togglePendingFilter(): void {
  query.value = '';
  agentFilter.value = null;
  const cur = activityFilter.peek();
  activityFilter.value = cur.size === 1 && cur.has('waiting') ? new Set() : new Set<Activity>(['waiting']);
}

export function hideServer(id: string): void {
  setServerHidden(id, true, servers.peek().map((s) => s.view.id));
}

export function rowViewOnly(server: string, n: Node): boolean {
  return isViewOnly(server, n.s);
}

export const agentPreview = AGENT_PREVIEW;
export type { ListRow };
