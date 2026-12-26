import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createServer } from 'node:http';
import { chmodSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { AgentSession } from '../src/agent-session.js';
import { agyPlanUsage, codexPlanUsage } from '../src/agents.js';
import { createHandler } from '../src/api.js';
import { agyRunningTasks } from '../src/native-subagents.js';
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

/** Codex's and Antigravity's own subagent indexes, as they keep them on disk. */
function writeIndexes(home: string) {
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
  mkdirSync(join(home, '.codex'), { recursive: true });
  const codex = new DatabaseSync(join(home, '.codex', 'state_5.sqlite'));
  codex.exec(`create table threads (id text primary key, agent_nickname text, agent_path text, model text,
    created_at integer, updated_at integer, created_at_ms integer, updated_at_ms integer);
    create table thread_spawn_edges (parent_thread_id text, child_thread_id text primary key, status text);
    insert into threads values ('kid1', 'Ramanujan', '/root/rules', 'gpt', 1, 2, 1000, 2000);
    insert into thread_spawn_edges values ('shared', 'kid1', 'open'), ('elsewhere', 'kid2', 'open');`);
  codex.close();
  const agy = join(home, '.gemini', 'antigravity-cli');
  mkdirSync(agy, { recursive: true });
  const index = new DatabaseSync(join(agy, 'conversation_summaries.db'));
  index.exec(`create table conversation_summaries (conversation_id text primary key, agent_name text, parent_conversation_id text,
    step_count integer, last_modified_time datetime, not_fully_idle numeric, killed numeric);
    insert into conversation_summaries values ('shared', '', '', 3, '2026-12-14 07:00:00+00:00', 0, 0),
      ('child1', 'research', 'shared', 4, '2026-12-14 07:18:52.131408+00:00', 1, 0);`);
  index.close();
  const system = (id: string, ...parts: string[]) => {
    const dir = join(agy, 'brain', id, '.system_generated', ...parts.slice(0, -1));
    mkdirSync(dir, { recursive: true });
    return join(dir, parts[parts.length - 1]);
  };
  writeFileSync(system('shared', 'subagents', 'child1.json'), JSON.stringify({
    conversationId: 'child1', subagentDescriptor: { typeName: 'research', role: 'Bug Hunter' }, state: 'SUBAGENT_STATE_ALIVE' }));
  writeFileSync(system('child1', 'messages', 'm1.json'), JSON.stringify({
    sender: 'shared', recipient: 'child1', timestamp: '2026-12-14T07:18:23Z', content: 'Find the bug' }));
  writeFileSync(system('child1', 'logs', 'transcript_full.jsonl'), [
    { step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', created_at: '2026-12-14T07:18:23Z',
      content: 'Preamble\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-14T07:18:23Z sender=shared priority=MESSAGE_PRIORITY_HIGH content=Find the bug\n</SYSTEM_MESSAGE>' },
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-14T07:18:24Z', thinking: 'Look',
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'ls' } }] },
    { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: '2026-12-14T07:18:25Z', content: 'a.txt' },
    { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-14T07:18:26Z', content: 'Found it' },
  ].map(s => JSON.stringify(s)).join('\n') + '\n');
}

