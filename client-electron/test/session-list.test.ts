import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SessionListModel, type ListRow } from '../src/renderer/state/session-list.ts';
import type { Summary, Layout } from '../src/shared/wire.ts';

const NOW = Date.parse('2026-12-21T12:00:00Z');
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const MIN = 60_000;
const DAY = 86_400_000;

function sum(id: string, o: Partial<Summary> = {}): Summary {
  return { id, title: id, cwd: '/w', project: 'w', createdAt: ago(10 * DAY), updatedAt: ago(10 * MIN), state: 'idle', live: false,
    permissionMode: 'default', pending: 0, messages: 1, managed: true, ...o };
}
const layout = (o: Partial<Layout> = {}): Layout => ({ pinned: [], archived: [], groupOrder: [], projects: [], at: { pinned: 1, archived: 1, groupOrder: 1, projects: 0 }, ...o });

function model(now = NOW) {
  let t = now;
  const m = new SessionListModel(() => t);
  m.setServers([{ id: 'A', name: 'This Mac' }, { id: 'B', name: 'Remote' }]);
  return { m, at: (x: number) => (t = x) };
}
const describe = (rows: ListRow[]) => rows.map((r) =>
  r.t === 'header' ? `# ${r.section.title}` : r.t === 'session' ? `${'  '.repeat(r.depth)}${r.node.s.id}${r.children ? ` (${r.children})` : ''}` : r.t === 'older' ? `older ${r.count}` : `empty ${r.text}`);
const all = (m: SessionListModel) => describe(m.rows(0, m.count()));

test('groups like the Swift sidebar: pinned, groups, then each server; older ones hidden', () => {
  const { m } = model();
  m.setServers([{ id: 'A', name: 'This Mac' }, { id: 'B', name: 'Remote' }]);
  m.setSessions('A', [
    sum('a1', { updatedAt: ago(5 * MIN) }),
    sum('a2', { updatedAt: ago(2 * MIN), tag: 'Review' }),
    sum('a3', { updatedAt: ago(4 * DAY) }),
    sum('a4', { updatedAt: ago(4 * DAY), title: '[waiting on CI] PR 12' }),
    sum('a5', { updatedAt: ago(1 * MIN) }),
  ]);
  m.setSessions('B', [sum('b1', { updatedAt: ago(3 * MIN), tag: 'Review' }), sum('b2', { updatedAt: ago(6 * DAY), live: true })]);
  m.setLayout('A', layout({ pinned: ['a5'] }));
  assert.deepEqual(all(m), ['# Pinned', 'a5', '# Review', 'a2', 'b1', '# This Mac', 'a1', 'a4', 'older 1', '# Remote', 'b2']);
});

test('a session update moves only that session, and archived sessions come back while waiting', () => {
  const { m } = model();
  m.setSessions('A', [sum('x', { updatedAt: ago(20 * MIN) }), sum('y', { updatedAt: ago(30 * MIN) }), sum('z', { updatedAt: ago(40 * MIN) })]);
  m.setLayout('A', layout({ archived: ['z'] }));
  assert.deepEqual(all(m).slice(0, 3), ['# This Mac', 'x', 'y']);
  m.upsert('A', sum('y', { updatedAt: ago(10 * MIN) }));
  assert.deepEqual(all(m).slice(0, 3), ['# This Mac', 'y', 'x']);
  m.upsert('A', sum('z', { updatedAt: ago(40 * MIN), pending: 1, state: 'waiting' }));
  assert.deepEqual(all(m).slice(0, 4), ['# This Mac', 'y', 'x', 'z']);
});

test('children nest under their parent, folded; expanding shows them', () => {
  const { m } = model();
  m.setSessions('A', [sum('p'), sum('c1', { parentId: 'p', pending: 2 }), sum('c2', { parentId: 'p', tag: 'Other' })]);
  const rows = m.rows(0, m.count());
  const p = rows.find((r) => r.t === 'session' && r.node.s.id === 'p');
  assert.ok(p && p.t === 'session' && p.children === 1 && p.childPending === 2);
  assert.deepEqual(all(m), ['# Other', 'c2', '# This Mac', 'p (1)', '# Remote']);
  if (p?.t === 'session') m.toggleExpanded(p.node);
  assert.deepEqual(all(m), ['# Other', 'c2', '# This Mac', 'p (1)', '  c1', '# Remote']);
  assert.equal(m.indexOf('A', 'p'), 3);
});

test('just-now sessions keep their order while they keep updating, then fall into place', () => {
  const { m, at } = model();
  m.setSessions('A', [sum('old', { updatedAt: ago(5 * MIN) }), sum('busy1', { updatedAt: ago(10_000) }), sum('busy2', { updatedAt: ago(5_000) })]);
  assert.deepEqual(all(m).slice(1, 4), ['busy2', 'busy1', 'old']);
  // busy1 updates again: it keeps its place behind busy2 (sorted by when it became "just now").
  m.upsert('A', sum('busy1', { updatedAt: ago(1_000) }));
  assert.deepEqual(all(m).slice(1, 4), ['busy2', 'busy1', 'old']);
  // A minute later both have left "just now": by updatedAt.
  at(NOW + 60_000);
  assert.equal(m.tick(), true);
  assert.deepEqual(all(m).slice(1, 4), ['busy1', 'busy2', 'old']);
});

test('the Recent window: a session older than 3 days drops out by itself', () => {
  const { m, at } = model();
  m.setSessions('A', [sum('s', { updatedAt: ago(3 * DAY - MIN) })]);
  assert.deepEqual(all(m), ['# This Mac', 's', '# Remote']);
  at(NOW + 2 * MIN);
  m.tick();
  assert.deepEqual(all(m), ['# This Mac', 'older 1', '# Remote']);
  m.toggleOlder('A');
  assert.deepEqual(all(m), ['# This Mac', 's', 'older 1', '# Remote']);
});

test('search lists matches flat per server, archived included', () => {
  const { m } = model();
  m.setSessions('A', [sum('one', { title: 'Fix login' }), sum('two', { title: 'Other', parentId: 'one' }), sum('three', { title: 'login page', updatedAt: ago(9 * DAY) })]);
  m.setLayout('A', layout({ archived: ['three'] }));
  m.setQuery('LOGIN');
  assert.deepEqual(all(m), ['# This Mac', 'one', 'three', '# Remote']);
  m.setQuery('');
  assert.deepEqual(all(m), ['# This Mac', 'one (1)', '# Remote']);
});

test('1,500 sessions with live updates: per-update cost stays flat', () => {
  const { m } = model();
  const list = Array.from({ length: 1500 }, (_, i) => sum('s' + i, { updatedAt: ago(i * MIN), tag: i % 10 === 0 ? 'G' + (i % 30) : undefined }));
  m.setSessions('A', list);
  const n = m.count();
  assert.ok(n > 1400);
  const t0 = performance.now();
  for (let k = 0; k < 2000; k++) {
    const i = (k * 7) % 1500;
    m.upsert('A', sum('s' + i, { updatedAt: ago(((k * 13) % 2000) * MIN), state: k % 3 ? 'running' : 'idle' }));
    m.rows(600, 640);
  }
  const per = (performance.now() - t0) / 2000;
  assert.ok(per < 0.5, `per update + window ${per.toFixed(3)} ms`);
});
