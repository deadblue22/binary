// The inspector's rules (renderer/inspector/model.ts): the column's width and
// show rule, the Session card's row conditions, the Process card's task
// order and output / stop rules, the idle text, the Usage card's values, the
// Subtasks card's order and preview rule; a subagent's rows replaced only on
// change; the polling schedule (poll.ts); and that every string the package
// uses has a translation in the shared or Mac table.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import * as M from '../src/renderer/inspector/model.ts';
import { Poller, subagentDelay, taskOutputDelay, type PollEnv } from '../src/renderer/inspector/poll.ts';
import { subagentEntries } from '../src/net/core.ts';
import type { BackgroundTask, Entry, SubagentInfo, Summary } from '../src/shared/wire.ts';

const NOW = Date.parse('2026-12-21T12:00:00Z');
const MIN = 60_000;
const ago = (ms: number) => new Date(NOW - ms).toISOString();

function sum(o: Partial<Summary> = {}): Summary {
  return { id: '0123456789abcdef', title: 't', cwd: '/home/me/w', project: 'w', createdAt: ago(60 * MIN), updatedAt: ago(10 * MIN), state: 'idle', live: false,
    permissionMode: 'default', pending: 0, messages: 0, managed: true, ...o };
}
const task = (id: string, o: Partial<BackgroundTask> = {}): BackgroundTask => ({ id, type: 'shell', description: id, startedAt: ago(5 * MIN), ...o });

test('column width: 280 × min(scale, 1.1) by default, the dragged width within 240–440', () => {
  assert.equal(M.inspectorWidth(0, 1), 280);
  assert.equal(M.inspectorWidth(0, 15 / 13), 280 * 1.1);
  assert.equal(M.inspectorWidth(0, 11 / 13), 280 * (11 / 13));
  assert.equal(M.inspectorWidth(300, 1), 300);
  assert.equal(M.inspectorWidth(100, 1), 240);
  assert.equal(M.inspectorWidth(900, 1), 440);
});

test('column shows with the setting on, no draft and a session open', () => {
  const ref = { server: 'a', session: 'b' };
  assert.equal(M.inspectorShown(true, null, ref), true);
  assert.equal(M.inspectorShown(false, null, ref), false);
  assert.equal(M.inspectorShown(true, { serial: 1 }, ref), false);
  assert.equal(M.inspectorShown(true, null, null), false);
});

test('Session card rows appear only with their data', () => {
  assert.equal(M.shortId(sum()), '01234567…');
  assert.equal(M.shortId(sum({ id: 'codex-abcdef0123', agent: 'codex' })), 'abcdef01…');
  assert.equal(M.pidText({ live: true, pid: 42 }), 'pid 42');
  assert.equal(M.pidText({ live: false, pid: 42 }), undefined);
  assert.equal(M.activityText(sum()), undefined);
  assert.equal(M.activityText(sum({ activity: 'Reading files' })), 'Reading files');
  assert.equal(M.errorText(sum({ error: 'boom' })), undefined, 'an error only in the error state');
  assert.equal(M.errorText(sum({ state: 'error', error: 'boom' })), 'boom');
  assert.deepEqual(M.locationText(sum({ sshHost: 'box' }), true), { icon: 'network', text: 'SSH · box' });
  assert.deepEqual(M.locationText(sum(), true), { icon: 'questionmark.folder', text: 'Folder no longer exists' });
  assert.equal(M.locationText(sum(), false), undefined);
  assert.equal(M.branchText(sum({ gitBranch: 'HEAD' })), undefined);
  assert.equal(M.branchText(sum({ gitBranch: '' })), undefined);
  assert.equal(M.branchText(sum({ gitBranch: 'main' })), 'main');
  assert.deepEqual(M.worktreeText(sum({ worktree: '/home/me/wt/x' }), '/home/me'), { value: '~/wt/x', help: '/home/me/wt/x' });
  assert.equal(M.worktreeText(sum()), undefined);
  assert.equal(M.sourceText(sum({ agentSource: 'Codex desktop' })), 'Codex desktop');
  assert.equal(M.sourceText(sum()), undefined);
  assert.equal(M.sourceText(sum({ agentSource: 'External' })), 'another app');
  assert.equal(M.serverHelp('http://x:1'), 'http://x:1');
  assert.equal(M.serverHelp('http://x:1', { hostname: 'h', os: 'darwin', arch: 'arm64', version: '1.2' }), 'http://x:1\nh · darwin/arm64 · binaryd 1.2');
  assert.equal(M.heldByText(sum()), undefined);
  const held = sum({ state: 'external', external: { busy: true, holder: 'tmux' } });
  assert.deepEqual(M.heldByText(held), { icon: 'rectangle.split.3x1', text: 'tmux · working' });
  assert.equal(M.heldByText(sum({ state: 'external', external: { busy: true, background: true, holder: 'ide' } }))?.text, 'IDE · background task');
  assert.equal(M.heldFooter(sum({ state: 'external', external: { busy: false, holder: 'terminal' } })), 'Running in a terminal; stop them there.');
});

