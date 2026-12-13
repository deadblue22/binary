import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createServer } from 'node:http';
import { chmodSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { AgentSession } from '../src/agent-session.js';
import { createHandler } from '../src/api.js';
import { FAKE, harness, waitFor } from './helpers.js';

const executable = join(dirname(FAKE), 'fake-agent.mjs');
chmodSync(executable, 0o755);

async function setup(t: TestContext) {
  const h = await harness();
  t.after(() => h.close());
  const m = h.manager;
  m.cfg.data.agentPaths = { codex: executable, agy: executable };
  m.cfg.save();
  await Promise.all([m.registry.refresh('codex'), m.registry.refresh('agy')]);
  return { h, m };
}

test('old clients only see Claude, imported native IDs remain distinct and read-only', async t => {
  const { h, m } = await setup(t);
  const http = createServer(createHandler({ manager: m, version: 'test', name: 'test', token: 'token',
    claudePath: FAKE, claudeVersion: 'test', log: () => {} }));
  await new Promise<void>(r => http.listen(0, '127.0.0.1', r));
  t.after(() => { http.closeAllConnections(); http.close(); });
  const { port } = http.address() as { port: number };
  const api = async (path: string, body?: unknown, multi = true) => {
    const res = await fetch('http://127.0.0.1:' + port + '/api/v1/' + path, {
      method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined,
      headers: { Authorization: 'Bearer token', ...(multi && { 'X-Binary-Agents': '1' }) },
    });
    return { status: res.status, data: await res.json() };
  };
  assert.equal((await api('info', undefined, false)).data.agents, undefined);
  assert.equal((await api('info')).data.agents.length, 3);
  const legacy = await m.create({ cwd: h.cwd });
  assert.deepEqual((await api('sessions', undefined, false)).data.sessions.map((s: { id: string }) => s.id), [legacy.id]);
  assert.equal((await api('sessions')).data.sessions.length, 3);
  for (const id of ['codex-shared', 'agy-shared']) {
    assert.equal(m.summary(id)?.requiresHandoff, true);
    assert.equal(m.summary(id)?.state, 'idle');
    assert.equal(m.summary(id)?.external, undefined);
    await m.session(id)!.ensureLoaded();
    assert.equal(m.summary(id)?.state, 'idle');
    assert.equal(m.summary(id)?.live, false);
    assert.equal((await api('sessions/' + id + '/messages', { text: 'blocked' })).status, 409);
    await assert.rejects(m.update(id, { model: 'test' }));
    const fork = await m.fork(id, {});
    assert.equal(fork.parentId, id);
    assert.equal(fork.requiresHandoff, false);
    assert.equal(m.summary(id)?.requiresHandoff, true);
    assert.equal((await api('sessions/' + id + '/takeover', {})).status, 200);
    assert.equal(m.summary(id)?.requiresHandoff, false);
  }
  const path = 'sessions/codex-shared/messages';
  assert.equal((await api(path, { text: 'hold' })).status, 202);
  assert.equal(m.summary('codex-shared')?.state, 'running');
  assert.ok((await api(path, { text: 'next' })).data.queued);
  await api(path, { text: 'extra', steer: true });
  const s = m.session('codex-shared')!;
  await waitFor('queue drain', () => s.state === 'idle' && !s.queued.length);
  const answers = s.log.entries.map(e => e.blocks?.[0]?.text).filter(v => typeof v === 'string' && /^(steered|reply)/.test(v));
  assert.deepEqual(answers, ['steered extra', 'reply next']);
});

test('older Codex pages preserve seq, duplicate ACP prompts survive replay and reconnect', async t => {
  const { m } = await setup(t);
  const c = m.session('codex-shared')!;
  await c.ensureLoaded();
  const anchor = c.log.entries[0];
  assert.equal(anchor.blocks?.[0].text, 'page 2');
  const page = await c.entriesPage(anchor.seq, 10);
  assert.equal(page.hasMore, false);
  assert.deepEqual(page.entries.map(e => e.blocks?.[0].text), ['page 1']);
  assert.equal(c.log.entries[1].seq, anchor.seq);
  assert.equal(c.log.entries.length, 3);
  const a = m.session('agy-shared')!;
  await a.ensureLoaded();
  const ids = a.log.entries.map(e => e.uuid);
  assert.equal(new Set(ids).size, 4);
  const gen = a.log.gen;
  a.unload();
  const types: string[] = [];
  const sub = await a.subscribe(4, gen, type => { types.push(type); return true; }, 'en', { after: ids });
  assert.deepEqual(types, ['snapshot']);
  assert.notEqual(a.log.gen, gen);
  assert.deepEqual(a.log.entries.map(e => e.uuid), ids);
  sub.close();
});

test('concurrent approvals are scoped by connection and settle once, without persistent grants', async t => {
  const { h, m } = await setup(t);
  const sessions = await Promise.all((['codex','agy'] as const).map(async agent => {
    const s = m.session((await m.create({ cwd: h.cwd, agent })).id)!;
    let request = '';
    await s.subscribe(0, '', (type, data) => {
      if (type === 'permission') request = JSON.parse(data).permission.id;
      return true;
    });
    await s.send('ask');
    await waitFor('approval', () => !!request);
    return { s, request };
  }));
  const [c, a] = sessions;
  assert.notEqual(a.request, c.request);
  assert.throws(() => c.s.respond(a.request, { behavior: 'allow' }));
  c.s.respond(c.request, { behavior: 'deny' });
  assert.throws(() => c.s.respond(c.request, { behavior: 'allow' }));
  assert.equal(a.s.state, 'waiting');
  await assert.rejects(m.configureAgent('agy', false));
  a.s.respond(a.request, { behavior: 'allow', remember: true });
  await waitFor('both settled', () => sessions.every(x => x.s.state === 'idle'));
  assert.equal(c.s.preview, 'decline');
  assert.equal(a.s.preview, 'once');
  for (const { s } of sessions) {
    await s.send('hold');
    await s.interrupt();
    await waitFor('interrupted', () => s.state === 'idle');
  }
});

test('restarting twice after an interrupted native turn requires confirmation before draining queued prompts', async t => {
  const { h, m } = await setup(t);
  const id = (await m.create({ cwd: h.cwd, agent: 'codex' })).id;
  await m.session(id)!.send('hold');
  m.enqueue(id, 'queued', []);
  await h.restart();
  await h.restart();
  const s = h.manager.session(id)!;
  assert.ok(s instanceof AgentSession);
  assert.equal(s.owned, false);
  assert.equal(h.manager.summary(id)?.state, 'idle');
  assert.equal(h.manager.summary(id)?.requiresHandoff, true);
  assert.equal(s.queued.length, 1);
  await assert.rejects(s.send('other'));
  h.manager.takeover(id);
  await waitFor('resume queue', () => s.state === 'idle' && !s.queued.length);
  assert.equal(s.preview, 'reply queued');
});

test('missing CLI, login, model settings and process failure are isolated', async t => {
  const { h, m } = await setup(t);
  assert.deepEqual(m.registry.info.agy.models[0].supportedEffortLevels, ['low', 'high']);
  await assert.rejects(m.create({ cwd: h.cwd, agent: 'codex', permissionMode: 'bypassPermissions' }));
  await assert.rejects(m.create({ cwd: h.cwd, agent: 'agy', effort: 'max' }));
  writeFileSync(join(h.configDir, 'signed-out'), '');
  await m.registry.refresh('codex', true);
  assert.equal(m.registry.info.codex.status, 'login');
  m.cfg.data.agentPaths!.codex = join(h.root, 'nonexistent');
  await m.registry.refresh('codex', true);
  assert.equal(m.registry.info.codex.status, 'missing');
  const s = m.session((await m.create({ cwd: h.cwd, agent: 'agy', model: 'gemini', effort: 'low' })).id)!;
  await s.send('exit');
  await waitFor('process exit', () => s.state === 'error');
  assert.equal(s.pendingCount, 0);
  await m.configureAgent('agy', false);
  await assert.rejects(m.create({ cwd: h.cwd, agent: 'agy' }));
  assert.ok((await m.create({ cwd: h.cwd })).id);
});

test('ACP steering keeps the turn open until the last prompt completes', async t => {
  const { h, m } = await setup(t);
  const s = m.session((await m.create({ cwd: h.cwd, agent: 'agy' })).id)!;
  assert.ok(s instanceof AgentSession);
  await s.send('hold');
  await s.steer('supplement', []);
  m.enqueue(s.id, 'queued', []);
  await waitFor('next turn', () => s.state === 'idle' && !s.queued.length);
  assert.deepEqual(s.log.entries.map(e => e.kind === 'result' ? 'end' : e.blocks?.[0]?.text),
    ['hold', 'supplement', 'reply supplement', 'end', 'queued', 'reply queued', 'end']);
});

test('Codex effort is model-specific and approval presets reach the turn', async t => {
  const { h, m } = await setup(t);
  await assert.rejects(m.create({ cwd: h.cwd, agent: 'codex', model: 'gpt', effort: 'persistent' }));
  const { id } = await m.create({ cwd: h.cwd, agent: 'codex', model: 'gpt-6.3-astra', effort: 'persistent' });
  const s = m.session(id)!;
  for (const [permissionMode, expected] of [
    ['auto-review', 'auto_review/on-request/workspaceWrite/persistent'],
    ['full-access', 'user/never/dangerFullAccess/persistent'],
    ['on-request', 'user/on-request/workspaceWrite/persistent'],
  ]) {
    await m.update(id, { permissionMode });
    await s.send('report mode');
    await waitFor('turn settled', () => s.state === 'idle');
    assert.equal(s.preview, expected);
  }
  await m.update(id, { model: 'gpt' });
  assert.equal(m.summary(id)?.effort, undefined);
});

test('ACP Turbo stays session-local and is removed on returning to review', async t => {
  const { h, m } = await setup(t);
  const { id } = await m.create({ cwd: h.cwd, agent: 'agy' });
  const s = m.session(id)!;
  assert.ok(m.summary(id)?.agentOptions?.permissionModes?.includes('turbo'));
  for (const permissionMode of ['default', 'turbo', 'default']) {
    await m.update(id, { permissionMode });
    await s.send('report mode');
    await waitFor('prompt settled', () => s.state === 'idle');
    assert.equal(s.preview, String(permissionMode === 'turbo'));
  }
  m.cfg.data.allowBypassPermissions = false;
  m.cfg.save();
  await h.restart();
  for (const [agent, permissionMode] of [['agy','turbo'], ['codex','full-access']] as const) {
    assert.ok(!h.manager.registry.info[agent].permissionModes.includes(permissionMode));
    await assert.rejects(h.manager.create({ cwd: h.cwd, agent, permissionMode }));
  }
});
