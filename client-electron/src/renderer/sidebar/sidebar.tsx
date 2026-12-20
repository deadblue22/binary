// The sidebar column (Views/SidebarView.swift): top bar (search, Show menu),
// the filter bar, the virtualized session list (a plain class, not a
// component: see list-view.ts), the usage footer's mount point and the
// notice bar.

import { useEffect, useRef } from 'preact/hooks';
import { effect } from '@preact/signals';
import { tr } from '../../shared/i18n.ts';
import type { MenuItemSpec } from '../../shared/menu.ts';
import { list, listVersion, organizer, scheduleList, servers } from '../state/servers.ts';
import { pick, searchRequest, selection } from '../state/navigation.ts';
import { hiddenServers, setServerHidden } from '../state/server-visibility.ts';
import { sidebarProjects } from '../state/sidebar-projects.ts';
import { FILTERS, SORTS, type SessionFilter, type SessionSort } from '../state/sidebar-organizer.ts';
import type { ListRow } from '../state/session-list.ts';
import { SessionListView } from './list-view.ts';
import { FilterBar } from './filter-bar.tsx';
import { menuFor } from './menus.ts';
import * as c from './controller.ts';
import { usageFooter } from './slots.ts';
import { Icon, NoticeBar, SearchField, Spinner, cx, showMenu } from '../ui/kit.ts';
import { bridge, hasBridge } from '../ui/bridge.ts';

export let listView: SessionListView | null = null;

const filterLabel = (f: SessionFilter) => (f === 'recent' ? tr('Recent') : f === 'followUp' ? tr('Follow-up') : f === 'all' ? tr('All') : tr('Archived'));
const sortLabel = (s: SessionSort) => (s === 'updated' ? tr('Recent Activity') : s === 'created' ? tr('Created') : s === 'title' ? tr('Title') : tr('Project Folder'));

/** Moves the selection `d` rows in the list and scrolls it into view (↑ / ↓ in the list; ⌥⌘↑ / ⌥⌘↓ through the app's actions). */
export function stepSelection(d: number): void {
  const next = list.step(selection.peek(), d);
  if (!next) return;
  pick(next);
  listView?.scrollTo(next);
}

async function openShowMenu(el: HTMLElement): Promise<void> {
  const o = organizer;
  const ss = servers.peek();
  const all = ss.map((s) => s.view.id);
  const hidden = hiddenServers.peek();
  const items: MenuItemSpec[] = [{ type: 'header', label: tr('Show') }];
  for (const f of FILTERS) items.push({ id: 'filter:' + f, label: filterLabel(f), checked: o.filter === f });
  items.push({ type: 'separator' }, { id: 'mirrors', label: tr('Show Copies from Other Servers'), checked: o.showMirrors });
  if (ss.length > 1) {
    items.push({ type: 'header', label: tr('Servers in Sidebar') });
    // Not disabled for the last one shown (a disabled item looks unchecked); hiding it is ignored.
    for (const s of ss) items.push({ id: 'server:' + s.view.id, label: s.view.name || s.info?.name || s.view.url, checked: !hidden.has(s.view.id) });
    items.push({ type: 'separator' });
  }
  items.push(
    { id: 'hideExternalHistory', label: tr('Hide External History'), checked: o.hideExternalHistory },
    { id: 'showStatusTags', label: tr('Show Status Tags'), checked: o.showStatusTags },
    { id: 'showAgentIcons', label: tr('Show Agent Icons'), checked: o.showAgentIcons },
    { id: 'statusOnAgentIcon', label: tr('Show Status on Agent Icons'), checked: o.statusOnAgentIcon, enabled: o.showAgentIcons },
    { id: 'keepUnseenInFollowUp', label: tr('Keep Unseen Done Sessions in Follow-up'), checked: o.keepUnseenInFollowUp },
    { id: 'grouping', label: tr('Ungrouped Sessions by Project'), checked: o.grouping === 'project' },
    { type: 'header', label: tr('Sort') },
  );
  for (const s of SORTS) items.push({ id: 'sort:' + s, label: sortLabel(s), checked: o.sort === s });
  items.push({ type: 'separator' });
  if (ss.length) items.push({ id: 'newGroup', label: tr('New Group…') });
  if (ss.some((s) => s.info?.agents)) items.push({ id: 'agents', label: tr('Agent settings…') });
  const id = await showMenu(items, el);
  if (!id) return;
  // Choosing Show, Sort or grouping turns Activity View off.
  if (id.startsWith('filter:')) {
    o.set('activityView', false);
    c.activityFilter.value = new Set();
    o.set('filter', id.slice(7) as SessionFilter);
  } else if (id.startsWith('sort:')) {
    o.set('activityView', false);
    o.set('sort', id.slice(5) as SessionSort);
  } else if (id === 'grouping') {
    o.set('activityView', false);
    o.set('grouping', o.grouping === 'project' ? 'groups' : 'project');
  } else if (id.startsWith('server:')) {
    const sid = id.slice(7);
    setServerHidden(sid, !hidden.has(sid), all);
  } else if (id === 'mirrors') o.set('showMirrors', !o.showMirrors);
  else if (id === 'newGroup') void c.newGroup();
  else if (id === 'agents') {
    if (hasBridge()) void bridge().openSettings('agents');
  } else if (id === 'hideExternalHistory' || id === 'showStatusTags' || id === 'showAgentIcons' || id === 'statusOnAgentIcon' || id === 'keepUnseenInFollowUp') o.set(id, !o[id]);
}