test('Process card: live process, held tasks, or none', () => {
  assert.equal(M.processMode(sum({ live: true })), 'process');
  assert.equal(M.processMode(sum({ state: 'external', external: { busy: false, holder: 'desktop' }, tasks: [task('a')] })), 'held');
  assert.equal(M.processMode(sum({ state: 'external', external: { busy: false, holder: 'desktop' } })), null);
  assert.equal(M.processMode(sum({ tasks: [task('a')] })), null);
});

test('tasks: real work first, then housekeeping, each by start time; held tasks by start time only', () => {
  const tasks = [
    task('watch', { ambient: true, startedAt: ago(30 * MIN) }),
    task('late', { startedAt: ago(1 * MIN) }),
    task('early', { startedAt: ago(20 * MIN) }),
    task('watch2', { ambient: true, startedAt: ago(40 * MIN) }),
  ];
  assert.deepEqual(M.orderTasks(tasks).map((t) => t.id), ['early', 'late', 'watch2', 'watch']);
  assert.deepEqual(M.orderHeldTasks(tasks).map((t) => t.id), ['watch2', 'watch', 'early', 'late']);
});

test('task icons, kinds, details, View output and Stop', () => {
  assert.deepEqual(['shell', 'subagent', 'monitor', 'workflow', 'other'].map(M.taskIcon), ['terminal', 'person.2.fill', 'eye', 'flowchart', 'gearshape.2']);
  assert.equal(M.taskKind({ type: 'subagent', agentType: 'Explore' }), 'Agent · Explore');
  assert.equal(M.taskKind({ type: 'subagent' }), 'Agent');
  assert.equal(M.taskKind({ type: 'monitor' }), 'Monitor');
  assert.equal(M.taskKind({ type: 'odd' }), 'odd');
  assert.equal(M.taskDetail(task('a', { ambient: true, type: 'monitor' }), NOW), 'Monitor · housekeeping · started 5 min ago');
  assert.equal(M.hasOutput(task('b1'), 'claude'), true);
  assert.equal(M.hasOutput(task('b1', { type: 'monitor' }), 'claude'), false);
  assert.equal(M.hasOutput(task('b1'), 'agy'), false, 'Antigravity: only task- ids have a log');
  assert.equal(M.hasOutput(task('task-7'), 'agy'), true);
  assert.equal(M.hasOutput(task('x'), 'codex'), true);
  assert.equal(M.canStopTask('claude'), true);
  assert.equal(M.canStopTask('codex'), false);
  assert.equal(M.runningText(sum({ tasks: [task('a'), task('w', { ambient: true })] })), '1 running');
  assert.equal(M.runningText(sum({ tasks: [task('w', { ambient: true })] })), undefined);
  assert.equal(M.turnText(sum()), undefined);
  assert.equal(M.turnText(sum({ state: 'running' })), 'Running');
  assert.match(M.stopProcessHelp(sum({ tasks: [task('a')] })), /and its background tasks/);
  assert.equal(M.stopProcessHelp(sum()), 'Ends the process; the session can be resumed');
});

