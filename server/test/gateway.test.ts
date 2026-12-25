import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { loadConfig } from '../src/config.js';
import { build, call, root, socket, type Fleet } from '../src/control.js';
import { waitIdle } from '../src/idle.js';
import { sessionId } from '../src/proxy.js';
import { FAKE } from './helpers.js';

test('session routes decode native ids while new forks use the primary', () => {
  const route = (path: string) => sessionId(new URL('/api/v1/' + path, 'http://localhost'));
  assert.equal(route('sessions/agy%3Ax/messages'), 'agy:x');
  assert.equal(route('commands?session=codex%3Ay'), 'codex:y');
  assert.equal(route('sessions/123/fork'), undefined);
});

async function until(check: () => Promise<boolean>, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(50);
  }
  throw Error('Timed out waiting for runtime state');
}

test('real gateway swaps builds, keeps SSE, approvals and background work, and reconnects after SIGKILL', async t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'bd-')));
  const config = loadConfig(home);
  const port = createServer().listen(0, '127.0.0.1');
  await once(port, 'listening');
  const address = port.address();
  assert.ok(address && typeof address !== 'string');
  config.data.listen = '127.0.0.1:' + address.port;
  config.data.claudePath = FAKE;
  config.data.agents = { codex: false, agy: false };
  config.data.desktopLinks = false;
  config.save();
  port.close();
  const env = { ...process.env, CLAUDE_CONFIG_DIR: join(home, 'claude') };
  mkdirSync(join(env.CLAUDE_CONFIG_DIR, 'projects'), { recursive: true });
  const start = () => spawn(process.execPath, [join(root, 'dist/src/main.js'), 'serve', '--gateway', '--home', home], { env, stdio: 'inherit' });
  const admin = socket(home);
  const status = () => call<Fleet>(admin, 'status');
  const base = 'http://' + config.data.listen;
  const headers = { Authorization: 'Bearer ' + config.data.token };
  const abort = new AbortController();
  let child = start();
  const ready = () => until(async () => {
    if (child.exitCode !== null) throw Error('Gateway exited');
    return fetch(base + '/healthz').then(r => r.ok, () => false);
  }, 60_000); // The initial runtime copies the bundled SDK before serving.
  t.after(async () => {
    abort.abort();
    try { await call(admin, 'stop'); } catch {
      try {
        const f: Fleet = JSON.parse(readFileSync(join(home, 'runtimes.json'), 'utf8'));
        for (const r of [f.active, ...f.draining]) process.kill(r.pid, 'SIGTERM');
        await sleep(500);
      } catch {}
    }
    child.kill();
    rmSync(home, { recursive: true, force: true });
  });
  const api = async (path: string, body?: unknown, method = body ? 'POST' : 'GET') => {
    const res = await fetch(base + '/api/v1/' + path, { headers, method, body: JSON.stringify(body) });
    assert.ok(res.ok, path + ' ' + res.status + ' ' + (res.ok ? '' : await res.text()));
    return res.json() as Promise<any>;
  };
  const events = async (path: string) => {
    const res = await fetch(base + '/api/v1/' + path + '?compress=gzip', { headers, signal: AbortSignal.any([abort.signal, AbortSignal.timeout(30_000)]) });
    assert.equal(res.headers.get('content-encoding'), 'gzip');
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    return async (type: string) => {
      for (;;) {
        while (!buf.includes('\n\n')) {
          const { done, value } = await reader.read();
          assert.ok(!done, 'unexpected disconnect');
          buf += decoder.decode(value, { stream: true });
        }
        const end = buf.indexOf('\n\n');
        const line = buf.slice(0, end).split('\n').find(l => l.startsWith('data: '));
        buf = buf.slice(end + 2);
        if (line && JSON.parse(line.slice(6)).type === type) return JSON.parse(line.slice(6));
      }
    };
  };
  await ready();
  assert.equal((await fetch(base + '/api/v1/sessions')).status, 401);
  assert.equal((await fetch(base + '/stop', { method: 'POST', headers })).status, 404);
  const first = await status();
  const expected = build();
  await call(admin, 'upgrade', { expected });
  assert.equal((await status()).active.pid, first.active.pid);
  await assert.rejects(call(admin, 'upgrade', { expected: { ...expected, storage: 99 } }), /Incompatible/);
  await assert.rejects(call(admin, 'upgrade', { expected: { ...expected, version: 'broken' } }), /mismatch/);
  assert.equal((await status()).active.pid, first.active.pid);
  const quota = (await api('usage?refresh=1&probe=1')).usage;
  assert.equal(quota.windows[0].percent, 37);
  const { id } = await api('sessions', { cwd: home, prompt: 'permission wake-parent', title: 'old' });
  const path = 'sessions/' + id;
  await until(async () => (await api(path)).pending === 1);
  const globalEvent = await events('events');
  await globalEvent('sessions');
  const sessionEvent = await events(path + '/events');
  const approval = (await sessionEvent('snapshot')).permissions[0].id;
  await call(admin, 'upgrade', { expected, force: true });
  const next = await status();
  assert.deepEqual((await api('info')).usage, quota);
  assert.notEqual(next.active.pid, first.active.pid);
  assert.deepEqual(next.draining[0].sessions, [id]);
  assert.equal((await globalEvent('sessions')).sessions.find((s: { id: string }) => s.id === id).pending, 1);
  const owner = async (path: string) => {
    const res = await fetch(base + '/api/v1/' + path, { headers });
    await res.text();
    return res.headers.get('x-binary-runtime');
  };
  assert.equal(await owner(path), first.active.id);
  await assert.rejects(call(admin, 'stop'), /busy/);
  assert.equal(await waitIdle(config, { gateway: true, everyMs: 20, timeoutMs: 80, log: () => {} }), false);
  const other = await api('sessions', { cwd: home, title: 'new' });
  assert.ok((await api('sessions')).sessions.some((s: { id: string }) => s.id === other.id));
  assert.equal(await owner('sessions/' + other.id), next.active.id);
  await api(path, { title: 'changed' }, 'PATCH');
  await api(path + '/permissions/' + approval, { behavior: 'allow' });
  assert.equal((await sessionEvent('permission_resolved')).id, approval);
  await until(async () => (await api(path)).state === 'idle');
  await sleep(1200);
  assert.equal((await status()).draining[0].pid, first.active.pid);
  child.kill('SIGKILL');
  await once(child, 'exit');
  child = start();
  await ready();
  assert.equal((await status()).active.pid, next.active.pid);
  assert.equal((await status()).draining[0].pid, first.active.pid);
  await api(path + '/tasks/agent_1/stop', {});
  await sleep(1200);
  assert.equal(await owner(path), first.active.id);
  await until(async () => (await api(path)).state === 'running');
  assert.equal(await owner(path), first.active.id);
  const registry = join(env.CLAUDE_CONFIG_DIR, 'sessions');
  mkdirSync(registry, { recursive: true });
  const record = join(registry, 'parent.json');
  writeFileSync(record, JSON.stringify({ sessionId: id, pid: process.pid, status: 'busy' }));
  await until(async () => JSON.stringify(await api(path + '/entries')).includes('echo: <task-notification>'));
  await sleep(1300);
  assert.equal(await owner(path), first.active.id);
  rmSync(record);
  await until(async () => !(await status()).draining.length);
  assert.equal(await owner(path), next.active.id);
  assert.equal((await api(path)).title, 'changed');
  assert.equal((await api('sessions/' + other.id)).title, 'new');
  await api(path + '/messages', { text: 'next turn' });
  await until(async () => (await api(path)).state === 'idle');
  assert.match(JSON.stringify(await api(path + '/entries')), /next turn/);
  config.data.token = 'changed';
  config.save();
  await assert.rejects(call(admin, 'upgrade', { expected }), /configuration changed/);
  assert.ok(await waitIdle(config, { gateway: true, everyMs: 20, timeoutMs: 3000, log: () => {} }));
  await call(admin, 'stop');
});
