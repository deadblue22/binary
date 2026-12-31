import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SessionListModel, projectFolder, projectNames, SCRATCH, sessionActivity, type ListRow, type Node } from '../src/renderer/state/session-list.ts';
import { Organizer } from '../src/renderer/state/sidebar-organizer.ts';
import type { Summary, Layout } from '../src/shared/wire.ts';

const NOW = Date.parse('2026-12-21T12:00:00Z');
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const SEC = 1000;
const MIN = 60_000;
const DAY = 86_400_000;

function sum(id: string, o: Partial<Summary> = {}): Summary {
  return { id, title: id, cwd: '/w', project: 'w', createdAt: ago(10 * DAY), updatedAt: ago(10 * MIN), state: 'idle', live: false,
    permissionMode: 'default', pending: 0, messages: 1, managed: true, ...o };
}
const layout = (o: Partial<Layout> = {}): Layout => ({ pinned: [], archived: [], groupOrder: [], projects: [], at: { pinned: 1, archived: 1, groupOrder: 1, projects: 0 }, ...o });

function model(servers: { id: string; name: string; os?: string }[] = [{ id: 'A', name: 'This Mac' }, { id: 'B', name: 'Remote' }]) {
  let t = NOW;
  const org = new Organizer({ now: () => t });
  const m = new SessionListModel(org, { now: () => t });
  m.setServers(servers);
  for (const s of servers) m.setOnline(s.id, true);
  return { m, org, at: (x: number) => (t = x), now: () => t };
}

function describe(rows: ListRow[]): string[] {
  return rows.map((r) => {
    switch (r.t) {
      case 'header':
        return `# ${r.title}${r.collapsed ? ' (folded)' : ''}`;
      case 'session':
        return `${'  '.repeat(r.depth)}${r.node.s.id}${r.kids ? ` (${r.kids})` : ''}`;
      case 'subagent':
        return `${'  '.repeat(r.depth)}@${r.info.id}`;
      case 'more':
        return `${'  '.repeat(r.depth)}more ${r.text}`;
      case 'loading':
        return `${'  '.repeat(r.depth)}loading`;
      case 'snippet':
        return `  > ${r.snippet.text}`;
      case 'older':
        return `older ${r.count}${r.showing ? ' showing' : ''}`;
      case 'mirrors':
        return `mirrors ${r.count} ${r.hosts.join(',')}`;
      case 'empty':
        return `empty ${r.text}`;
    }
  });
}
const all = (m: SessionListModel) => describe(m.rows(0, m.count()));
const ids = (m: SessionListModel) => m.rows(0, m.count()).filter((r) => r.t === 'session').map((r) => (r as { node: Node }).node.s.id);

test('grouped like the Swift sidebar: pinned and groups merged across servers, then each server; older ones hidden', () => {
  const { m, org } = model();
  m.setSessions('A', [
    sum('a1', { updatedAt: ago(5 * MIN) }),
    sum('a2', { updatedAt: ago(2 * MIN), tag: 'Review' }),
    sum('a3', { updatedAt: ago(4 * DAY) }),
    sum('a4', { updatedAt: ago(4 * DAY), title: '[waiting on CI] PR 12' }),
    sum('a5', { updatedAt: ago(1 * MIN) }),
  ]);
  m.setSessions('B', [sum('b1', { updatedAt: ago(3 * MIN), tag: 'Review' }), sum('b2', { updatedAt: ago(6 * DAY), live: true })]);
  org.receive('A', layout({ pinned: ['a5'] }));
  assert.deepEqual(all(m), ['# Pinned', 'a5', '# Review', 'a2', 'b1', '# This Mac', 'a1', 'a4', 'older 1', '# Remote', 'b2']);
  // Show more lists them; not saved.
  m.setShowingOlder('A', true);
  assert.deepEqual(all(m).slice(5, 10), ['# This Mac', 'a1', 'a3', 'a4', 'older 1 showing']);
});

