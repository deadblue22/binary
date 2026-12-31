import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import { Push } from '../src/push.js';
import { SESSION_TOOLS, sessionToolDefs, type SessionToolHost } from '../src/tools.js';
import { harness, waitFor } from './helpers.js';

type Def = { name: string; handler: (args: Record<string, string>, extra: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }> };

function call(defs: unknown[], name: string, args: Record<string, string>) {
  const d = (defs as Def[]).find((x) => x.name === name)!;
  return d.handler(args, {});
}

test('session tools: self, other sessions, errors', async () => {
  const titles = new Map([['s1', 'One'], ['s2', 'Two']]);
  const host: SessionToolHost = {
    notifyUser: id => id,
    sessionInfo: (id) => (titles.has(id) ? { id, title: titles.get(id) } : undefined),
    setTitle: async (id, t) => (titles.set(id, t), t),
  };
  const defs = sessionToolDefs('s1', host);
  assert.deepEqual(SESSION_TOOLS, ['mcp__binary__get_session', 'mcp__binary__set_session_title', 'mcp__binary__notify_user']);
  assert.equal((await call(defs, 'notify_user', { title: 'News', message: 'Ready' })).content[0].text, 's1');
  assert.equal(JSON.parse((await call(defs, 'get_session', { session_id: 'self' })).content[0].text).title, 'One');
  assert.equal(JSON.parse((await call(defs, 'get_session', { session_id: 's2' })).content[0].text).title, 'Two');
  assert.equal((await call(defs, 'get_session', { session_id: 'nope' })).isError, true);
  assert.equal((await call(defs, 'set_session_title', { session_id: 'self', title: '  [wip] New  ' })).content[0].text, 'Renamed to: [wip] New');
  assert.equal(titles.get('s1'), '[wip] New');
  assert.equal((await call(defs, 'set_session_title', { session_id: 'self', title: ' ' })).isError, true);
  assert.equal((await call(defs, 'set_session_title', { session_id: 'nope', title: 'x' })).isError, true);
});

test('session tools go to claude, auto-allowed, and rename through the manager', async () => {
  const h = await harness();
  try {
    const sum = await h.manager.create({ cwd: h.cwd, title: 'Before' });
    const s = h.manager.session(sum.id)!;
    const opts = await h.manager.queryOptions(s);
    assert.deepEqual(Object.keys(opts.mcpServers ?? {}), ['binary']);
    assert.deepEqual(opts.allowedTools, SESSION_TOOLS);
    assert.equal(h.manager.sessionInfo(sum.id)?.title, 'Before');
    assert.equal(await h.manager.setTitle(sum.id, 'After'), 'After');
    assert.equal(h.manager.summary(sum.id)?.title, 'After');

    // The effort Claude Code applied, from its hooks; subagents' own levels don't count.
    const stop = opts.hooks?.Stop?.[0]?.hooks[0];
    assert.ok(stop);
    const fire = (input: object) => stop({ hook_event_name: 'Stop', session_id: sum.id, transcript_path: '', cwd: h.cwd, ...input } as never, undefined, { signal: new AbortController().signal });
    await fire({ effort: { level: 'medium' } });
    assert.equal(h.manager.summary(sum.id)?.appliedEffort, 'medium');
    await fire({ effort: { level: 'max' }, agent_id: 'sub1' });
    assert.equal(h.manager.summary(sum.id)?.appliedEffort, 'medium');
    await h.manager.update(sum.id, { effort: 'low' });
    assert.equal(h.manager.summary(sum.id)?.appliedEffort, undefined);
  } finally {
    await h.close();
  }
});

