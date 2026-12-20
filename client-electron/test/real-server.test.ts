// The port against a real (sandbox) binaryd, for what matters once it talks
// to the owner's servers next to the native app:
// - the first layout sync of a client with nothing saved writes nothing to
//   the server (no pins, archive, group order or projects wiped or stamped);
//   with something saved it only adds to the server's (a union);
// - two clients on one session both get the permission request; the first
//   answer wins, the other gets the request taken away, and its late answer
//   is refused with a 409 that the session controller treats as settled.
// Needs the server built (cd ../server && npm ci && npm run build); the
// sandbox has its own home, port and fake agent (test/e2e/sandbox.mjs).

import { test, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { NetCore } from '../src/net/core.ts';
import { Organizer, type LayoutUpdate } from '../src/renderer/state/sidebar-organizer.ts';
import { ProjectStore, ProjectSync } from '../src/renderer/new-session/projects.ts';
import type { NetToRenderer, RendererToNet, StreamEvent } from '../src/shared/protocol.ts';
import type { Layout, SharedProject, Summary } from '../src/shared/wire.ts';

const built = existsSync(new URL('../../server/dist/src/main.js', import.meta.url));
const skip = built ? false : 'the server is not built (cd ../server && npm ci && npm run build)';

interface Sandbox {
  url: string;
  token: string;
  root: string;
  projects: string[];
  stop(): Promise<void>;
}

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const port = (s.address() as AddressInfo).port;
  await new Promise((r) => s.close(r));
  return port;
}

let sandbox: Promise<Sandbox> | undefined;
function sb(): Promise<Sandbox> {
  sandbox ??= (async () => {
    // A path in a variable: the sandbox is plain JavaScript without types.
    const path = './e2e/sandbox.mjs';
    const { startSandbox } = (await import(path)) as { startSandbox(o: { port: number; sessions: number }): Promise<Sandbox> };
    return startSandbox({ port: await freePort(), sessions: 3 });
  })();
  return sandbox;
}
after(async () => {
  if (sandbox) await (await sandbox).stop();
});