test('pinned sessions appear only in Pinned and leave an empty group beside archived members', () => {
  const { m, org } = model();
  org.set('grouping', 'project');
  org.setPinnedCollapsed(true);
  m.setSessions('B', [
    sum('6111', { tag: 'Pending', updatedAt: ago(MIN) }),
    sum('6119', { tag: 'Pending' }),
    sum('6092', { tag: 'Pending' }),
  ]);
  org.receive('B', layout({ pinned: ['6111', '6119'], archived: ['6092'], groupOrder: ['Pending'] }));
  const first = { server: 'B', session: '6111' };
  const second = { server: 'B', session: '6119' };
  assert.deepEqual(all(m).slice(0, 3), ['# Pinned (folded)', '# Pending', 'empty drop']);
  assert.deepEqual(ids(m), []);
  assert.deepEqual(m.placeOf(first)?.area, { t: 'pinned' });
  assert.equal(m.indexOf(first), -1);
  org.setPinnedCollapsed(false);
  assert.deepEqual(all(m).slice(0, 5), ['# Pinned', '6111', '6119', '# Pending', 'empty drop']);
  assert.deepEqual(m.visibleOrder(), [first, second]);
  assert.equal(m.indexOf(first), 1);
  org.toggleCollapsed('Pending');
  assert.deepEqual(ids(m), ['6111', '6119']);
  org.setPinnedCollapsed(true);
  assert.deepEqual(all(m).slice(0, 2), ['# Pinned (folded)', '# Pending (folded)']);
  org.toggleCollapsed('Pending');
  org.setPinned([first, second], false);
  assert.deepEqual(all(m).slice(0, 3), ['# Pending', '6111', '6119']);
  org.setArchived([first, second], true);
  assert.deepEqual(all(m).slice(0, 2), ['# Pending', 'empty drop']);
  m.setServerScope('A');
  assert.deepEqual(m.shownGroups(), []);
  m.upsert('A', sum('local', { tag: 'Pending', updatedAt: ago(7 * DAY) }));
  assert.deepEqual(m.shownGroups(), ['Pending']);
  m.upsert('A', sum('local'));
  assert.deepEqual(m.shownGroups(), []);
});

test('a pinned group tree is visited once by arrows, range selection and search', () => {
  const { m, org } = model();
  const root = { server: 'A', session: 'root' };
  const kid = { server: 'A', session: 'kid' };
  const last = { server: 'B', session: 'last' };
  m.setSessions('A', [sum('root', { tag: 'G' }), sum('kid', { tag: 'G', parentId: 'root' })]);
  m.setSessions('B', [sum('last')]);
  org.setPinned([root], true);
  org.setExpanded('A', 'root', true);
  assert.deepEqual(ids(m), ['root', 'kid', 'last']);
  assert.deepEqual(m.range(root, last), [root, kid, last]);
  assert.deepEqual(m.step(kid, 1), last);
  assert.deepEqual(m.step(last, -1), kid);
  org.setPinnedCollapsed(true);
  assert.deepEqual(ids(m), ['last']);
  assert.deepEqual(m.shownGroups(), ['G']);
  org.setPinnedCollapsed(false);
  m.setQuery('root');
  assert.deepEqual(ids(m), ['root']);
  assert.deepEqual(m.visibleOrder(), [root]);
});

test('Recent keeps pinned, live, busy, waiting, recent and open-status sessions; the rest count as older', () => {
  const { m, org } = model([{ id: 'A', name: 'A' }]);
  const old = ago(5 * DAY);
  m.setSessions('A', [
    sum('pinned', { updatedAt: old }), sum('live', { updatedAt: old, live: true }), sum('running', { updatedAt: old, state: 'running' }),
    sum('waiting', { updatedAt: old, pending: 1 }), sum('recent', { updatedAt: ago(2 * DAY) }), sum('open', { updatedAt: old, title: '[todo] x' }),
    sum('done', { updatedAt: old, title: '[done] x' }), sum('stale', { updatedAt: old }),
  ]);
  org.receive('A', layout({ pinned: ['pinned'] }));
  assert.deepEqual(ids(m).sort(), ['live', 'open', 'pinned', 'recent', 'running', 'waiting']);
  assert.equal(m.server('A')!.older, 2);
  // All lists every one; no older line.
  org.set('filter', 'all');
  assert.equal(ids(m).length, 8);
  assert.ok(!all(m).some((r) => r.startsWith('older')));
});

test('the 3-day window closes by itself, one session at a time (timer)', () => {
  const { m, at } = model([{ id: 'A', name: 'A' }]);
  m.setSessions('A', [sum('x', { updatedAt: ago(3 * DAY - MIN) }), sum('y', { updatedAt: ago(MIN) })]);
  assert.deepEqual(ids(m), ['y', 'x']);
  at(NOW + 2 * MIN);
  assert.equal(m.tick(), true);
  assert.deepEqual(ids(m), ['y']);
  assert.equal(m.server('A')!.older, 1);
});

test('Follow-up drops done titles, unless kept while unseen', () => {
  const { m, org } = model([{ id: 'A', name: 'A' }]);
  m.setSessions('A', [
    sum('open', { title: '[review] a' }), sum('plain'), sum('done', { title: '[done] b', seenAt: ago(5 * MIN), updatedAt: ago(1 * MIN) }),
    sum('seen', { title: '[已完成] c', seenAt: ago(0), updatedAt: ago(2 * MIN) }),
  ]);
  org.set('filter', 'followUp');
  assert.deepEqual(ids(m).sort(), ['open', 'plain']);
  org.set('keepUnseenInFollowUp', true);
  assert.deepEqual(ids(m).sort(), ['done', 'open', 'plain']);
});