test('Codex and Antigravity subagents come from their indexes and open from the spawning call', async t => {
  const { h, m } = await setup(t);
  const home = join(h.root, 'agent-home');
  writeIndexes(home);
  Object.assign(m.registry.environment, { HOME: home, CODEX_HOME: join(home, '.codex') });
  m.registry.countSubagents('codex');
  m.registry.countSubagents('agy');
  assert.equal(m.summary('codex-shared')?.subagentCount, 1);
  assert.equal(m.summary('agy-shared')?.subagentCount, 1);

  const [kid] = await m.subagents('codex-shared');
  assert.deepEqual(kid, { id: 'kid1', title: 'rules · Ramanujan', entries: 0,
    startedAt: new Date(1000).toISOString(), updatedAt: new Date(2000).toISOString() });
  const entries = await m.subagentEntries('codex-shared', 'kid1');
  assert.deepEqual(entries.map(e => [e.seq, e.blocks?.[0].text]), [[1, 'child answer']]);
  // Another session's subagent isn't reachable through this one.
  await assert.rejects(m.subagentEntries('codex-shared', 'kid2'), (e: Error & { status?: number }) => e.status === 404);

  const [child] = await m.subagents('agy-shared');
  assert.equal(child.title, 'Bug Hunter');
  assert.equal(child.prompt, 'Find the bug');
  assert.equal(child.entries, 4);
  assert.equal(child.running, true);
  assert.equal(child.updatedAt, '2026-12-14T07:18:52.131Z');
  const steps = await m.subagentEntries('agy-shared', 'child1');
  assert.deepEqual(steps.map(e => [e.kind, e.blocks?.map(b => b.type).join('+')]), [
    ['user', 'text'], ['assistant', 'thinking+tool_use'], ['user', 'tool_result'], ['assistant', 'text']]);
  assert.equal(steps[2].blocks?.[0].toolUseId, steps[1].blocks?.[1].id);
  await assert.rejects(m.subagentEntries('agy-shared', '../shared'), (e: Error & { status?: number }) => e.status === 404);

  // Live: the spawning call reads as an Agent call that names its subagent.
  for (const id of ['codex-shared', 'agy-shared']) {
    m.takeover(id);
    const s = m.session(id)!;
    await s.send('spawn');
    await waitFor('spawn turn', () => s.state === 'idle');
    const use = s.log.entries.flatMap(e => e.blocks ?? []).find(b => b.type === 'tool_use');
    assert.equal(use?.name, 'Agent');
    assert.deepEqual(use?.input, id === 'codex-shared'
      ? { description: 'rules', agent_id: 'kid1', model: 'gpt' }
      : { description: 'Bug Hunter', prompt: 'Find the bug', subagent_type: 'research' });
  }
  assert.equal((await m.subagents('codex-shared'))[0].running, true);
});

test('Codex rate limits map onto plan windows and reach clients beside Claude usage', async t => {
  const u = codexPlanUsage({
    rateLimits: { primary: { usedPercent: 1, windowDurationMins: 300 } },
    rateLimitsByLimitId: { codex: {
      primary: { usedPercent: 30, windowDurationMins: 10080, resetsAt: 1800000000 },
      secondary: { usedPercent: 5, windowDurationMins: 300 }, planType: 'pro' } },
  });
  assert.deepEqual(u?.windows, [
    { kind: 'five_hour', percent: 5 },
    { kind: 'seven_day', percent: 30, resetsAt: new Date(1800000000 * 1000).toISOString() },
  ]);
  assert.equal(u?.plan, 'pro');
  assert.equal(u?.available, true);
  assert.equal(codexPlanUsage({ rateLimits: { primary: null, secondary: null, planType: 'unknown' } })?.available, false);
  assert.equal(codexPlanUsage({}), undefined);

  const { m } = await setup(t);
  const read = await m.codexUsage();
  assert.deepEqual(read?.windows.map(w => [w.kind, w.percent]), [['five_hour', 12], ['seven_day', 40]]);
  assert.equal(m.cachedAgentUsage()?.codex?.plan, 'plus');
  assert.equal(m.cachedUsage(), undefined);
});