async function http<T>(s: Sandbox, method: string, path: string, body?: unknown): Promise<T> {
  const r = await fetch(s.url + '/api/v1' + path, {
    method,
    headers: { Authorization: `Bearer ${s.token}`, 'Content-Type': 'application/json', 'X-Binary-Agents': '1' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  if (!r.ok) throw Object.assign(new Error(text), { status: r.status });
  return JSON.parse(text) as T;
}

const cores = new Set<NetCore>();
afterEach(() => {
  for (const c of cores) c.shutdown();
  cores.clear();
});

/** One client app's network side: a NetCore with one page attached, recording what it posts. */
function client(s: Sandbox, server = 'srv') {
  const core = new NetCore();
  cores.add(core);
  const got: NetToRenderer[] = [];
  const handle = core.attach({ post: (m) => got.push(m) });
  core.configure([{ id: server, name: 'Sandbox', url: s.url, token: s.token, local: false }]);
  let id = 1;
  const call = async <T>(method: string, ...args: unknown[]): Promise<T> => {
    const n = id++;
    handle({ t: 'call', id: n, method, args } as RendererToNet);
    for (let i = 0; i < 400; i++) {
      const r = got.find((m) => m.t === 'reply' && m.id === n);
      if (r && r.t === 'reply') {
        if (r.ok) return r.value as T;
        throw Object.assign(new Error(r.error), { status: r.status });
      }
      await sleep(25);
    }
    throw new Error(`no reply to ${method}`);
  };
  return { core, got, call, server };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: string, fn: () => T | undefined | false, ms = 15_000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error('timed out waiting for ' + what);
    await sleep(25);
  }
}

const project = (id: string, folder: string, starred = false): SharedProject => ({
  id, name: id, folder, worktree: false, env: [], model: '', effort: '', permissionMode: '', starred,
});

test('first layout sync with nothing saved here: the server keeps its pins, archive, group order and projects, and nothing is sent', { skip }, async () => {
  const s = await sb();
  const seeded = await http<{ layout: Layout }>(s, 'PUT', '/layout', {
    pinned: ['pin-1', 'pin-2'], archived: ['arch-1'], groupOrder: ['Beta', 'Alpha'],
    projects: [project('p1', '/w/one', true), project('p2', '/w/two')],
    at: { pinned: 1000, archived: 2000, groupOrder: 3000, projects: 4000 },
  });
  const before = (await http<{ layout: Layout }>(s, 'GET', '/layout')).layout;
  assert.deepEqual(before, seeded.layout);

  const c = client(s);
  // The layout comes with the event stream on connecting, as the app gets it.
  const ev = await until('layout event', () => {
    const m = c.got.find((x) => x.t === 'global' && x.ev.type === 'layout');
    return m && m.t === 'global' && m.ev.type === 'layout' ? m.ev.layout : undefined;
  });
  const sent: unknown[] = [];
  const send = async (server: string, u: object) => {
    sent.push(u);
    return c.call<Layout>('putLayout', server, u);
  };
  // A first run: no sidebar.json, no projects, no sync stamps.
  const org = new Organizer({ send: (server, u: LayoutUpdate) => send(server, u), servers: () => [c.server], save: () => {} });
  const data: Record<string, unknown> = {};
  const store = new ProjectStore({ read: async (n) => data[n], write: async (n, v) => void (data[n] = v) });
  await store.load();
  const projects = new ProjectSync(store, (server, u) => send(server, u));
  org.receive(c.server, ev);
  projects.layout(c.server, ev);
  await sleep(300);

  assert.deepEqual(sent, [], 'nothing sent to the server');
  assert.deepEqual((await http<{ layout: Layout }>(s, 'GET', '/layout')).layout, before, 'the server layout is unchanged');
  // And the client took the server's state.
  assert.deepEqual([...org.layout(c.server).pinned].sort(), ['pin-1', 'pin-2']);
  assert.deepEqual([...org.layout(c.server).archived], ['arch-1']);
  assert.deepEqual(org.groupOrder, ['Beta', 'Alpha']);
  assert.deepEqual(store.sharedOn(c.server).map((p) => p.id).sort(), ['p1', 'p2']);
});

test('first layout sync with something saved here only adds to the server (a union, never a replacement)', { skip }, async () => {
  const s = await sb();
  await http(s, 'PUT', '/layout', { pinned: ['srv-pin'], groupOrder: ['Server Group'], at: { pinned: 10_000, groupOrder: 10_000 } });
  const c = client(s, 'srv2');
  const ev = await until('layout event', () => {
    const m = c.got.find((x) => x.t === 'global' && x.ev.type === 'layout');
    return m && m.t === 'global' && m.ev.type === 'layout' ? m.ev.layout : undefined;
  });
  const org = new Organizer({ send: (server, u) => c.call<Layout>('putLayout', server, u), servers: () => [c.server], save: () => {} });
  // Kept here before this client ever synced (pinnedAt 0): a pin and a group of its own.
  org.setPinned([{ server: c.server, session: 'local-pin' }], true);
  org.receive(c.server, ev);
  let layout: Layout | undefined;
  for (let i = 0; i < 100; i++) {
    layout = (await http<{ layout: Layout }>(s, 'GET', '/layout')).layout;
    if (layout.pinned.includes('local-pin')) break;
    await sleep(50);
  }
  assert.deepEqual([...layout!.pinned].sort(), ['local-pin', 'srv-pin'], 'the server keeps its pin and gets ours');
  assert.deepEqual(layout!.groupOrder.slice(0, 1), ['Server Group'], 'the server keeps its group order');
});

test('two clients on one session: both show the permission card; the first answer wins, the other card goes, a late answer gets 409', { skip }, async () => {
  const s = await sb();
  const a = client(s, 'one');
  const b = client(s, 'one');
  await until('both online', () => [a, b].every((c) => c.got.some((m) => m.t === 'status' && m.status.kind === 'online')));
  const created = await a.call<Summary>('createSession', 'one', { cwd: s.projects[0], prompt: 'please ask for permission' });
  const subA = await a.call<number>('openSession', 'one', created.id, 50);
  const subB = await b.call<number>('openSession', 'one', created.id, 50);
  const events = (c: ReturnType<typeof client>, sub: number) => c.got.filter((m): m is Extract<NetToRenderer, { t: 'stream' }> => m.t === 'stream' && m.sub === sub).map((m) => m.ev);
  const pending = (evs: StreamEvent[]) => {
    const ids = new Set<string>();
    for (const e of evs) {
      if ((e.type === 'snapshot' || e.type === 'delta') && e.permissions) for (const p of e.permissions) ids.add(p.id);
      if (e.type === 'permission') ids.add(e.permission.id);
      if (e.type === 'permissions') {
        ids.clear();
        for (const p of e.permissions) ids.add(p.id);
      }
      if (e.type === 'permission_resolved') ids.delete(e.id);
    }
    return [...ids];
  };
  const req = await until('A sees the request', () => pending(events(a, subA))[0]);
  await until('B sees the same request', () => pending(events(b, subB)).includes(req));

  await a.call('respond', 'one', created.id, req, { behavior: 'allow' });
  await until('B is told it is resolved', () => events(b, subB).some((e) => e.type === 'permission_resolved' && e.id === req));
  assert.deepEqual(pending(events(b, subB)), []);
  // B's answer arriving after A's: refused, with 409, which SessionController.respond takes as settled (no error shown).
  await assert.rejects(b.call('respond', 'one', created.id, req, { behavior: 'deny', message: 'late' }), (err: { status?: number }) => err.status === 409);
});
