// The sidebar column (Views/SidebarView.swift): top bar (server scope, search),
// the filter bar, the virtualized session list (a plain class, not a
// component: see list-view.ts), the usage footer's mount point and the
// notice bar.

import { useEffect, useRef } from 'preact/hooks';
import { computed, effect } from '@preact/signals';
import { tr } from '../../shared/i18n.ts';
import type { MenuItemSpec } from '../../shared/menu.ts';
import { list, listVersion, net, organizer, scheduleList, servers } from '../state/servers.ts';
import { pick, searchRequest, selection } from '../state/navigation.ts';
import { sidebarProjects } from '../state/sidebar-projects.ts';
import { keyOf, type ListRow } from '../state/session-list.ts';
import { SessionListView } from './list-view.ts';
import { NotificationInbox } from './notification-inbox.tsx';
import { FilterBar } from './filter-bar.tsx';
import { menuFor } from './menus.ts';
import * as c from './controller.ts';
import { usageFooter } from './slots.ts';
import { Icon, NoticeBar, SearchField, IconButton, showMenu } from '../ui/kit.ts';
import { bridge, hasBridge } from '../ui/bridge.ts';

export let listView: SessionListView | null = null;

/** Moves the selection `d` rows in the list and scrolls it into view (↑ / ↓ in the list; ⌥⌘↑ / ⌥⌘↓ through the app's actions). */
export function stepSelection(d: number): void {
  const next = list.step(selection.peek(), d);
  if (!next) return;
  pick(next);
  listView?.scrollTo(next);
}

/** Switching scope never disconnects a server or replaces the open conversation. */
function ServerSwitcher() {
  void listVersion.value;
  const scope = list.serverScope;
  const current = scope && list.server(scope);
  const state = servers.value.find(s => s.view.id === scope)?.status;
  const label = current ? current.name : tr('All servers');
  const open = async (el: HTMLElement) => {
    const items: MenuItemSpec[] = [{ id: 'all', label: tr('All servers'), checked: !scope }];
    for (const e of list.servers) {
      const stats = list.serverStats(e.id);
      const status = servers.peek().find(s => s.view.id === e.id)?.status.kind;
      const note = status === 'offline' ? tr('Offline') : status === 'connecting' ? tr('Connecting…')
        : stats.busy ? tr('{0} running', stats.busy) : tr('{0} sessions', stats.total);
      items.push({ id: 'server:' + e.id, label: e.name + '  ·  ' + note, checked: scope === e.id });
    }
    items.push({ type: 'separator' });
    if (scope) items.push({ id: 'reconnect', label: tr('Reconnect') });
    items.push({ id: 'manage', label: tr('Manage Servers…') });
    const id = await showMenu(items, el);
    if (id === 'manage') void bridge().openSettings('servers');
    else if (id === 'reconnect' && scope) void net.call.reconnect(scope);
    else if (id === 'all' || id?.startsWith('server:')) c.switchServer(id === 'all' ? null : id.slice(7));
  };
  return (
    <div class="sb-scope">
      <button type="button" class="sb-server" aria-haspopup="menu" title={label} onClick={e => void open(e.currentTarget)}>
        {state ? <span class={'sdot ' + state.kind} /> : <Icon name="server.rack" size={15} />}
        <span class="sb-server-name">{label}</span>
        <Icon name="chevron.down" size={10} />
      </button>
      <span class="fill" />
      <NotificationInbox />
      <IconButton icon="folder.badge.plus" help={tr('New Group…')} onClick={() => void c.newGroup()} />
      <IconButton icon="gearshape.2" help={tr('Sidebar Settings…')} onClick={() => hasBridge() && void bridge().openSettings('sidebar')} />
    </div>
  );
}