test('ACP elicitation/create maps to AskUserQuestion and normalizes ask_question tool calls', async t => {
  const { h, m } = await setup(t);
  const { id } = await m.create({ cwd: h.cwd, agent: 'agy' });
  const s = m.session(id)!;
  let req: { id: string; toolName: string; input: Record<string, unknown> } | undefined;
  await s.subscribe(0, '', (type, data) => {
    if (type === 'permission') req = JSON.parse(data).permission;
    return true;
  });

  await s.send('question');
  await waitFor('question pending', () => !!req);
  assert.equal(req!.toolName, 'AskUserQuestion');
  assert.deepEqual(req!.input, {
    questions: [
      { question: 'Mode?', multiSelect: false, options: [{ label: 'Option A, fast' }, { label: 'Option B' }] },
      { question: 'Extras?', multiSelect: true, options: [{ label: 'One, first' }, { label: 'Two' }] },
    ],
  });
  const toolUse = s.log.entries.flatMap(e => e.blocks ?? []).find(b => b.type === 'tool_use');
  assert.equal(toolUse?.name, 'AskUserQuestion');
  assert.deepEqual(toolUse?.input, req!.input);

  const first = req!;
  req = undefined;
  s.respond(first.id, {
    behavior: 'allow',
    updatedInput: { ...first.input, answers: { 'Mode?': 'Option B', 'Extras?': 'One, first, Two, custom' } },
  });
  await waitFor('question answered', () => s.state === 'idle');
  assert.deepEqual(JSON.parse(s.preview), { action: 'accept', content: { q1: '2', q2: ['1', '2'], q2_other: 'custom' } });

  // Free-form Other answer on single-select maps to *_other.
  await s.send('question');
  await waitFor('second question', () => !!req);
  const second = req!;
  req = undefined;
  s.respond(second.id, {
    behavior: 'allow',
    updatedInput: { ...second.input, answers: { 'Mode?': 'Custom mode', 'Extras?': 'Only custom' } },
  });
  await waitFor('second answered', () => s.state === 'idle');
  assert.deepEqual(JSON.parse(s.preview), { action: 'accept', content: { q1_other: 'Custom mode', q2_other: 'Only custom' } });

  // Skipping returns decline.
  await s.send('question');
  await waitFor('third question', () => !!req);
  s.respond(req!.id, { behavior: 'deny', message: 'skipped' });
  await waitFor('third declined', () => s.state === 'idle');
  assert.deepEqual(JSON.parse(s.preview), { action: 'decline' });
});

test('Antigravity defaults include auto, usage parses quota and tier, and stop calls session/close', async t => {
  const parsed = agyPlanUsage({
    command: {
      data: {
        groups: [
          { name: 'Gemini Models', buckets: [
            { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.75, reset_time: '2026-12-27T00:01:02Z' },
            { id: 'gemini-5h', window: '5h', remaining_fraction: 0.9, reset_time: '2026-12-20T04:56:04Z' },
          ] },
          { name: 'Claude and GPT models', buckets: [
            { id: '3p-weekly', window: 'weekly', remaining_fraction: 0.8, reset_time: '2026-12-22T04:30:45Z' },
            { id: '3p-5h', window: '5h', remaining_fraction: 1 },
          ] },
        ],
      },
    },
  }, 'Google AI Ultra');
  assert.equal(parsed?.available, true);
  assert.equal(parsed?.plan, 'Google AI Ultra');
  assert.deepEqual(parsed?.windows, [
    { kind: 'five_hour', percent: 10, resetsAt: '2026-12-20T04:56:04Z' },
    { kind: 'seven_day', percent: 25, resetsAt: '2026-12-27T00:01:02Z' },
    { kind: '3p-5h', percent: 0 },
    { kind: '3p-weekly', percent: 20, resetsAt: '2026-12-22T04:30:45Z' },
  ]);
  assert.equal(agyPlanUsage({}), undefined);

  const { h, m } = await setup(t);
  assert.ok(m.registry.info.agy.permissionModes.includes('auto'));
  const { id } = await m.create({ cwd: h.cwd, agent: 'agy', permissionMode: 'auto' });
  const s = m.session(id)!;
  assert.ok(s instanceof AgentSession);

  const usage = await m.agyUsage();
  assert.equal(usage?.plan, 'Google AI Ultra');
  assert.deepEqual(usage?.windows.map(w => [w.kind, w.percent]), [
    ['five_hour', 10], ['seven_day', 25], ['3p-5h', 0], ['3p-weekly', 20],
  ]);
  assert.equal(m.cachedAgentUsage()?.agy?.plan, 'Google AI Ultra');

  await s.stop();
  assert.ok(existsSync(join(h.configDir, `closed-${s.native}`)));
});

