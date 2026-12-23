import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Organizer, type LayoutUpdate } from '../src/renderer/state/sidebar-organizer.ts';
import type { Layout } from '../src/shared/wire.ts';

const layout = (o: Omit<Partial<Layout>, 'at'> & { at?: Partial<Layout['at']> } = {}): Layout => ({
  pinned: [], archived: [], groupOrder: [], projects: [], ...o, at: { pinned: 0, archived: 0, groupOrder: 0, projects: 0, ...o.at },
});

function org(now = 1_000_000) {
  let t = now;
  const sent: { server: string; u: LayoutUpdate }[] = [];
  const saved: Record<string, unknown>[] = [];
  const remote = new Map<string, Layout>();
  const o = new Organizer({
    now: () => t,
    save: (p) => saved.push(p),
    servers: () => ['A', 'B'],
    send: async (server, u) => {
      sent.push({ server, u });
      const cur = remote.get(server) ?? layout();
      const next = { ...cur, at: { ...cur.at } };
      for (const f of ['pinned', 'archived', 'groupOrder'] as const) {
        if (u[f] && (u.at[f] ?? 0) >= cur.at[f]) {
          next[f] = u[f]!;
          next.at[f] = u.at[f]!;
        }
      }
      remote.set(server, next);
      return next;
    },
  });
  return { o, sent, saved, remote, at: (x: number) => (t = x) };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

test('a local change is stamped max(now, known + 1) and sent to servers that keep layouts', async () => {
  const { o, sent, remote } = org(1000);
  // The server's clock is ahead of this one.
  const l = layout({ pinned: ['x'], at: { pinned: 5000 } });
  remote.set('A', l);
  o.receive('A', l);
  assert.deepEqual([...o.layout('A').pinned], ['x']);
  assert.equal(o.layout('A').pinnedAt, 5000);
  o.setPinned([{ server: 'A', session: 'y' }], true);
  await flush();
  assert.equal(o.layout('A').pinnedAt, 5001);
  assert.deepEqual(sent.at(-1), { server: 'A', u: { pinned: ['x', 'y'], at: { pinned: 5001 } } });
  // B never sent a layout (an older server): nothing goes there.
  o.setPinned([{ server: 'B', session: 'z' }], true);
  await flush();
  assert.ok(!sent.some((s) => s.server === 'B'));
  assert.deepEqual([...o.layout('B').pinned], ['z']);
});

test('pinning unarchives; archiving unpins; both change together in one request', async () => {
  const { o, sent, remote } = org(10);
  remote.set('A', layout());
  o.receive('A', layout());
  o.setArchived([{ server: 'A', session: 'a' }], true);
  o.setPinned([{ server: 'A', session: 'a' }], true);
  await flush();
  assert.ok(o.isPinned('A', 'a') && !o.isArchived('A', 'a'));
  const last = sent.at(-1)!.u;
  assert.deepEqual(last.pinned, ['a']);
  assert.deepEqual(last.archived, []);
});

test('the first sync unions what this client kept with the server, and pushes the union back', async () => {
  const { o, sent } = org(2000);
  o.load({ servers: { A: { pinned: ['local'], archived: [] } }, groupOrder: ['Mine'] });
  o.receive('A', layout({ pinned: ['remote'], groupOrder: ['Theirs'], at: { pinned: 1500, groupOrder: 1500 } }));
  assert.deepEqual([...o.layout('A').pinned].sort(), ['local', 'remote']);
  assert.equal(o.layout('A').pinnedAt, 2000);
  assert.deepEqual(o.groupOrder, ['Theirs', 'Mine']);
  await flush();
  const pins = sent.find((s) => s.u.pinned);
  assert.deepEqual(pins?.u, { pinned: ['local', 'remote'], at: { pinned: 2000 } });
  assert.ok(sent.some((s) => s.server === 'A' && s.u.groupOrder?.join() === 'Theirs,Mine'));
  // Archived matched (both empty): it takes the server's stamp and sends nothing.
  assert.equal(o.layout('A').archivedAt, 0);
  assert.ok(!sent.some((s) => s.u.archived));
});

test('afterwards the newer stamp wins, field by field', async () => {
  const { o, sent } = org(3000);
  o.receive('A', layout({ pinned: ['a'], archived: ['z'], at: { pinned: 100, archived: 100 } }));
  o.receive('A', layout({ pinned: ['b'], archived: ['z'], at: { pinned: 200, archived: 100 } }));
  assert.deepEqual([...o.layout('A').pinned], ['b']);
  // An older copy from the server loses: ours goes back.
  o.setArchived([{ server: 'A', session: 'q' }], true);
  const before = sent.length;
  o.receive('A', layout({ pinned: ['b'], archived: ['z'], at: { pinned: 200, archived: 100 } }));
  await flush();
  assert.ok(sent.slice(before).some((s) => s.u.archived?.includes('q')));
});

test('the group order spans servers: a change here is sent to every server holding an older one', async () => {
  const { o, sent, remote } = org(5000);
  remote.set('A', layout({ groupOrder: ['x'], at: { groupOrder: 10 } }));
  remote.set('B', layout({ groupOrder: ['x'], at: { groupOrder: 10 } }));
  o.receive('A', remote.get('A')!);
  o.receive('B', remote.get('B')!);
  sent.length = 0;
  o.setGroupOrder(['y', 'x']);
  await flush();
  assert.deepEqual(sent.map((s) => s.server).sort(), ['A', 'B']);
  assert.ok(sent.every((s) => s.u.groupOrder?.join() === 'y,x' && s.u.at.groupOrder === 5000));
  // A newer order from a server replaces it here.
  o.receive('A', layout({ groupOrder: ['z'], at: { groupOrder: 6000 } }));
  assert.deepEqual(o.groupOrder, ['z']);
});

test('sidebar.json: every key read and written; legacy per-server group orders unioned', () => {
  const { o, saved } = org();
  o.load({ servers: { A: { groups: ['g1', 'g2'], collapsed: ['g2'] }, B: { groups: ['g2', 'g3'] } }, sort: 'title', filter: 'followUp', hiddenServers: ['B'], statusOnAgentIcon: false });
  assert.deepEqual(o.groupOrder, ['g1', 'g2', 'g3']);
  assert.ok(o.isCollapsed('g2'));
  assert.equal(o.sort, 'title');
  assert.equal(o.filter, 'followUp');
  assert.equal(o.hideRunningElsewhere, false);
  o.set('hideRunningElsewhere', true);
  o.set('showMirrors', true);
  const out = saved.at(-1)!;
  assert.deepEqual(Object.keys(out).sort(), ['activityView', 'collapsedGroups', 'collapsedProjects', 'filter', 'groupOrder', 'groupOrderAt', 'grouping', 'hideExternalHistory', 'hideRunningElsewhere',
    'keepUnseenInFollowUp', 'openOtherProjects', 'pinnedCollapsed', 'servers', 'showAgentIcons', 'showMirrors', 'showStatusTags', 'sort']);
  // hiddenServers belongs to state/server-visibility.ts: never written here.
  assert.ok(!('hiddenServers' in out));
  assert.deepEqual(Object.keys((out.servers as Record<string, object>).A).sort(), ['archived', 'archivedAt', 'collapsed', 'expanded', 'groups', 'pinned', 'pinnedAt', 'sectionCollapsed']);
  // Folds persist.
  o.setProjectCollapsed('A|/w', true);
  o.setOtherProjectsCollapsed('A', false);
  o.setPinnedCollapsed(true);
  o.setServerCollapsed('B', true);
  o.setExpanded('A', 's1', true);
  const again = new Organizer();
  again.load(JSON.parse(JSON.stringify(saved.at(-1))));
  assert.equal(again.hideRunningElsewhere, true);
  assert.ok(again.isProjectCollapsed('A|/w') && !again.isOtherProjectsCollapsed('A') && again.pinnedCollapsed && again.isServerCollapsed('B') && again.isExpanded('A', 's1'));
});

test('group renames keep the place in the order and the fold; removing drops both', () => {
  const { o } = org();
  o.load({ groupOrder: ['a', 'b', 'c'], collapsedGroups: ['b'] });
  o.renameGroup('b', 'B2');
  assert.deepEqual(o.groupOrder, ['a', 'B2', 'c']);
  assert.ok(o.isCollapsed('B2'));
  // Renamed onto an existing name: the renamed one keeps its place (as SessionOrganizer.renameGroup).
  o.renameGroup('c', 'a');
  assert.deepEqual(o.groupOrder, ['B2', 'a']);
  o.removeGroup('B2');
  assert.deepEqual(o.groupOrder, ['a']);
  assert.deepEqual(o.orderedGroups(['z 10', 'a', 'z 9']), ['a', 'z 9', 'z 10']);
});
