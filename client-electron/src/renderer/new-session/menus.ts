// The new-session control bar's menus as native menu items (server, branch,
// group), and the group list. Pure.

import { tr } from '../../shared/i18n.ts';
import type { GitInfo } from '../../shared/wire.ts';
import type { MenuItemSpec } from '../../shared/menu.ts';
import type { StartConfig } from './model.ts';
import { pickerBranches } from './start.ts';

/** Servers shown in the sidebar first, then the hidden ones, marked "(hidden)"; all show when every one is hidden. */
export function serverMenuItems(servers: { id: string; name: string }[], hidden: ReadonlySet<string>, current: string | undefined): MenuItemSpec[] {
  const shown = servers.filter((s) => !hidden.has(s.id));
  const visible = shown.length ? shown : servers;
  const rest = servers.filter((s) => !visible.includes(s));
  return [...visible, ...rest].map((s) => ({
    id: s.id,
    label: hidden.has(s.id) ? tr('{0} (hidden)', s.name) : s.name,
    checked: s.id === current,
  }));
}

export const WORKTREE_ITEM = 'worktree';
export const BRANCH_PREFIX = 'branch:';

/** "Current (main)", the branches, then "New Worktree for Each Session". Ids: `branch:<name>` ("branch:" is Current), `worktree`. */
export function branchMenuItems(c: Pick<StartConfig, 'branch' | 'worktree'>, git: GitInfo | null): MenuItemSpec[] {
  const cur = c.branch ?? '';
  const items: MenuItemSpec[] = [
    { type: 'header', label: tr('Start From') },
    { id: BRANCH_PREFIX, label: tr('Current') + (git?.current ? ` (${git.current})` : ''), checked: cur === '' },
  ];
  for (const b of pickerBranches(git, c.branch)) items.push({ id: BRANCH_PREFIX + b, label: b, checked: cur === b });
  items.push({ type: 'separator' }, { id: WORKTREE_ITEM, label: tr('New Worktree for Each Session'), checked: c.worktree });
  return items;
}

/** Applies a branch menu choice. */
export function applyBranchItem<C extends Pick<StartConfig, 'branch' | 'worktree'>>(c: C, id: string): C {
  if (id === WORKTREE_ITEM) return { ...c, worktree: !c.worktree };
  if (!id.startsWith(BRANCH_PREFIX)) return c;
  const b = id.slice(BRANCH_PREFIX.length);
  return { ...c, branch: b || undefined };
}

export const NO_GROUP = '\u0000none';

export function groupMenuItems(groups: string[], current: string): MenuItemSpec[] {
  return [{ id: NO_GROUP, label: tr('None'), checked: current === '' }, ...groups.map((g) => ({ id: g, label: g, checked: g === current }))];
}