test('Antigravity slash commands, title, and mode sync from ACP session updates', async t => {
  const { h, m } = await setup(t);
  const { id } = await m.create({ cwd: h.cwd, agent: 'agy' });
  const s = m.session(id)!;
  assert.ok(s instanceof AgentSession);
  await waitFor('initial commands', () => s.agentCommands().length === 2);
  assert.deepEqual(await m.commands(id, undefined), [
    { name: 'plan', description: 'Plan carefully' },
    { name: 'compact', description: 'Compact context', argumentHint: 'optional focus' },
  ]);

  await s.send('meta-updates');
  await waitFor('meta settled', () => s.state === 'idle');
  assert.equal(m.summary(id)?.title, 'Refactored Auth Flow');
  assert.equal(m.summary(id)?.permissionMode, 'plan');
  assert.deepEqual(await m.commands(id, undefined), [
    { name: 'goal', description: 'Run until done' },
    { name: 'usage', description: 'Check usage' },
  ]);
});

test('Antigravity keeps a manual title after restart, history load and a late ACP title', async t => {
  const { h, m } = await setup(t);
  const { id } = await m.create({ cwd: h.cwd, agent: 'agy' });
  await m.update(id, { title: 'Manual name' });
  await h.restart();
  const reopened = h.manager.session(id)!;
  await reopened.ensureLoaded();
  assert.equal(h.manager.summary(id)?.title, 'Manual name');
  await reopened.send('meta-updates');
  await waitFor('late ACP update', () => reopened.state === 'idle' && h.manager.summary(id)?.permissionMode === 'plan');
  assert.equal(h.manager.summary(id)?.title, 'Manual name');
});

test('Swarm workers can park, wake and stop while the Antigravity parent stays idle', async t => {
  const { h, m } = await setup(t);
  const home = join(h.root, 'swarm-home');
  writeIndexes(home);
  Object.assign(m.registry.environment, { HOME: home });
  const agy = join(home, '.gemini', 'antigravity-cli');
  const dir = join(agy, 'brain', 'shared', '.system_generated', 'swarm');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'members.json'), JSON.stringify({ members: {
    coordinator: { conversation_id: 'shared', role: 'coordinator', wait_since: 2026, last_read_seq: 220 },
    ops: { conversation_id: 'child1', role: 'worker', phase: 'RUNNING', wait_since: 220 },
    unrelated: { conversation_id: 'other', role: 'worker', phase: 'RUNNING' },
  } }));
  writeFileSync(join(dir, 'board.jsonl'), '{"seq":222,"text":"done"}\n{"seq":227}\n');
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
  const db = new DatabaseSync(join(agy, 'conversation_summaries.db'));
  t.after(() => db.close());
  db.exec('update conversation_summaries set not_fully_idle = 0');
  const id = 'agy-shared';
  m.takeover(id);
  const s = m.session(id)!;
  await s.send('spawn');
  await waitFor('parked', () => s.state === 'idle' && m.summary(id)?.swarm?.waiting === 1);
  assert.deepEqual(m.summary(id)?.swarm, { running: 0, idle: 0, waiting: 1, stopped: 0,
    boardSeq: 227, waitSince: 2026, lastReadSeq: 220, updatedAt: Date.parse('2026-12-14T07:18:52.131Z') });
  assert.equal(m.summary(id)?.tasks, undefined);
  assert.deepEqual((await m.subagents(id)).map(a => a.swarmState), ['waiting']);
  await assert.rejects(m.subagentEntries(id, 'other'), (e: Error & { status?: number }) => e.status === 404);
  db.exec("update conversation_summaries set not_fully_idle = 1 where conversation_id = 'child1'");
  await waitFor('worker wakes', () => m.summary(id)?.tasks?.[0]?.id === 'child1');
  assert.equal(s.state, 'idle');
  assert.equal((await m.subagents(id))[0].swarmState, 'running');
  db.exec("update conversation_summaries set killed = 1 where conversation_id = 'child1'");
  await waitFor('worker stopped', () => m.summary(id)?.swarm?.stopped === 1);
  assert.equal(m.summary(id)?.tasks, undefined);
  assert.equal((await m.subagents(id))[0].swarmState, 'stopped');
});