test('archived sessions leave the list unless waiting; the Archived filter lists only them, flat', () => {
  const { m, org } = model([{ id: 'A', name: 'A' }]);
  m.setSessions('A', [sum('x', { updatedAt: ago(20 * MIN) }), sum('y', { updatedAt: ago(30 * MIN) }), sum('z', { updatedAt: ago(40 * MIN) })]);
  org.receive('A', layout({ archived: ['z'] }));
  assert.deepEqual(ids(m), ['x', 'y']);
  m.upsert('A', sum('y', { updatedAt: ago(10 * MIN) }));
  assert.deepEqual(ids(m), ['y', 'x']);
  m.upsert('A', sum('z', { updatedAt: ago(40 * MIN), pending: 1, state: 'waiting' }));
  assert.deepEqual(ids(m), ['y', 'x', 'z']);
  org.set('filter', 'archived');
  assert.deepEqual(all(m), ['# A', 'z']);
  org.setArchived([{ server: 'A', session: 'z' }], false);
  assert.deepEqual(all(m), ['# A', 'empty archived']);
});

test('Archived folds a server including its footer, but scope and search can still reach it', () => {
  const { m, org } = model();
  const ref = { server: 'B', session: 'saved' };
  m.setSessions('B', [sum('saved')]);
  org.setArchived([ref], true);
  org.set('filter', 'archived');
  assert.deepEqual(all(m), ['# This Mac', 'empty archived', '# Remote', 'saved']);
  org.setServerCollapsed('B', true);
  assert.deepEqual(all(m), ['# This Mac', 'empty archived', '# Remote (folded)']);
  assert.equal(m.indexOf(ref), -1);
  assert.deepEqual(m.placeOf(ref)?.area, { t: 'server', foldable: true });
  org.setServerCollapsed('A', true);
  m.setActivity(['idle']);
  m.upsert('B', sum('saved', { title: 'Saved item' }));
  assert.deepEqual(all(m), ['# This Mac (folded)', '# Remote (folded)']);
  m.setServerScope('B');
  assert.deepEqual(all(m), ['saved']);
  m.setServerScope(null);
  m.setQuery('saved');
  assert.deepEqual(ids(m), ['saved']);
  assert.deepEqual(m.placeOf(ref)?.area, { t: 'server', foldable: false });
  m.setQuery('');
  assert.deepEqual(ids(m), []);
  org.setServerCollapsed('B', false);
  assert.deepEqual(all(m), ['# This Mac (folded)', '# Remote', 'saved']);
  assert.equal(m.indexOf(ref), 2);
});

test('children nest under their parent, folded; expanding shows them, with tree positions', () => {
  const { m, org } = model([{ id: 'A', name: 'A' }]);
  m.setSessions('A', [sum('p'), sum('c1', { parentId: 'p', pending: 2, updatedAt: ago(1 * MIN) }), sum('c2', { parentId: 'p', updatedAt: ago(2 * MIN) }), sum('g', { parentId: 'c1', state: 'running' })]);
  const p = m.rows(0, m.count()).find((r) => r.t === 'session' && r.node.s.id === 'p');
  assert.ok(p && p.t === 'session' && p.kids === 2 && p.childPending === 2 && !p.expanded);
  assert.deepEqual(all(m), ['# A', 'p (2)']);
  org.setExpanded('A', 'p', true);
  assert.deepEqual(all(m), ['# A', 'p (2)', '  c1 (1)', '  c2']);
  org.setExpanded('A', 'c1', true);
  assert.deepEqual(all(m), ['# A', 'p (2)', '  c1 (1)', '    g', '  c2']);
  const rows = m.rows(0, m.count());
  const pos = rows.filter((r) => r.t === 'session' && r.depth).map((r) => r.t === 'session' && [r.node.s.id, r.pos!.isLast, r.pos!.continues.join()]);
  assert.deepEqual(pos, [['c1', false, ''], ['g', true, 'true'], ['c2', true, '']]);
  // A grandchild's busy and pending count on the root while folded.
  org.setExpanded('A', 'p', false);
  const p2 = m.rows(0, m.count())[1];
  assert.ok(p2.t === 'session' && p2.childPending === 2);
  assert.equal(m.server('A')!.busy, 1);
});