test('idle text from closesAt', () => {
  const head = 'Idle: nothing running in the background. The process stays open so the next message starts fast.';
  assert.equal(M.idleLine({}, NOW), head);
  assert.equal(M.idleLine({ closesAt: ago(1000) }, NOW), head + ' It closes shortly.');
  assert.equal(M.idleLine({ closesAt: new Date(NOW + 12 * MIN + 5000).toISOString() }, NOW), head + ' Closes in 12 min if unused.');
  assert.equal(M.showsIdleLine(sum({ live: true })), true);
  assert.equal(M.showsIdleLine(sum({ live: true, tasks: [task('a')] })), false);
  assert.equal(M.showsIdleLine(sum({ live: true, state: 'running' })), false);
});

test('Usage card: messages 0 is "—"; the context bar warns from 80%', () => {
  assert.equal(M.messagesText(0), '—');
  assert.equal(M.messagesText(12), '12');
  assert.equal(M.contextWarns(79.9), false);
  assert.equal(M.contextWarns(80), true);
  assert.equal(M.contextWarns(undefined), false);
  assert.match(M.createdText('2026-12-03T14:05:00Z'), /^Dec \d+, \d{1,2}:05\s(AM|PM)$/);
});

test('Subtasks: children by recency ("just now" first, by when it became so)', () => {
  const kids = [
    { s: sum({ id: 'old', updatedAt: ago(60 * MIN) }) },
    { s: sum({ id: 'recent', updatedAt: ago(5 * MIN) }) },
    { s: sum({ id: 'jn-new', updatedAt: ago(1000) }), jns: { since: NOW - 30_000, seen: NOW - 1000 } },
    { s: sum({ id: 'jn', updatedAt: ago(10_000) }) },
  ];
  assert.deepEqual(M.orderChildren(kids, NOW).map((s) => s.id), ['jn', 'jn-new', 'recent', 'old']);
});

const agents = (n: number): SubagentInfo[] => Array.from({ length: n }, (_, i) => ({ id: 'a' + i, title: 'A' + i, entries: i }));