test('sessions start with Claude in Chrome unless the config turns it off', async () => {
  const h = await harness();
  try {
    const sum = await h.manager.create({ cwd: h.cwd });
    const s = h.manager.session(sum.id)!;
    const opts = await h.manager.queryOptions(s);
    assert.deepEqual(opts.extraArgs, { chrome: null });
    // No allow rule: Claude Code lets the extension's site permissions decide.
    assert.deepEqual(opts.allowedTools, SESSION_TOOLS);
    await s.send('hi');
    await waitFor('the turn ends', () => s.state === 'idle' && s.log.entries.some((e) => e.kind === 'result'));
    assert.ok(h.launches()[0].split(' ').includes('--chrome'), h.launches()[0]);

    h.manager.cfg.data.chrome = false;
    assert.equal((await h.manager.queryOptions(s)).extraArgs, undefined);
  } finally {
    await h.close();
  }
});

test('a normal turn stays silent and only a notify_user call reaches push', async t => {
  const h = await harness();
  t.after(() => h.close());
  const m = h.manager;
  const deliveries: string[] = [];
  Object.assign(m, { push: { agent: (n: { session: string }) => deliveries.push(n.session) } });
  const { id } = await m.create({ cwd: h.cwd });
  const s = m.session(id)!;
  await s.send('hi');
  await waitFor('the turn ends', () => s.state === 'idle' && s.log.entries.some(e => e.kind === 'result'));
  assert.deepEqual(deliveries, []);
  await call(sessionToolDefs(id, m), 'notify_user', { title: 'Review', message: 'Ready' });
  assert.deepEqual(deliveries, [id]);
});

test('Claude notify_user: own session, no recipient input, bounded alerts, no repeated delivery', async t => {
  const h = await harness();
  t.after(() => h.close());
  const m = h.manager;
  const { id } = await m.create({ cwd: h.cwd });
  const defs = sessionToolDefs(id, m);
  const notices: string[] = [];
  m.subscribeGlobal((type, data) => {
    if (type === 'agentNotification') notices.push(data);
    return true;
  });
  const input = { title: 'Review', message: 'Ready', priority: 'high' };
  for (const invalid of [{ ...input, session: 'foreign' }, { ...input, title: ' ' }, { ...input, message: 'X'.repeat(361) }]) {
    assert.ok((await call(defs, 'notify_user', invalid)).isError);
  }
  await call(defs, 'notify_user', input);
  assert.equal(JSON.parse(notices[0]).session, id);
  assert.equal(JSON.parse(notices[0]).priority, 'high');
  assert.match((await call(defs, 'notify_user', input)).content[0].text, /Duplicate/);
  assert.match((await call(defs, 'notify_user', { ...input, title: 'New' })).content[0].text, /Rate limited/);
  assert.equal(notices.length, 1);
});

test('a draining runtime updates the badge without another alert, and reads clear it on all devices', async t => {
  const h = await harness();
  t.after(() => h.close());
  const m = h.manager;
  const { id } = await m.create({ cwd: h.cwd });
  const input = { title: 'Check', message: 'Ready' };
  const n = { ...input, id: 'a', session: id, at: Date.now() };
  const payloads: unknown[] = [];
  const push = new Push('test', join(h.root, 'devices.json'), async (_, payload) => {
    payloads.push(JSON.parse(payload));
    return 'Success';
  }, assert.fail);
  Object.assign(m, { push });
  push.register({ server: randomUUID(), token: '01'.repeat(32), agentPreviews: true }, 'en', false);
  const sent: string[] = [];
  m.subscribeGlobal((type, data) => {
    if (type === 'agentNotification') sent.push(data);
    return true;
  });
  const snapshot = [n, { ...n, id: 'b', title: 'Another' }];
  for (let i = 0; i < 2; i++) m.importNotices(snapshot);
  assert.match(m.notifyUser(id, input), /Duplicate/);
  assert.equal(sent.length, 2);
  m.readNotifications(['a']);
  m.readNotifications(['a']);
  m.readNotifications(['b']);
  m.importNotices(snapshot);
  assert.deepEqual(payloads, [2, 1, 0].map(badge => ({ aps: { badge } })));
});