test('children are not filtered by the Recent window; pinned, other-group and other-folder children stand on their own', () => {
  const { m, org } = model([{ id: 'A', name: 'A' }]);
  m.setSessions('A', [
    sum('p', { updatedAt: ago(MIN), cwd: '/r' }),
    sum('old', { parentId: 'p', updatedAt: ago(9 * DAY), cwd: '/r' }),
    sum('pin', { parentId: 'p', cwd: '/r' }),
    sum('grp', { parentId: 'p', tag: 'G', cwd: '/r' }),
    sum('far', { parentId: 'p', cwd: '/elsewhere' }),
  ]);
  org.receive('A', layout({ pinned: ['pin'] }));
  org.setExpanded('A', 'p', true);
  assert.deepEqual(all(m), ['# Pinned', 'pin', '# G', 'grp', '# A', 'p (2)', '  far', '  old', 'older 1']);
  // By project, a child in another folder is on its own (in its project's section).
  org.set('grouping', 'project');
  // With no starred folders all projects live directly under the server.
  assert.deepEqual(all(m).slice(4), ['# A', '# r', 'p (1)', '  old', '# elsewhere', 'far', 'older 1']);
});

test('server scope filters all areas, counts, search and activity without unloading other servers', () => {
  const { m, org } = model();
  for (const server of ['A', 'B']) {
    m.setSessions(server, [sum(server+'1'), sum(server+'2', { tag: 'G' }), sum(server+'3')]);
    org.receive(server, layout({ pinned: [server+'1'] }));
  }
  org.setServerCollapsed('B', true);
  m.setServerScope('B');
  assert.deepEqual(all(m), ['# Pinned', 'B1', '# G', 'B2', '# Ungrouped', 'B3']);
  assert.equal(m.activityCounts.get('idle'), 3);
  assert.equal(m.server('A')?.nodes.size, 3);
  m.setQuery('1');
  assert.deepEqual(all(m), ['B1']);
  m.setQuery('');
  org.set('activityView', true);
  assert.deepEqual(all(m).filter(x => !x.startsWith('#')), ['B1','B2','B3']);
  m.upsert('A', sum('A4'));
  assert.equal(m.activityCounts.get('idle'), 3);
  m.setServers([{ id: 'A', name: 'This Mac' }]);
  assert.equal(m.serverScope, null);
  assert.equal(m.activityCounts.get('idle'), 4);
});

test('nesting stops at four levels, and ancestor cycles do not hang', () => {
  const { m, org } = model([{ id: 'A', name: 'A' }]);
  const chain = ['n0', 'n1', 'n2', 'n3', 'n4', 'n5'];
  m.setSessions('A', chain.map((id, i) => sum(id, { parentId: i ? chain[i - 1] : undefined, updatedAt: ago((i + 1) * MIN) })));
  for (const id of chain) org.setExpanded('A', id, true);
  assert.deepEqual(ids(m), ['n0', 'n1', 'n2', 'n3', 'n4']);
  m.upsert('A', sum('n0', { parentId: 'n5' }));
  assert.ok(m.count() > 0);
  // a and b point at each other: one of them is listed, the other under it.
  const c = model([{ id: 'A', name: 'A' }]);
  c.m.setSessions('A', [sum('a', { parentId: 'b' }), sum('b', { parentId: 'a' })]);
  assert.equal(ids(c.m).length, 1);
});

test('a parent changing group re-places its children; an archived child no longer nests', () => {
  const { m, org } = model([{ id: 'A', name: 'A' }]);
  m.setSessions('A', [sum('p'), sum('c', { parentId: 'p' })]);
  assert.deepEqual(all(m), ['# A', 'p (1)']);
  m.upsert('A', sum('p', { tag: 'G' }));
  assert.deepEqual(all(m), ['# G', 'p', '# A', 'c']);
  m.upsert('A', sum('c', { tag: 'G', parentId: 'p' }));
  assert.deepEqual(all(m), ['# G', 'p (1)', '# A', 'empty recent']);
  org.setArchived([{ server: 'A', session: 'c' }], true);
  assert.deepEqual(all(m), ['# G', 'p', '# A', 'empty recent']);
});

test('project folders: worktrees fold into the repository, scratch folders into one, name clashes show the parent', () => {
  assert.equal(projectFolder('/Users/x/dev/app/.claude/worktrees/feature-1'), '/Users/x/dev/app');
  assert.equal(projectFolder('/Users/x/dev/app/.binary/worktrees/a/b'), '/Users/x/dev/app');
  assert.equal(projectFolder('/Users/x/dev/app/'), '/Users/x/dev/app');
  assert.equal(projectFolder('/tmp/foo'), SCRATCH);
  assert.equal(projectFolder('/private/var/folders/xy/T/z'), SCRATCH);
  assert.equal(projectFolder('/Users/x/Library/Application Support/Claude/scratch-workspaces/abc'), SCRATCH);
  assert.equal(projectFolder(''), '');
  const names = projectNames(['/a/one/app', '/b/two/app', '/c/web', '', SCRATCH, '/d/saved'], { '/d/saved': 'My Project' }, 'No Folder', 'Scratch');
  assert.deepEqual([...names.values()], ['one/app', 'two/app', 'web', 'No Folder', 'Scratch', 'My Project']);
});