test('Antigravity background tasks, running subagents, and task output log tailing', async t => {
  const { h, m } = await setup(t);
  const home = join(h.root, 'agy-home');
  writeIndexes(home);
  Object.assign(m.registry.environment, { HOME: home });

  // Unit check: agyRunningTasks picks up running subagents with type from index.
  const subTasks = agyRunningTasks(m.registry.environment, 'shared');
  assert.deepEqual(subTasks.map(x => [x.id, x.type, x.description, x.agentType]), [
    ['child1', 'subagent', 'Bug Hunter', 'research'],
  ]);

  // Live session: backgrounded run_command appears in summary.tasks and serves log tail.
  const { id } = await m.create({ cwd: h.cwd, agent: 'agy' });
  const s = m.session(id)!;
  assert.ok(s instanceof AgentSession);
  await s.send('bgtask');
  await waitFor('bgtask settled', () => s.state === 'idle');
  assert.deepEqual(m.summary(id)?.tasks?.map(x => [x.id, x.type, x.description]), [
    ['task-7', 'shell', 'Dev server'],
  ]);

  const out = await m.taskOutput(id, 'task-7');
  assert.equal(out.text, 'server listening on :3000\nready\n');
  assert.equal(out.truncated, false);

  // Symlinked task log is rejected.
  const taskDir = join(home, '.gemini', 'antigravity-cli', 'brain', s.native, '.system_generated', 'tasks');
  symlinkSync(join(taskDir, 'task-7.log'), join(taskDir, 'task-link.log'));
  await assert.rejects(m.taskOutput(id, 'task-link'), (e: Error & { status?: number }) => e.status === 404);

  // Completion SYSTEM_MESSAGE clears the running task.
  await s.send('bgtask-stop');
  await waitFor('bgtask stopped', () => s.state === 'idle' && s.tasks.size === 0);
  assert.equal(m.summary(id)?.tasks, undefined);
});

test('Codex fast mode uses the advertised priority tier per turn', async t => {
  const { h, m } = await setup(t);
  await assert.rejects(m.create({ cwd: h.cwd, agent: 'agy', fastMode: true }), /Fast mode/);
  await assert.rejects(m.create({ cwd: h.cwd, agent: 'codex', model: 'gpt', fastMode: true }), /Fast mode/);
  const { id } = await m.create({ cwd: h.cwd, agent: 'codex', fastMode: true });
  const s = m.session(id)!;
  for (const tier of ['priority', 'default']) {
    await s.send('report speed');
    await waitFor('turn settled', () => s.state === 'idle');
    assert.equal(s.preview, tier);
    await m.update(id, { fastMode: false });
  }
  await m.update(id, { fastMode: true });
  await m.update(id, { model: 'gpt' });
  assert.equal(m.summary(id)?.fastMode, false);
  await assert.rejects(m.update(id, { fastMode: true }), /Fast mode/);
});

test('native notification tools are bound to the calling session and survive resume', async t => {
  const { h, m } = await setup(t);
  const notices: { session: string; title: string }[] = [];
  m.subscribeGlobal((type, data) => {
    if (type === 'agentNotification') notices.push(JSON.parse(data));
    return true;
  }, 'en', true);
  for (const agent of ['codex', 'agy'] as const) {
    for (const resume of [false, true]) {
      const { id } = await m.create({ cwd: h.cwd, agent });
      const s = m.session(id)!;
      if (resume) await s.stop();
      await s.send('notify user');
      await waitFor('notification ' + agent, () => s.state === 'idle' || s.state === 'error');
      assert.equal(s.state, 'idle');
      assert.equal(notices.at(-1)?.session, id);
      assert.equal(notices.at(-1)?.title, 'Review');
    }
  }
  assert.equal(notices.length, 4);
});
