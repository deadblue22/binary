// The sidebar's context menus (SidebarView.swift sessionMenu, group, pinned,
// server and project header menus), as native menus from the UI kit. Each
// builder returns the items and a function that runs the chosen id.

import { tr } from '../../shared/i18n.ts';
import type { MenuItemSpec } from '../../shared/menu.ts';
import { list, organizer, net, servers, summaryOf } from '../state/servers.ts';
import { newSession, type SessionRef } from '../state/navigation.ts';
import { sidebarProjects } from '../state/sidebar-projects.ts';
import { groupOf, nativeId, SCRATCH, type ListRow } from '../state/session-list.ts';
import { canHideServer } from '../state/server-visibility.ts';
import * as c from './controller.ts';

export interface Menu {
  items: MenuItemSpec[];
  run(id: string): void;
}

const sep: MenuItemSpec = { type: 'separator' };

function sessionMenu(ref: SessionRef): Menu {
  const refs = c.targets(ref);
  const multi = refs.length > 1;
  const sums = refs.map((r) => summaryOf(r.server, r.session)).filter((s) => !!s);
  const items: MenuItemSpec[] = [];
  if (multi) items.push({ type: 'header', label: tr('{0} sessions selected', refs.length) });
  const allPinned = refs.every((r) => organizer.isPinned(r.server, r.session));
  items.push({ id: 'pin', label: allPinned ? tr('Unpin') : tr('Pin') });
  const groups = organizer.orderedGroups(list.groupsInUse());
  items.push({
    type: 'submenu', label: tr('Move to Group'), items: [
      ...groups.map((g) => {
        const here = sums.length > 0 && sums.every((s) => groupOf(s) === g);
        return here ? { id: 'move:' + g, label: g, checked: true, enabled: false } : { id: 'move:' + g, label: g };
      }),
      ...(groups.length ? [sep] : []),
      { id: 'newGroup', label: tr('New Group…') },
    ],
  });
  if (sums.some((s) => groupOf(s))) items.push({ id: 'ungroup', label: tr('Remove from Group') });
  const allArchived = refs.every((r) => organizer.isArchived(r.server, r.session));
  items.push({ id: 'archive', label: allArchived ? tr('Unarchive') : tr('Archive') });
  const s = summaryOf(ref.server, ref.session);
  if (multi) {
    // The batch can span servers: each stops on its own server.
    const live = refs.filter((r) => summaryOf(r.server, r.session)?.live);
    if (live.length) items.push(sep, { id: 'stopAll', label: tr('Stop {0} Processes', live.length) });
    items.push(sep, { id: 'clear', label: tr('Clear Selection') });
  } else if (s) {
    items.push(sep, { id: 'rename', label: tr('Rename…') }, { id: 'child', label: tr('New Child Session') }, { id: 'copyId', label: tr('Copy Session ID') },
      { id: 'copyResume', label: tr('Copy Resume Command') }, { id: 'copyCwd', label: tr('Copy Working Directory') });
    if (c.isLocal(ref.server)) items.push({ id: 'finder', label: tr('Show in Finder') });
    if (s.external?.busy && !s.external.background) items.push({ id: 'takeover', label: tr('Take Over and Interrupt') });
    if (s.live) items.push(sep, { id: 'stop', label: tr('Stop Process') });
  }
  return {
    items,
    run: (id) => {
      if (id === 'pin') c.setPinned(refs, !allPinned);
      else if (id.startsWith('move:')) c.move(refs, id.slice(5));
      else if (id === 'newGroup') void c.newGroup(refs);
      else if (id === 'ungroup') c.move(refs, '');
      else if (id === 'archive') c.setArchived(refs, !allArchived);
      else if (id === 'stopAll') c.stop(refs.filter((r) => summaryOf(r.server, r.session)?.live));
      else if (id === 'clear') c.batch.value = new Set();
      else if (!s) return;
      else if (id === 'rename') void c.renameSession(ref);
      else if (id === 'child') newSession({ parent: { server: ref.server, session: ref.session } });
      else if (id === 'copyId') c.copy(nativeId(s));
      else if (id === 'copyResume') c.copy(c.resumeCommand(s));
      else if (id === 'copyCwd') c.copy(s.cwd);
      else if (id === 'finder') c.showInFinder(s.cwd);
      else if (id === 'takeover') c.takeover(ref);
      else if (id === 'stop') c.stop([ref]);
    },
  };
}