test('grouping by project: starred projects first (even empty), then Other Projects, in their first session\'s order', () => {
  const { m, org } = model([{ id: 'A', name: 'A' }]);
  org.set('grouping', 'project');
  m.setSessions('A', [
    sum('x', { cwd: '/w/x', updatedAt: ago(1 * MIN) }), sum('y', { cwd: '/w/y/.claude/worktrees/t', mainDir: undefined, updatedAt: ago(3 * MIN) }),
    sum('y2', { cwd: '/w/y', updatedAt: ago(2 * MIN) }), sum('t', { cwd: '/tmp/a', updatedAt: ago(4 * MIN) }),
  ]);
  m.setProjects('A', { starred: ['/w/y', '/w/empty'], names: { '/w/y': 'Why' } });
  org.setOtherProjectsCollapsed('A', false);
  assert.deepEqual(all(m), ['# A', '# Why', 'y2', 'y', '# empty', 'empty project', '# Other Projects', '# x', 'x', '# Scratch', 't']);
  const levels = () => m.rows(0, m.count()).flatMap(r => r.t === 'header' ? [r.indent] : []);
  assert.deepEqual(levels(), [0, 1, 1, 1, 2, 2]);
  m.setServerScope('A');
  assert.deepEqual(levels(), [0, 0, 0, 1, 1]);
  m.setServerScope(null);
  // The Other Projects header counts and busy come from its projects.
  m.upsert('A', sum('t', { cwd: '/tmp/a', updatedAt: ago(0), state: 'running' }));
  assert.deepEqual(all(m).slice(-4), ['# Scratch', 't', '# x', 'x']);
  const other = m.rows(0, m.count()).find((r) => r.t === 'header' && r.h === 'other');
  assert.ok(other?.t === 'header' && other.others!.reduce((a, L) => a + L.busy, 0) === 1);
  assert.deepEqual(m.projectSessions('A', SCRATCH), ['t']);
});

test('merge across servers: groups by name in the saved order, then the rest by name; created groups show empty', () => {
  const { m, org } = model();
  m.setSessions('A', [sum('a1', { tag: 'zeta' }), sum('a2', { tag: 'Alpha', updatedAt: ago(MIN) })]);
  m.setSessions('B', [sum('b1', { tag: 'zeta', updatedAt: ago(2 * MIN) }), sum('b2', { tag: 'beta 10' }), sum('b3', { tag: 'beta 9' })]);
  assert.deepEqual(all(m).filter((r) => r.startsWith('#')), ['# Alpha', '# beta 9', '# beta 10', '# zeta', '# This Mac', '# Remote']);
  org.setGroupOrder(['zeta', 'New']);
  assert.deepEqual(all(m).slice(0, 6), ['# zeta', 'b1', 'a1', '# New', 'empty drop', '# Alpha']);
  // A filter hides empty groups.
  m.setAgent('codex');
  assert.ok(!all(m).includes('# New'));
  m.setAgent(null);
  // Rows in merged areas carry their server's tag when more than one server is shown.
  const r = m.rows(0, m.count()).find((x) => x.t === 'session');
  assert.ok(r?.t === 'session' && r.tag);
});

test('sorts: recent activity with the "just now" rule, created, title and project folder', () => {
  const { m, org, at } = model([{ id: 'A', name: 'A' }]);
  m.setSessions('A', [
    sum('b', { title: 'item 10', cwd: '/z', updatedAt: ago(10 * SEC), createdAt: ago(3 * DAY) }),
    sum('a', { title: 'item 9', cwd: '/a', updatedAt: ago(20 * SEC), createdAt: ago(1 * DAY) }),
    sum('c', { title: 'Item 1', cwd: '/m', updatedAt: ago(10 * MIN), createdAt: ago(2 * DAY) }),
  ]);
  assert.deepEqual(ids(m), ['b', 'a', 'c']);
  // Both "just now": an update to a does not move it above b (ordered by when they became recent).
  m.upsert('A', sum('a', { title: 'item 9', cwd: '/a', updatedAt: ago(0), createdAt: ago(1 * DAY) }));
  assert.deepEqual(ids(m), ['b', 'a', 'c']);
  // Once b leaves "just now", a (still just now) is first.
  at(NOW + 40 * SEC);
  m.tick();
  assert.deepEqual(ids(m), ['a', 'b', 'c']);
  org.set('sort', 'created');
  assert.deepEqual(ids(m), ['a', 'c', 'b']);
  org.set('sort', 'title');
  assert.deepEqual(ids(m), ['c', 'a', 'b']);
  org.set('sort', 'project');
  assert.deepEqual(ids(m), ['a', 'c', 'b']);
});