test('Swarm keeps parked workers visible without counting them as running', () => {
  const swarm = { running: 0, waiting: 10, idle: 0, stopped: 28, boardSeq: 227, waitSince: 2026, lastReadSeq: 220 };
  assert.equal(M.swarmText(sum({ swarm })), '0 running · 10 waiting · 28 stopped');
  assert.match(M.swarmWarning(sum({ swarm }))!, /#2026.*#227.*#220/);
  assert.equal(M.swarmWarning(sum({ swarm: { ...swarm, waitSince: 227 } })), undefined);
  const list = agents(38);
  list.forEach((a, i) => a.swarmState = i < 10 ? 'waiting' : 'stopped');
  const base = { children: 0, showAll: false, supported: true, agents: list };
  assert.equal(M.subtasks(base).shown.length, 10);
  assert.equal(M.subtasks({ ...base, showAll: true }).shown.length, 38);
  const shuffled = [list[10], list[0], list[11], list[1]];
  const preview = M.subtasks({ ...base, agents: shuffled });
  const expanded = M.subtasks({ ...base, agents: shuffled, showAll: true });
  assert.deepEqual(expanded.shown.slice(0, expanded.previewCount), preview.shown);
  assert.deepEqual(expanded.shown.slice(expanded.previewCount), [list[10], list[11]]);
  assert.deepEqual(M.agentRuns(list).map(r => r.length), [10, 28]);
  const mixed = [...list.slice(0, 2), ...agents(2), list[2], list[10]];
  assert.deepEqual(M.agentRuns(mixed).map(r => r.length), [2, 1, 1, 1, 1]);
  assert.deepEqual(M.agentRuns(mixed).flat(), mixed);
  assert.equal(M.agentDetail(list[0]), 'Waiting for messages');
  assert.equal(M.agentDetail(list[10]), 'Stopped');
  const legacy = { id: 'w1', title: 'Swarm Worker (ops)', entries: 10, running: true };
  assert.equal(M.swarmText(sum({ agent: 'agy' }), [legacy]), '1 running · ops');
  assert.equal(M.swarmText(sum({ agent: 'agy' }), [{ ...legacy, running: false }]), '0 running');
  assert.equal(M.swarmName(legacy), 'ops');
});

test('Subtasks: the latest 5 unless there are no more than 6, the list is opened, or the open one is older', () => {
  const base = { children: 0, showAll: false, supported: true };
  assert.equal(M.subtasks({ ...base, agents: agents(6) }).shown.length, 6);
  assert.equal(M.subtasks({ ...base, agents: agents(6) }).toggle, undefined);
  const seven = M.subtasks({ ...base, agents: agents(7) });
  assert.equal(seven.shown.length, 5);
  assert.equal(seven.toggle, 'Show all 7 subagents');
  const all = M.subtasks({ ...base, agents: agents(7), showAll: true });
  assert.equal(all.shown.length, 7);
  assert.equal(all.previewCount, 5);
  assert.equal(all.toggle, 'Show only the latest 5');
  assert.equal(M.subtasks({ ...base, agents: agents(7), current: 'a6' }).shown.length, 7, 'the open subagent is older than the preview');
  assert.equal(M.subtasks({ ...base, agents: agents(7), current: 'a2' }).shown.length, 5);
  assert.equal(M.subtasks({ ...base, children: 2, agents: agents(3), subagentCount: 9 }).count, 11);
  assert.equal(M.subtasks({ ...base, agents: [] }).count, 0);
  assert.equal(M.subtasks({ ...base, agents: [], subagentCount: 2 }).placeholder, 'Loading subagents…');
  assert.equal(M.subtasks({ ...base, agents: [], subagentCount: 2, supported: false }).placeholder, "This server can't list subagents");
  assert.equal(M.agentTitle({ title: '' }), 'Subagent');
  assert.equal(M.agentDetail({ id: 'x', title: 'X', entries: 12, updatedAt: ago(5 * MIN) }, NOW), '5 min ago · 12 entries');
  assert.equal(M.agentMessages(undefined, { id: 'x', title: '', entries: 4 }), '4');
  assert.equal(M.agentMessages(9, { id: 'x', title: '', entries: 4 }), '9');
  assert.equal(M.agentMessages(undefined, undefined), '—');
});

test('a subagent conversation: what the page reads, and rows replaced only when the count or last uuid changed', () => {
  const e = (uuid: string, o: Partial<Entry> = {}): Entry => ({ seq: 1, uuid, kind: 'assistant', ...o });
  const r = subagentEntries([e('u1', { time: '2026-12-21T10:00:00Z' }), e('u2', { model: 'claude-x' }), e('u3', { model: '<synthetic>', time: '2026-12-21T11:00:00Z' })]);
  assert.equal(r.count, 3);
  assert.equal(r.lastUuid, 'u3');
  assert.equal(r.model, 'claude-x');
  assert.equal(r.firstTime, '2026-12-21T10:00:00Z');
  assert.equal(r.lastTime, '2026-12-21T11:00:00Z');
  assert.equal(JSON.parse(r.entriesJson).length, 3);
  assert.deepEqual(subagentEntries([]), { entriesJson: '[]', count: 0, lastUuid: null });
  assert.equal(M.rowsChanged(null, { count: 0, lastUuid: null }), true);
  assert.equal(M.rowsChanged({ count: 3, lastUuid: 'u3' }, { count: 3, lastUuid: 'u3' }), false);
  assert.equal(M.rowsChanged({ count: 3, lastUuid: 'u3' }, { count: 3, lastUuid: 'u4' }), true);
  assert.equal(M.rowsChanged({ count: 3, lastUuid: 'u3' }, { count: 4, lastUuid: 'u3' }), true);
});

// ---- polling ------------------------------------------------------------------------------------

function fakeEnv() {
  let now = 0;
  let hidden = false;
  const timers: { at: number; fn: () => void; id: number }[] = [];
  const visible = new Set<() => void>();
  let id = 0;
  const env: PollEnv = {
    setTimeout: (fn, ms) => {
      timers.push({ at: now + ms, fn, id: ++id });
      return id;
    },
    clearTimeout: (t) => {
      const i = timers.findIndex((x) => x.id === t);
      if (i >= 0) timers.splice(i, 1);
    },
    hidden: () => hidden,
    onVisible: (fn) => {
      visible.add(fn);
      return () => visible.delete(fn);
    },
  };
  return {
    env,
    pending: () => timers.map((t) => t.at - now),
    async advance(ms: number) {
      now += ms;
      for (;;) {
        timers.sort((a, b) => a.at - b.at);
        const t = timers[0];
        if (!t || t.at > now) break;
        timers.shift();
        t.fn();
        await new Promise((r) => setImmediate(r));
      }
      await new Promise((r) => setImmediate(r));
    },
    setHidden(h: boolean) {
      hidden = h;
      if (!h) for (const fn of [...visible]) fn();
    },
  };
}

const flush = () => new Promise((r) => setImmediate(r));

test('polling schedule: 3 s while the parent is busy, else 15 s; task output every 2 s while listed, then stops', () => {
  assert.equal(subagentDelay(true), 3000);
  assert.equal(subagentDelay(false), 15000);
  assert.equal(taskOutputDelay(true), 2000);
  assert.equal(taskOutputDelay(false), null);
});

test('Poller: runs at once, then after each wait; the wait follows the delay read after each run', async () => {
  const f = fakeEnv();
  let runs = 0;
  let busy = true;
  const p = new Poller(async () => void runs++, () => subagentDelay(busy), f.env);
  p.start();
  await flush();
  assert.equal(runs, 1);
  assert.deepEqual(f.pending(), [3000]);
  await f.advance(3000);
  assert.equal(runs, 2);
  busy = false;
  await f.advance(3000);
  assert.equal(runs, 3);
  assert.deepEqual(f.pending(), [15000]);
  await f.advance(14000);
  assert.equal(runs, 3);
  // Refresh runs now, and the wait starts over.
  await p.now();
  assert.equal(runs, 4);
  assert.deepEqual(f.pending(), [15000]);
  p.stop();
  assert.deepEqual(f.pending(), []);
  await f.advance(60000);
  assert.equal(runs, 4);
});

test('Poller: holds no work while the page is hidden, runs again once it shows', async () => {
  const f = fakeEnv();
  let runs = 0;
  const p = new Poller(async () => void runs++, () => 2000, f.env);
  p.start();
  await flush();
  f.setHidden(true);
  await f.advance(2000);
  assert.equal(runs, 1, 'no run while hidden');
  assert.deepEqual(f.pending(), [], 'no timer while hidden');
  await f.advance(60000);
  assert.equal(runs, 1);
  f.setHidden(false);
  await flush();
  assert.equal(runs, 2);
  assert.deepEqual(f.pending(), [2000]);
  p.stop();
});

test('Poller: a null delay stops until now() (a task output read once more after the task ended)', async () => {
  const f = fakeEnv();
  let runs = 0;
  let listed = true;
  const p = new Poller(async () => void runs++, () => taskOutputDelay(listed), f.env);
  p.start();
  await flush();
  await f.advance(2000);
  assert.equal(runs, 2);
  listed = false;
  await f.advance(2000);
  assert.equal(runs, 3);
  assert.deepEqual(f.pending(), []);
  await p.now();
  assert.equal(runs, 4);
  assert.deepEqual(f.pending(), []);
  p.stop();
});

// ---- strings ------------------------------------------------------------------------------------

/** Strings this package words that the Swift client does not have (listed in the report). */
const ADDED = new Set([
  'Back', '{0} used', 'Used', 'Resets in', 'Other limits',
  '<1m', '{0}m', '{0}h', '{0}d', '{0}h {1}m', '{0}d {1}h',
]);

test('every inspector string has a shared translation or an explicit Mac translation', () => {
  const mac = JSON.parse(readFileSync(new URL('../src/zh-Hans.port.json', import.meta.url), 'utf8')) as Record<string, string>;
  const zh = JSON.parse(readFileSync(new URL('../../client/Resources/zh-Hans.json', import.meta.url), 'utf8')) as Record<string, string>;
  const dir = new URL('../src/renderer/inspector/', import.meta.url);
  const files = readdirSync(dir).map((f) => new URL(f, dir));
  files.push(new URL('../src/renderer/state/usage.ts', import.meta.url), new URL('../src/renderer/state/subagents.ts', import.meta.url));
  const missing: string[] = [];
  for (const f of files) {
    const src = readFileSync(f, 'utf8');
    for (const m of src.matchAll(/\btr\(\s*(['"])((?:\\.|(?!\1).)*)\1/g)) {
      const key = m[2].replace(/\\(['"\\])/g, '$1');
      if (!(key in zh) && !(ADDED.has(key) && mac[key])) missing.push(key);
    }
  }
  assert.deepEqual(missing, []);
});
