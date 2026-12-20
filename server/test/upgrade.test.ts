import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createServer } from 'node:http';
import { chmodSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { appendTail, compareSemver, stripAnsi } from '../src/agent-upgrade.js';
import type { AgentInfo } from '../src/agents.js';
import { createHandler } from '../src/api.js';
import { loadConfig } from '../src/config.js';
import { Manager } from '../src/manager.js';
import { Store } from '../src/store.js';
import { FAKE, harness, waitFor } from './helpers.js';

const fakeAgent = join(dirname(FAKE), 'fake-agent.mjs');
chmodSync(fakeAgent, 0o755);

async function setupServer(t: TestContext, opts: { claudeBundled?: boolean } = {}) {
  const h = await harness();
  t.after(() => h.close());
  let m = h.manager;
  if (opts.claudeBundled) {
    await h.close();
    const cfg = loadConfig(join(h.root, 'home'));
    m = new Manager(cfg, new Store(cfg.dir), {
      claudeBin: FAKE,
      claudeVersion: '9.9.9',
      claudeBundled: true,
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', CLAUDE_CONFIG_DIR: h.configDir },
      tempDirs: [],
      log: () => {},
    });
    await m.start();
    t.after(() => m.shutdown());
  }
  m.cfg.data.agentPaths = { codex: fakeAgent, agy: fakeAgent };
  m.cfg.save();
  await Promise.all([m.registry.refresh('codex'), m.registry.refresh('agy')]);

  const http = createServer(createHandler({
    manager: m,
    version: 'test',
    name: 'test',
    token: 'token',
    claudePath: FAKE,
    claudeVersion: '9.9.9',
    log: () => {},
  }));
  await new Promise<void>(r => http.listen(0, '127.0.0.1', r));
  t.after(() => { http.closeAllConnections(); http.close(); });
  const { port } = http.address() as { port: number };

  const api = async (method: string, path: string, body?: unknown, lang = 'en') => {
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/${path}`, {
      method,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      headers: {
        Authorization: 'Bearer token',
        'X-Binary-Agents': '1',
        'Accept-Language': lang,
        ...(body !== undefined && { 'Content-Type': 'application/json' }),
      },
    });
    return { status: res.status, data: await res.json() };
  };

  return { h, m, api };
}

test('upgrade helpers: stripAnsi, appendTail, compareSemver', () => {
  assert.equal(stripAnsi('\x1b[32mhello\x1b[0m\r\nworld\rnext'), 'hello\nworld\nnext');
  const capped = appendTail('a'.repeat(100), 'b'.repeat(50), 60);
  assert.equal(Buffer.byteLength(capped, 'utf8'), 60);
  assert.ok(capped.endsWith('b'.repeat(50)));
  assert.equal(compareSemver('1.6.0', '1.5.30'), 1);
  assert.equal(compareSemver('v1.5.30', '1.5.30'), 0);
  assert.equal(compareSemver('0.169.0', '0.170.0'), -1);
});

test('happy path: agy, codex, and external claude upgrade via 202 + SSE and update version', async t => {
  const { h, m, api } = await setupServer(t);

  // Capture SSE 'agents' events.
  const events: AgentInfo[][] = [];
  const sub = m.subscribeGlobal((type, data) => {
    if (type === 'agents') events.push((JSON.parse(data) as { agents: AgentInfo[] }).agents);
    return true;
  }, 'en', true);
  t.after(() => sub.close());

  // 1. agy upgrade
  writeFileSync(join(h.configDir, 'fake-upgrade-next-version'), '1.6.0');
  const agyRes = await api('POST', 'agents/agy/upgrade');
  assert.equal(agyRes.status, 202);
  await waitFor('agy upgrade done', () => m.agentInfo().find(a => a.id === 'agy')?.upgrade?.status === 'done');
  const agy = m.agentInfo().find(a => a.id === 'agy')!;
  assert.equal(agy.version, '1.6.0');
  assert.equal(agy.upgrade?.fromVersion, '1.5.30');
  assert.equal(agy.upgrade?.toVersion, '1.6.0');
  assert.equal(agy.upgrade?.updateAvailable, false);
  assert.ok(agy.upgrade?.output?.includes('Updating CLI...'));
  assert.ok(!agy.upgrade?.output?.includes('\x1b'));
  assert.ok(events.some(list => list.find(a => a.id === 'agy')?.upgrade?.status === 'upgrading'));
  assert.ok(events.some(list => list.find(a => a.id === 'agy')?.upgrade?.status === 'done'));

  // 2. codex upgrade
  writeFileSync(join(h.configDir, 'fake-upgrade-next-version'), '0.180.0');
  const codexRes = await api('POST', 'agents/codex/upgrade');
  assert.equal(codexRes.status, 202);
  await waitFor('codex upgrade done', () => m.agentInfo().find(a => a.id === 'codex')?.upgrade?.status === 'done');
  const codex = m.agentInfo().find(a => a.id === 'codex')!;
  assert.equal(codex.version, '0.180.0');
  assert.equal(codex.upgrade?.toVersion, '0.180.0');

  // 3. external claude upgrade (also updates dynamic GET /api/v1/info claudeVersion)
  writeFileSync(join(h.configDir, 'fake-upgrade-next-version'), '9.10.0');
  const claudeRes = await api('POST', 'agents/claude/upgrade');
  assert.equal(claudeRes.status, 202);
  await waitFor('claude upgrade done', () => m.agentInfo().find(a => a.id === 'claude')?.upgrade?.status === 'done');
  const claude = m.agentInfo().find(a => a.id === 'claude')!;
  assert.equal(claude.version, '9.10.0');
  assert.equal(claude.upgrade?.fromVersion, '9.9.9');
  assert.equal(claude.upgrade?.toVersion, '9.10.0');
  const infoRes = await api('GET', 'info');
  assert.equal(infoRes.status, 200);
  assert.equal(infoRes.data.claudeVersion, '9.10.0');

  // 4. check-update endpoint refreshes and broadcasts
  const checkRes = await api('POST', 'agents/agy/check-update');
  assert.equal(checkRes.status, 200);
  assert.equal(checkRes.data.agent.id, 'agy');
  assert.ok(checkRes.data.agent.upgrade.checkedAt);
});

test('busy session rejects upgrade with 409 agentBusy in en and zh', async t => {
  const { h, m, api } = await setupServer(t);
  const created = await api('POST', 'sessions', { cwd: h.cwd, agent: 'codex', prompt: 'hold' });
  assert.equal(created.status, 201);
  await waitFor('codex running', () => m.summary(created.data.id)?.state === 'running');

  const enRes = await api('POST', 'agents/codex/upgrade', undefined, 'en');
  assert.equal(enRes.status, 409);
  assert.match(enRes.data.error, /Wait for the current turn/i);

  const zhRes = await api('POST', 'agents/codex/upgrade', undefined, 'zh');
  assert.equal(zhRes.status, 409);
  assert.match(zhRes.data.error, /当前任务/);
});

test('concurrent upgrade returns 409 upgradeInProgress and session creation returns 409 agentUpgrading', async t => {
  const { h, m, api } = await setupServer(t);
  writeFileSync(join(h.configDir, 'fake-upgrade-delay'), '400');

  const first = await api('POST', 'agents/agy/upgrade');
  assert.equal(first.status, 202);
  assert.equal(first.data.agent.upgrade.status, 'upgrading');

  const second = await api('POST', 'agents/agy/upgrade');
  assert.equal(second.status, 409);
  assert.match(second.data.error, /already in progress/i);

  const createRes = await api('POST', 'sessions', { cwd: h.cwd, agent: 'agy' });
  assert.equal(createRes.status, 409);
  assert.match(createRes.data.error, /currently upgrading/i);

  const createZh = await api('POST', 'sessions', { cwd: h.cwd, agent: 'agy' }, 'zh');
  assert.equal(createZh.status, 409);
  assert.match(createZh.data.error, /正在升级中/);

  await waitFor('agy upgrade finishes', () => m.agentInfo().find(a => a.id === 'agy')?.upgrade?.status === 'done');
});

test('upgrade failure records error + output tail and agent recovers on refresh', async t => {
  const { h, m, api } = await setupServer(t);
  writeFileSync(join(h.configDir, 'fake-upgrade-fail'), '1');

  const res = await api('POST', 'agents/codex/upgrade');
  assert.equal(res.status, 202);
  await waitFor('codex upgrade error', () => m.agentInfo().find(a => a.id === 'codex')?.upgrade?.status === 'error');
  const codex = m.agentInfo().find(a => a.id === 'codex')!;
  assert.equal(codex.status, 'ready');
  assert.ok(codex.upgrade?.error);
  assert.ok(codex.upgrade?.output?.includes('manual upgrade required'));

  // Remove failure marker and verify subsequent upgrade succeeds.
  rmSync(join(h.configDir, 'fake-upgrade-fail'));
  const retry = await api('POST', 'agents/codex/upgrade');
  assert.equal(retry.status, 202);
  await waitFor('codex retry done', () => m.agentInfo().find(a => a.id === 'codex')?.upgrade?.status === 'done');
});

test('bundled Claude reports supported: false and rejects upgrade with 400', async t => {
  const { api } = await setupServer(t, { claudeBundled: true });
  const infoRes = await api('GET', 'info');
  const claude = (infoRes.data.agents as AgentInfo[]).find(a => a.id === 'claude')!;
  assert.equal(claude.upgrade?.supported, false);
  assert.match(String(claude.upgrade?.reason), /bundled/i);

  const upgradeRes = await api('POST', 'agents/claude/upgrade');
  assert.equal(upgradeRes.status, 400);
  assert.match(upgradeRes.data.error, /bundled/i);
});