test('mirrors: a view-only copy on another online server is hidden and redirected; the parent link moves over', () => {
  const { m, org } = model([{ id: 'MAC', name: 'This Mac', os: 'darwin' }, { id: 'LNX', name: 'Linux' }]);
  m.setSessions('LNX', [sum('s1', { cwd: '/home/u/app' }), sum('p', { cwd: '/home/u/app', updatedAt: ago(20 * MIN) })]);
  m.setSessions('MAC', [sum('s1', { cwd: '/home/u/app', sshHost: 'lnx', parentId: 'p' }), sum('mine')]);
  assert.deepEqual(m.redirect({ server: 'MAC', session: 's1' }), { server: 'LNX', session: 's1' });
  assert.deepEqual(all(m), ['# This Mac', 'mine', 'mirrors 1 Linux', '# Linux', 'p (1)']);
  assert.equal(m.serverStats('MAC').total, 1);
  // Only while more than one server is online.
  m.setOnline('LNX', false);
  assert.equal(m.redirect({ server: 'MAC', session: 's1' }), null);
  m.setOnline('LNX', true);
  org.set('showMirrors', true);
  assert.equal(m.redirect({ server: 'MAC', session: 's1' }), null);
  assert.ok(ids(m).includes('s1'));
});

test('facet counts: agents counted within the status selection, statuses within the agent selection', () => {
  const { m } = model([{ id: 'A', name: 'A' }]);
  m.setSessions('A', [
    sum('c1', { state: 'running' }), sum('c2'), sum('x1', { agent: 'codex', state: 'running' }), sum('x2', { agent: 'codex', live: true }),
    sum('w', { pending: 1, state: 'waiting' }), sum('h', { requiresHandoff: true, agentSource: 'Claude Code' }),
  ]);
  assert.equal(m.activityCounts.get('running'), 2);
  assert.equal(m.agentCounts.get('codex'), 2);
  m.setActivity(['running']);
  assert.equal(m.agentCounts.get('claude'), 1);
  assert.equal(m.agentCounts.get('codex'), 1);
  assert.equal(m.activityCounts.get('idle'), 1);
  assert.deepEqual(ids(m).sort(), ['c1', 'x1']);
  m.setAgent('codex');
  assert.equal(m.activityCounts.get('liveIdle'), 1);
  assert.equal(m.activityCounts.get('running'), 1);
  assert.deepEqual(ids(m), ['x1']);
  // Counts follow updates.
  m.upsert('A', sum('x2', { agent: 'codex', state: 'running' }));
  assert.equal(m.activityCounts.get('running'), 2);
  assert.equal(sessionActivity(sum('h', { requiresHandoff: true, agentSource: 'Binary' })), 'interrupted');
});

test('hide running elsewhere uses the displayed status, preserves approvals and reappears on idle', () => {
  const { m, org } = model();
  const held = { state: 'external', external: { busy: true, holder: 'other' as const } };
  m.setSessions('A', [
    sum('purple', held), sum('local', { state: 'running' }),
    sum('approval', { ...held, pending: 1 }), sum('history', { requiresHandoff: true, state: 'external' }),
    sum('background', { state: 'external', external: { busy: true, background: true, holder: 'terminal' } }),
  ]);
  m.setSessions('B', [sum('remote', held)]);
  org.receive('A', layout({ pinned: ['purple'] }));
  assert.equal(m.activityCounts.get('running'), 3);
  org.set('hideRunningElsewhere', true);
  assert.deepEqual(ids(m).sort(), ['approval', 'background', 'history', 'local']);
  assert.equal(m.activityCounts.get('running'), 1);
  assert.deepEqual(m.serverStats('B'), { total: 0, busy: 0, pending: 0 });
  org.set('activityView', true);
  assert.ok(!ids(m).includes('purple'));
  m.setQuery('purple');
  assert.deepEqual(ids(m), []);
  m.upsert('A', sum('purple', { state: 'external', external: { busy: false, holder: 'other' } }));
  assert.deepEqual(ids(m), ['purple']);
  m.setQuery('');
  m.setActivity(['running']);
  assert.deepEqual(ids(m), ['local']);
  org.set('hideRunningElsewhere', false);
  assert.deepEqual(ids(m).sort(), ['local', 'remote']);
});