function onRow(row: ListRow, act: string, e: MouseEvent | KeyboardEvent): void {
  const org = organizer;
  switch (row.t) {
    case 'session': {
      const ref = { server: row.node.server, session: row.node.s.id };
      if (act === 'expand') org.setExpanded(ref.server, ref.session, !row.expanded);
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

export function Sidebar() {
  const host = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const view = new SessionListView(host.current!, list, {
      selected: () => selection.peek(),
      batch: () => c.batch.peek(),
      serverName: (id) => list.server(id)?.name ?? '',
      serverStatus: (id) => servers.peek().find((x) => x.view.id === id)?.status ?? { kind: 'connecting' },
      serverInfo: (id) => servers.peek().find((x) => x.view.id === id)?.info,
      serverUrl: (id) => servers.peek().find((x) => x.view.id === id)?.view.url ?? '',
      multiServer: () => list.servers.length > 1,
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
  const o = organizer;
  const plain = o.plain;
  const Usage = usageFooter.value;
  const help = o.grouping === 'project'
    ? tr('Showing {0} · by project · sorted by {1}', filterLabel(o.filter), sortLabel(o.sort))
    : tr('Showing {0} · sorted by {1}', filterLabel(o.filter), sortLabel(o.sort));
  return (
    <aside class="sidebar">
      <div class="titlebar drag" />
      <div class="sb-top">
        <SearchField
          ref={search}
          value={c.query.value}
          placeholder={tr('Search titles, folders, content, groups')}
          onValue={(q) => (c.query.value = q)}
          onEscape={(e) => (e.currentTarget as HTMLElement | null)?.blur?.()}
        />
        {c.searchRunning.value && <Spinner mini class="sb-spin" />}
        <button class={cx('sb-show', !plain && 'on')} title={help} aria-label={help} aria-haspopup="menu" onClick={(e) => void openShowMenu(e.currentTarget as HTMLElement)}>
          <Icon name={plain ? 'line.3.horizontal.decrease.circle' : 'line.3.horizontal.decrease.circle.fill'} size={17} />
        </button>
      </div>
      <FilterBar />
      <div class="list" ref={host} />
      <div class="sb-usage">{Usage && <Usage />}</div>
      {c.notice.value && <NoticeBar text={c.notice.value} onDismiss={() => (c.notice.value = null)} />}
    </aside>
  );
}
