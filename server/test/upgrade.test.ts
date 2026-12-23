import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createServer } from 'node:http';
import { chmodSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { AgentUpgrader, appendTail, compareSemver, stripAnsi } from '../src/agent-upgrade.js';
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

test('Antigravity checks the platform manifest and drops stale results if a manual check fails', async t => {
  const h = await harness();
  t.after(() => h.close());
  const up = new AgentUpgrader({}, {
    resolveContext: () => ({ cfg: h.manager.cfg, claudeBin: FAKE, status: 'ready' }),
    currentVersion: () => '1.6.2', probeVersion: async () => '1.6.2',
    onChange() {}, log() {},
  });
  t.after(() => up.shutdown());
  let version = '1.6.3';
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({ version }));
  await up.checkUpdate('agy');
  assert.match(String(request.mock.calls[0].arguments[0]), /\/manifests\/(linux|darwin)_(amd64|arm64)\.json$/);
  assert.equal(up.stateFor('agy').updateAvailable, true);
  version = '1.6.2';
  await up.checkUpdate('agy');
  assert.equal(request.mock.callCount(), 1);
  await up.checkUpdate('agy', true);
  assert.equal(up.stateFor('agy').updateAvailable, false);
  version = 'invalid';
  await up.checkUpdate('agy', true);
  assert.equal(up.stateFor('agy').latestVersion, undefined);
  assert.equal(up.stateFor('agy').updateAvailable, undefined);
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

for (const agent of ['codex', 'agy'] as const) {
  test(`${agent}: live processes survive an upgrade, including sessions created during installation`, async t => {
    const { h, m, api } = await setupServer(t);
    const pause = join(h.configDir, 'fake-upgrade-paused');
    writeFileSync(pause, '');
    writeFileSync(join(h.configDir, 'fake-upgrade-next-version'), '2.0.0');
    const before = m.registry.info[agent].version;
    const create = async () => {
      const res = await api('POST', 'sessions', { cwd: h.cwd, agent });
      assert.equal(res.status, 201, res.data.error);
      return m.session(res.data.id)!;
    };
    const report = async (id: string) => {
      const s = m.session(id)!;
      const res = await api('POST', `sessions/${id}/messages`, { text: 'report process' });
      assert.equal(res.status, 202, res.data.error);
      await waitFor('process report', () => s.state === 'idle');
      return s.preview;
    };
    const busy = await create();
    const idle = await create();
    const busyProcess = await report(busy.id);
    const idleProcess = await report(idle.id);
    assert.ok(busyProcess.startsWith(before + ' pid='));
    await busy.send('hold');
    await waitFor('turn running', () => busy.state === 'running');
    assert.equal((await api('PUT', `agents/${agent}`, { enabled: false })).status, 409);
    const start = await api('POST', `agents/${agent}/upgrade`);
    assert.equal(start.status, 202, start.data.error);
    await waitFor('installer started', () => !!m.upgrader.stateFor(agent).output);
    const duplicate = await api('POST', `agents/${agent}/upgrade`);
    assert.equal(duplicate.status, 409);
    assert.match(duplicate.data.error, /already in progress/i);
    assert.equal((await api('PUT', `agents/${agent}`, { enabled: false })).status, 409);
    assert.equal(m.cannotRun(idle.id), undefined);
    assert.equal(await report(idle.id), idleProcess);
    const during = await create();
    const duringProcess = await report(during.id);
    assert.ok(duringProcess.startsWith(before + ' pid='));
    assert.ok(m.upgrader.isUpgrading(agent));

    rmSync(pause);
    await waitFor('upgrade finished', () => m.upgrader.stateFor(agent).status === 'done');
    assert.equal(m.registry.info[agent].version, '2.0.0');
    assert.equal(busy.state, 'running');
    await busy.interrupt();
    await waitFor('interrupted', () => busy.state === 'idle');
    assert.equal(await report(busy.id), busyProcess);
    assert.equal(await report(idle.id), idleProcess);
    assert.equal(await report(during.id), duringProcess);
    assert.match(await report((await create()).id), /^2\.0\.0 pid=/);
  });
}

test('external Claude update preserves a pending approval and permits a new session', async t => {
  const { h, m, api } = await setupServer(t);
  const s = m.session((await m.create({ cwd: h.cwd, prompt: 'permission' })).id)!;
  await waitFor('Claude approval', () => s.state === 'waiting');
  writeFileSync(join(h.configDir, 'fake-upgrade-delay'), '500');
  const res = await api('POST', 'agents/claude/upgrade');
  assert.equal(res.status, 202, res.data.error);
  const created = await api('POST', 'sessions', { cwd: h.cwd, agent: 'claude', prompt: 'hello' });
  assert.equal(created.status, 201, created.data.error);
  const other = m.session(created.data.id)!;
  await waitFor('Claude update', () => m.upgrader.stateFor('claude').status === 'done');
  await waitFor('new Claude reply', () => other.preview === 'echo: hello');
  assert.equal(s.state, 'waiting');
  assert.equal(s.pendingCount, 1);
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

test('npm Codex skips a current CLI and updates only its own prefix without running the daemon installer', async t => {
  const h = await harness();
  t.after(() => h.close());
  const prefix = join(realpathSync(h.root), 'node prefix');
  const bin = join(prefix, 'bin');
  mkdirSync(bin, { recursive: true });
  for (const [name, file, body] of [
    ['codex', '@openai/codex/bin/codex.js', 'echo unwanted-daemon; exit 1'],
    ['npm', 'npm/bin/npm-cli.js', `set -e
echo "$@"
mkdir -p "$4/bin" "$4/lib/node_modules/@openai/codex/bin"
cli="$4/lib/node_modules/@openai/codex/bin/codex.js"
echo '#!/bin/sh' > "$cli"
echo "echo $STAGED_VERSION" >> "$cli"
chmod +x "$cli"
ln -s "$cli" "$4/bin/codex"`],
  ]) {
    const target = join(prefix, 'lib/node_modules', file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, '#!/bin/sh\n' + body + '\n', { mode: 0o755 });
    symlinkSync(target, join(bin, name));
  }
  const env = { PATH: bin + ':/usr/bin:/bin', BINARY_FAKE_LATEST_VERSION: '0.179.0', STAGED_VERSION: 'invalid' };
  const up = new AgentUpgrader(env, {
    resolveContext: () => ({ cfg: h.manager.cfg, claudeBin: FAKE }),
    currentVersion: () => '0.179.0', probeVersion: async () => env.BINARY_FAKE_LATEST_VERSION,
    onChange() {}, log() {},
  });
  t.after(() => up.shutdown());
  await up.startUpgrade('codex');
  assert.equal(up.stateFor('codex').status, 'done');
  assert.equal(up.stateFor('codex').output, undefined);
  env.BINARY_FAKE_LATEST_VERSION = '0.180.0';
  await up.startUpgrade('codex');
  await waitFor('invalid update rejected', () => !up.isUpgrading('codex'));
  assert.equal(up.stateFor('codex').status, 'error');
  assert.match(readFileSync(join(bin, 'codex'), 'utf8'), /unwanted-daemon/);
  // Move npm off the Codex prefix, as on a host with npm prefix -g = ~/.local.
  const systemBin = join(h.root, 'system', 'bin');
  mkdirSync(systemBin, { recursive: true });
  const npmFile = realpathSync(join(bin, 'npm'));
  const systemNpm = join(h.root, 'system', 'lib/node_modules/npm/bin/npm-cli.js');
  mkdirSync(dirname(systemNpm), { recursive: true });
  writeFileSync(systemNpm, readFileSync(npmFile), { mode: 0o755 });
  rmSync(join(bin, 'npm'));
  symlinkSync(systemNpm, join(systemBin, 'npm'));
  env.PATH = bin + ':' + systemBin + ':/usr/bin:/bin';
  env.STAGED_VERSION = '0.180.0';
  await up.startUpgrade('codex');
  await waitFor('npm completed', () => !up.isUpgrading('codex'));
  assert.equal(up.stateFor('codex').toVersion, '0.180.0');
  assert.ok(up.stateFor('codex').output?.startsWith(`install --global --prefix ${prefix}/lib/node_modules/@openai/.binary-codex-`));
  assert.match(readFileSync(join(bin, 'codex'), 'utf8'), /0\.180\.0/);
});

test('a background helper holding the update pipes open does not block completion', async t => {
  const h = await harness();
  t.after(() => h.close());
  const cli = join(h.root, 'codex');
  writeFileSync(cli, '#!/bin/sh\necho finished\nsleep 5 &\n', { mode: 0o755 });
  h.manager.cfg.data.agentPaths = { codex: cli };
  const up = new AgentUpgrader({ PATH: '/bin:/usr/bin' }, {
    resolveContext: () => ({ cfg: h.manager.cfg, claudeBin: FAKE }),
    currentVersion: () => '1', probeVersion: async () => '2',
    onChange() {}, log() {},
  });
  t.after(() => up.shutdown());
  await up.startUpgrade('codex');
  await waitFor('CLI exit without waiting for helper', () => !up.isUpgrading('codex'), 3000);
  assert.equal(up.stateFor('codex').status, 'done');
  assert.equal(up.stateFor('codex').output, 'finished\n');
});

test('Codex update cancellation releases the agent for another attempt', async t => {
  const { h, m, api } = await setupServer(t);
  writeFileSync(join(h.configDir, 'fake-upgrade-delay'), '10000');
  assert.equal((await api('POST', 'agents/codex/upgrade')).status, 202);
  await waitFor('updater started', () => !!m.upgrader.stateFor('codex').output);
  assert.equal((await api('POST', 'agents/codex/upgrade/cancel')).status, 200);
  await waitFor('updater stopped', () => !m.upgrader.isUpgrading('codex'), 5000);
  assert.match(String(m.upgrader.stateFor('codex').error), /cancel/i);
  rmSync(join(h.configDir, 'fake-upgrade-delay'));
  assert.equal((await api('POST', 'agents/codex/upgrade')).status, 202);
  await waitFor('retry completed', () => m.upgrader.stateFor('codex').status === 'done');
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