test('other-app filter includes idle Claude imports without turning them into running or read-only sessions', () => {
  const { m, org } = model();
  const imported = sum('import', { agentSource: 'External', managed: true });
  m.setSessions('A', [imported, sum('binary'), sum('legacy', { managed: false })]);
  assert.equal(sessionActivity(imported), 'idle');
  org.set('hideRunningElsewhere', true);
  assert.deepEqual(ids(m).sort(), ['binary', 'legacy']);
  assert.deepEqual(m.serverStats('A'), { total: 2, pending: 0, busy: 0 });
  m.setQuery('import');
  assert.deepEqual(ids(m), []);
  m.upsert('A', { ...imported, state: 'external', external: { holder: 'other', busy: true } });
  assert.deepEqual(m.serverStats('A'), { total: 2, pending: 0, busy: 0 });
  assert.deepEqual(ids(m), []);
  m.upsert('A', { ...imported, pending: 1 });
  assert.deepEqual(ids(m), ['import']);
  m.upsert('A', { ...imported, state: 'running', live: true });
  assert.deepEqual(m.serverStats('A'), { total: 3, pending: 0, busy: 1 });
  m.upsert('A', { ...imported, agentSource: undefined });
  assert.deepEqual(ids(m), ['import']);
  assert.deepEqual(m.serverStats('A'), { total: 3, pending: 0, busy: 0 });
});

test('search: local matches and content hits, flat with snippets; stale hits are not shown', () => {
  const { m } = model([{ id: 'A', name: 'A' }]);
  m.setSessions('A', [sum('one', { title: 'Fix login' }), sum('two', { cwd: '/w/login-page' }), sum('abc123', { title: 'x' }), sum('four', { title: 'other' })]);
  m.setQuery('LOGIN');
  assert.deepEqual(ids(m).sort(), ['one', 'two']);
  m.setQuery('abc');
  assert.deepEqual(ids(m), ['abc123']);
  m.setQuery('needle');
  m.setHits(new Map([['A', new Map([['four', { id: 'four', hits: 3, snippets: [{ uuid: 'u1', role: 'user', text: 'a needle' }, { uuid: 'u2', role: 'assistant', text: 'b' }, { uuid: 'u3', role: 'user', text: 'c' }] }]])]]));
  assert.deepEqual(all(m), ['four', '  > a needle']);
  const n = m.node('A', 'four')!;
  m.toggleMatches(n);
  assert.deepEqual(all(m), ['four', '  > a needle', '  > b', '  > c']);
  assert.equal(m.org.isExpanded('A', 'four'), false);
  m.setSearchScope('titles');
  assert.deepEqual(ids(m), []);
  m.setSearchScope('messages');
  assert.deepEqual(ids(m), ['four']);
  m.setQuery('login');
  assert.deepEqual(ids(m), []);
  m.setSearchScope('titles');
  assert.deepEqual(ids(m), ['one']);
  m.setQuery('');
  assert.equal(m.searchScope, 'all');
  assert.ok(!all(m).some((r) => r.includes('>')));
});

test('Activity View: every server merged, newest first, split into day ranges; archived left out', () => {
  const { m, org } = model();
  const today = new Date(NOW);
  today.setHours(0, 0, 0, 0);
  const t0 = today.getTime();
  const iso = (t: number) => new Date(t).toISOString();
  m.setSessions('A', [sum('t', { updatedAt: iso(Math.max(t0, NOW - MIN)) }), sum('y', { updatedAt: iso(t0 - 1 * 3600_000) }), sum('w', { updatedAt: iso(t0 - 3 * DAY) })]);
  m.setSessions('B', [sum('m', { updatedAt: iso(t0 - 20 * DAY) }), sum('o', { updatedAt: iso(t0 - 60 * DAY) }), sum('arch', { updatedAt: iso(NOW - MIN) })]);
  org.receive('B', layout({ archived: ['arch'] }));
  org.set('activityView', true);
  assert.deepEqual(all(m), ['# today', 't', '# yesterday', 'y', '# week', 'w', '# month', 'm', '# older', 'o']);
  m.setActivity(['idle']);
  assert.ok(ids(m).includes('arch'));
  // By recency whatever the sort: Activity View can be turned on with the Title sort chosen.
  m.setActivity([]);
  org.set('activityView', false);
  org.set('sort', 'title');
  org.set('activityView', true);
  assert.deepEqual(all(m), ['# today', 't', '# yesterday', 'y', '# week', 'w', '# month', 'm', '# older', 'o']);
});