function groupMenu(name: string, collapsed: boolean): Menu {
  const order = list.shownGroups();
  const i = Math.max(0, order.indexOf(name));
  return {
    items: [
      { id: 'new', label: tr('New Session in Group') }, sep,
      { id: 'rename', label: tr('Rename Group…') },
      { id: 'up', label: tr('Move Up'), enabled: i > 0 },
      { id: 'down', label: tr('Move Down'), enabled: i < order.length - 1 }, sep,
      { id: 'newGroup', label: tr('New Group…') },
      { id: 'fold', label: collapsed ? tr('Expand') : tr('Collapse') }, sep,
      { id: 'ungroup', label: tr('Ungroup') },
    ],
    run: (id) => {
      if (id === 'new') c.newSessionInGroup(name);
      else if (id === 'rename') void c.renameGroup(name);
      else if (id === 'up') c.reorderGroup(name, i - 1);
      else if (id === 'down') c.reorderGroup(name, i + 1);
      else if (id === 'newGroup') void c.newGroup();
      else if (id === 'fold') organizer.toggleCollapsed(name);
      else if (id === 'ungroup') void c.ungroup(name);
    },
  };
}

function serverMenu(id: string, collapsed: boolean): Menu {
  const shown = list.servers.map((e) => e.id);
  const all = servers.peek().map((s) => s.view.id);
  const multi = shown.length > 1;
  const items: MenuItemSpec[] = [{ id: 'fold', label: collapsed ? tr('Expand') : tr('Collapse') }];
  if (multi) items.push({ id: 'others', label: tr('Collapse Others') }, { id: 'all', label: tr('Expand All') });
  items.push(sep, { id: 'reconnect', label: tr('Reconnect') }, { id: 'newGroup', label: tr('New Group…') });
  if (multi && canHideServer(id, all)) items.push(sep, { id: 'hide', label: tr('Hide from Sidebar') });
  return {
    items,
    run: (k) => {
      if (k === 'fold') organizer.setServerCollapsed(id, !collapsed);
      else if (k === 'others') organizer.collapseOthers(id, shown);
      else if (k === 'all') organizer.expandAll(shown);
      else if (k === 'reconnect') void net.call.reconnect(id);
      else if (k === 'newGroup') void c.newGroup();
      else if (k === 'hide') c.hideServer(id);
    },
  };
}

function projectMenu(server: string, folder: string, name: string, collapsed: boolean): Menu {
  const p = sidebarProjects();
  const saved = p?.project(server, folder);
  const starred = !!saved?.starred;
  const hasFolder = !!folder && folder !== SCRATCH;
  const pid = `${server}|${folder}`;
  const items: MenuItemSpec[] = [{ id: 'new', label: tr('New Session in Project') }, sep];
  if (hasFolder) {
    if (p) {
      items.push({ id: 'star', label: starred ? tr('Unstar') : tr('Star') });
      items.push({ id: 'edit', label: saved ? tr('Edit Project…') : tr('Save as Project…') }, sep);
    }
    items.push({ id: 'copy', label: tr('Copy Path') });
    if (c.isLocal(server)) items.push({ id: 'finder', label: tr('Show in Finder') });
    items.push(sep);
  }
  items.push({ id: 'fold', label: collapsed ? tr('Expand') : tr('Collapse') }, sep, { id: 'archive', label: tr("Archive Project's Sessions") });
  if (saved) items.push({ id: 'delete', label: tr('Delete Saved Project…') });
  return {
    items,
    run: (id) => {
      if (id === 'new') c.newSessionInProject(server, folder);
      else if (id === 'star') p?.setStarred(server, folder, !starred);
      else if (id === 'edit') p?.edit(server, folder);
      else if (id === 'copy') c.copy(folder);
      else if (id === 'finder') c.showInFinder(folder);
      else if (id === 'fold') organizer.setProjectCollapsed(pid, !collapsed);
      else if (id === 'archive') c.archiveProject(server, folder, name);
      else if (id === 'delete') void c.deleteProject(server, folder);
    },
  };
}

/** The menu for a row (context menu, or a header's … button); null when the row has none. */
export function menuFor(row: ListRow): Menu | null {
  switch (row.t) {
    case 'session':
      return sessionMenu({ server: row.node.server, session: row.node.s.id });
    case 'subagent':
      return { items: [{ id: 'copy', label: tr('Copy Subagent ID') }], run: () => c.copy(row.info.id) };
    case 'header': {
      const fold = { id: 'fold', label: row.collapsed ? tr('Expand') : tr('Collapse') };
      if (row.h === 'pinned') return { items: [fold], run: () => organizer.setPinnedCollapsed(!row.collapsed) };
      if (row.h === 'group') return groupMenu(row.title, row.collapsed);
      if (row.h === 'server') return serverMenu(row.server!, row.collapsed);
      if (row.h === 'project') return projectMenu(row.server!, row.folder!, row.title, row.collapsed);
      if (row.h === 'other') return { items: [fold], run: () => organizer.setOtherProjectsCollapsed(row.server!, !row.collapsed) };
      return null;
    }
    default:
      return null;
  }
}