function onRow(row: ListRow, act: string, e: MouseEvent | KeyboardEvent): void {
  const org = organizer;
  switch (row.t) {
    case 'session': {
      const ref = { server: row.node.server, session: row.node.s.id };
      if (act === 'matches') {
        list.toggleMatches(row.node);
        scheduleList();
      } else if (act === 'expand') org.setExpanded(ref.server, ref.session, !row.expanded);
      else if (act === 'double') {
        if (!c.batchModifier(e) && !e.shiftKey) void c.renameSession(ref);
      } else c.click(ref, e as MouseEvent);
      return;
    }
    case 'subagent':
      c.click({ server: row.server, session: row.session, agent: row.info.id }, e as MouseEvent);
      return;
    case 'more':
      list.setShowAllAgents(row.parent, row.text === 'all');
      scheduleList();
      return;
    case 'snippet':
      c.openSnippet(row.node, row.snippet.uuid);
      return;
    case 'older':
      list.setShowingOlder(row.server, !row.showing);
      scheduleList();
      return;
    case 'mirrors':
      org.set('showMirrors', true);
      return;
    case 'header': {
      if (act === 'pending') return c.togglePendingFilter();
      if (act === 'new') return row.h === 'group' ? c.newSessionInGroup(row.title) : c.newSessionInProject(row.server!, row.folder!);
      if (act === 'star') {
        const p = sidebarProjects();
        p?.setStarred(row.server!, row.folder!, !p.project(row.server!, row.folder!)?.starred);
        return;
      }
      if (row.h === 'pinned') org.setPinnedCollapsed(!row.collapsed);
      else if (row.h === 'group') org.toggleCollapsed(row.title);
      else if (row.h === 'project') org.setProjectCollapsed(`${row.server}|${row.folder}`, !row.collapsed);
      else if (row.h === 'other') org.setOtherProjectsCollapsed(row.server!, !row.collapsed);
      else if (row.h === 'server') {
        // As in Finder: ⌥-click folds every other server.
        if ((e as MouseEvent).altKey) org.collapseOthers(row.server!, list.servers.map((x) => x.id));
        else org.setServerCollapsed(row.server!, !row.collapsed);
      }
      return;
    }
  }
}

// The inbox can change without any session summary changing. Index it once
// for the visible rows and for rows recycled while scrolling.
const unreadBySession = computed(() => {
  const counts = new Map<string, number>();
  for (const server of servers.value) {
    for (const note of server.unread ?? []) {
      const key = keyOf(server.view.id, note.session);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return counts;
});

export function Sidebar() {
  const host = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const view = new SessionListView(host.current!, list, {
      selected: () => selection.peek(),
      batch: () => c.batch.peek(),
      unreadCount: n => unreadBySession.peek().get(n.key) ?? 0,
      serverName: (id) => list.server(id)?.name ?? '',
      serverStatus: (id) => servers.peek().find((x) => x.view.id === id)?.status ?? { kind: 'connecting' },
      serverInfo: (id) => servers.peek().find((x) => x.view.id === id)?.info,
      serverUrl: (id) => servers.peek().find((x) => x.view.id === id)?.view.url ?? '',
      multiServer: () => !list.serverScope && list.servers.length > 1,
      viewOnly: (server, n) => c.rowViewOnly(server, n),
      canStar: () => !!sidebarProjects(),
      dragTargets: (ref) => c.targets(ref),
      act: onRow,
      menu: (row, e, anchor) => {
        const m = menuFor(row);
        if (!m) return;
        void showMenu(m.items, anchor ?? { x: e.clientX, y: e.clientY }).then((id) => id && m.run(id));
      },
      drop: (zone, data) => c.drop(zone, data),
      wantSubagents: (n) => c.wantSubagents(n),
      step: stepSelection,
    });
    listView = view;
    c.attachView(view);
    const stopSidebar = c.startSidebar();
    const stops = [
      // Repaint on list, server, selection and batch changes.
      effect(() => {
        void listVersion.value;
        void servers.value;
        void selection.value;
        void c.batch.value;
        view.request();
      }),
      effect(() => {
        if (searchRequest.value) {
          search.current?.focus();
          search.current?.select();
        }
      }),
    ];
    return () => {
      stops.forEach((f) => f());
      stopSidebar();
      c.attachView(null);
      listView = null;
    };
  }, []);
  void listVersion.value;
  const Usage = usageFooter.value;
  const searching = c.searchRunning.value && list.searchScope !== 'titles';
  return (
    <aside class={searching ? 'sidebar finding' : 'sidebar'}>
      <div class="titlebar drag" />
      <ServerSwitcher />
      <div class="sb-top">
        <SearchField
          ref={search}
          value={c.query.value}
          placeholder={tr('Search titles, folders, content, groups')}
          onValue={(q) => (c.query.value = q)}
          onKeyDown={(e) => listView?.searchKey(e)}
          onBlur={() => listView?.clearCursor()}
          onEscape={(e) => (e.currentTarget as HTMLElement | null)?.blur?.()}
        />
        {searching && <span class="sb-progress" role="status" aria-label={tr('Searching…')} />}
      </div>
      <FilterBar />
      <div class="list" ref={host} />
      <div class="sb-usage">{Usage && <Usage />}</div>
      {c.notice.value && <NoticeBar text={c.notice.value} onDismiss={() => (c.notice.value = null)} />}
    </aside>
  );
}