test('visible order, stepping and ⇧-ranges follow the rows shown, folds included', () => {
  const { m, org } = model([{ id: 'A', name: 'A' }]);
  m.setSessions('A', [sum('a', { updatedAt: ago(1 * MIN) }), sum('b', { updatedAt: ago(2 * MIN) }), sum('c', { parentId: 'b' }), sum('g', { tag: 'G', updatedAt: ago(3 * MIN) })]);
  const order = () => m.visibleOrder().map((r) => r.session);
  assert.deepEqual(order(), ['g', 'a', 'b']);
  org.setExpanded('A', 'b', true);
  assert.deepEqual(order(), ['g', 'a', 'b', 'c']);
  org.toggleCollapsed('G');
  assert.deepEqual(order(), ['a', 'b', 'c']);
  assert.equal(m.step(null, 1)?.session, 'a');
  assert.equal(m.step(null, -1)?.session, 'c');
  assert.equal(m.step({ server: 'A', session: 'a' }, 1)?.session, 'b');
  assert.equal(m.step({ server: 'A', session: 'c' }, 1)?.session, 'c');
  assert.equal(m.step({ server: 'A', session: 'a' }, -1)?.session, 'a');
  assert.deepEqual(m.range({ server: 'A', session: 'c' }, { server: 'A', session: 'a' })?.map((r) => r.session), ['a', 'b', 'c']);
  // Subagent rows of an expanded session are stepped over too.
  m.upsert('A', sum('a', { updatedAt: ago(1 * MIN), subagentCount: 1 }));
  org.setExpanded('A', 'a', true);
  assert.deepEqual(all(m).slice(0, 4), ['# G (folded)', '# A', 'a', '  loading']);
  m.setSubagents('A', 'a', [{ id: 'sub1', title: 'Explore', entries: 3 }], ago(0));
  assert.deepEqual(m.visibleOrder().map((r) => r.agent ?? r.session), ['a', 'sub1', 'b', 'c']);
  // Where a nested row sits, for reveal.
  org.setExpanded('A', 'b', false);
  assert.deepEqual(m.placeOf({ server: 'A', session: 'c' })?.ancestors.map((n) => n.s.id), ['b']);
  assert.equal(m.indexOf({ server: 'A', session: 'c' }), -1);
  org.setExpanded('A', 'b', true);
  assert.equal(m.rows(m.indexOf({ server: 'A', session: 'c' }), m.indexOf({ server: 'A', session: 'c' }) + 1)[0].t, 'session');
});

test('rows by pixel range match rows by index, with nested rows shorter', () => {
  const { m, org } = model([{ id: 'A', name: 'A' }]);
  m.setSessions('A', Array.from({ length: 50 }, (_, i) => sum('s' + i, { updatedAt: ago(i * MIN), parentId: i % 5 ? 's' + (i - (i % 5)) : undefined })));
  for (let i = 0; i < 50; i += 10) org.setExpanded('A', 's' + i, true);
  const byIndex = m.rows(0, m.count());
  const byY = m.rowsIn(0, m.height());
  assert.equal(byY.length, byIndex.length);
  assert.deepEqual(describe(byY.map((x) => x.row)), describe(byIndex));
  for (let k = 1; k < byY.length; k++) assert.equal(byY[k].y, byY[k - 1].y + byY[k - 1].h);
  for (const x of byY) assert.equal(m.offsetOf(x.i), x.y);
  assert.equal(m.offsetOf(byY.length), m.height());
  // With a group above and a footer line below.
  m.upsert('A', sum('g1', { tag: 'G' }));
  m.upsert('A', sum('old', { updatedAt: ago(5 * DAY) }));
  const again = m.rowsIn(0, m.height());
  assert.ok(again.some((x) => x.row.t === 'older') && again.some((x) => x.row.t === 'header' && x.row.h === 'group'));
  for (const x of again) assert.equal(m.offsetOf(x.i), x.y);
  const mid = m.rowsIn(300, 400);
  assert.ok(mid[0].y <= 300 && mid[0].y + mid[0].h > 300);
  assert.equal(m.offsetOf(mid[0].i), mid[0].y);
  assert.ok(byY.some((x) => x.row.t === 'session' && x.row.depth > 0 && x.h < byY[1].h));
});

test('an update costs work for that session only, not for the list', () => {
  const { m } = model([{ id: 'A', name: 'A' }]);
  const N = 3000;
  m.setSessions('A', Array.from({ length: N }, (_, i) => sum('s' + i, { updatedAt: ago(i * 10 * SEC), tag: i % 10 ? undefined : 'G' + (i % 30), parentId: i % 25 === 1 ? 's' + (i - 1) : undefined })));
  m.count();
  let classified = 0;
  const proto = m as unknown as { classify: (...a: unknown[]) => void };
  const orig = proto.classify.bind(m);
  proto.classify = (...a: unknown[]) => {
    classified++;
    orig(...a);
  };
  for (let k = 0; k < 200; k++) m.upsert('A', sum('s' + ((k * 7919) % N), { updatedAt: ago(0), state: k % 2 ? 'running' : 'idle' }));
  // Each update classifies the session, and its children only when its listing changed.
  assert.ok(classified < 200 * 3, `classified ${classified}`);
  m.count();
});
