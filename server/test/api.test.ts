import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, request, type IncomingHttpHeaders, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGunzip, gunzipSync } from 'node:zlib';
import { after, before, test } from 'node:test';
import { createHandler } from '../src/api.js';
import { Store, type Layout } from '../src/store.js';
import { harness, transcriptLine, writeTranscript, type Harness } from './helpers.js';

let h: Harness;
let server: Server;
let base: string;
const TOKEN = 'test-token';

before(async () => {
  // Sending launches a claude that does not exist: failures must be reported.
  h = await harness({ claudePath: '/nonexistent/claude' });
  server = createServer(
    createHandler({ manager: h.manager, token: TOKEN, name: 'test', version: '0', claudePath: '/x', claudeVersion: '0', log: () => {} }),
  );
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address() as { port: number };
  base = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  server.closeAllConnections();
  server.close();
  await h.close();
});

async function call(method: string, path: string, body?: unknown, token: string | null = TOKEN): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(base + path, {
    method,
    headers: { ...(token && { Authorization: `Bearer ${token}` }), ...(body !== undefined && { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : {} };
}

test('auth', async () => {
  assert.equal((await call('GET', '/api/v1/info', undefined, null)).status, 401);
  assert.equal((await call('GET', '/api/v1/info', undefined, 'wrong')).status, 401);
  const info = await call('GET', '/api/v1/info');
  assert.equal(info.status, 200);
  assert.equal(info.json.name, 'test');
  assert.ok(Array.isArray(info.json.effortLevels));
  assert.equal((await call('GET', '/healthz', undefined, null)).status, 200);
  const q = await fetch(`${base}/api/v1/info?token=${TOKEN}`);
  assert.equal(q.status, 200);
});

test('GitHub issue metadata uses the authenticated server account and validates the reference', async (t) => {
  const path = '/api/v1/github/issue?repository=org%2Fprivate&number=42';
  assert.equal((await call('GET', path, undefined, null)).status, 401);
  assert.equal((await call('GET', '/api/v1/info')).json.githubIssueDetails, true);
  for (const repository of ['org/..', 'org/repo/pulls', 'https://example.com/repo']) {
    assert.equal((await call('GET', `/api/v1/github/issue?repository=${encodeURIComponent(repository)}&number=42`)).status, 400);
  }
  assert.equal((await call('GET', path + 'x')).status, 400);

  const bin = mkdtempSync(join(tmpdir(), 'binary-gh-'));
  const previous = process.env.PATH;
  process.env.PATH = bin + ':' + previous;
  t.after(() => {
    process.env.PATH = previous;
    rmSync(bin, { recursive: true, force: true });
  });
  const details = { title: 'Fix sync', state: 'closed', updated_at: '2026-11-26T00:00:00Z', draft: false,
    pull_request: { merged_at: '2026-11-26T00:00:00Z' } };
  writeFileSync(join(bin, 'gh'), `#!/bin/sh
[ "$1 $2 $3 $4 $5 $7" = "api --hostname github.com --method GET --jq" ] || exit 1
case "$6" in
  repos/org/private/issues/42) ;;
  repos/org/private/pulls/42) echo '{"head":{"ref":"feature"},"base":{"ref":"main"}}'; exit 0 ;;
  *) exit 1 ;;
esac
echo '${JSON.stringify(details)}'
`, { mode: 0o755 });
  assert.deepEqual(await call('GET', path), { status: 200, json: details });
  assert.deepEqual((await call('GET', path + '&kind=PR')).json, { head: { ref: 'feature' }, base: { ref: 'main' } });
  assert.equal((await call('GET', path.replace('42', '43'))).status, 502);
});

test('create, list, update and errors', async () => {
  const created = await call('POST', '/api/v1/sessions', { cwd: h.cwd, title: 't1', effort: 'high' });
  assert.equal(created.status, 201);
  const id = created.json.id as string;
  assert.equal(created.json.title, 't1');
  assert.equal(created.json.effort, 'high');
  assert.equal(created.json.live, false);
  assert.equal(typeof created.json.createdAt, 'string');

  assert.equal((await call('POST', '/api/v1/sessions', { cwd: 'relative/path' })).status, 400);
  assert.equal((await call('POST', '/api/v1/sessions', '{bad')).status, 400);
  const list = await call('GET', '/api/v1/sessions');
  assert.equal((list.json.sessions as unknown[]).length, 1);
  assert.equal((await call('GET', '/api/v1/sessions/nope')).status, 404);
  assert.equal((await call('POST', `/api/v1/sessions/${id}/interrupt`)).status, 409);
  assert.equal((await call('POST', `/api/v1/sessions/${id}/permissions/x`, { behavior: 'maybe' })).status, 400);
  assert.equal((await call('POST', `/api/v1/sessions/${id}/permissions/x`, { behavior: 'allow' })).status, 409);
  assert.equal((await call('DELETE', `/api/v1/sessions/${id}`)).status, 405);

  const patched = await call('PATCH', `/api/v1/sessions/${id}`, { model: 'opus', tag: 'g1' });
  assert.equal(patched.status, 200);
  assert.equal((patched.json.session as Record<string, unknown>).model, 'opus');
  assert.equal((patched.json.session as Record<string, unknown>).tag, 'g1');

  // claude can't be launched here: the error is returned and kept on the session.
  const sent = await call('POST', `/api/v1/sessions/${id}/messages`, { text: 'hi' });
  assert.equal(sent.status, 502);
  const sum = await call('GET', `/api/v1/sessions/${id}`);
  assert.equal(sum.json.state, 'error');
  assert.ok(sum.json.error);
  assert.equal((await call('POST', `/api/v1/sessions/${id}/messages`, { text: '  ' })).status, 400);

  const subs = await call('GET', `/api/v1/sessions/${id}/subagents`);
  assert.deepEqual(subs.json, { subagents: [] });
  assert.equal((await call('GET', '/api/v1/sessions/nope/subagents')).status, 404);
});

test('event stream starts with a snapshot', async () => {
  const ctrl = new AbortController();
  const res = await fetch(`${base}/api/v1/events`, { headers: { Authorization: `Bearer ${TOKEN}` }, signal: ctrl.signal });
  assert.match(res.headers.get('content-type') ?? '', /^text\/event-stream/);
  const reader = res.body!.getReader();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    assert.ok(!done, 'stream ended without events');
    buf += new TextDecoder().decode(value);
    const line = buf.split('\n').find((l) => l.startsWith('data: '));
    if (line) {
      assert.equal(JSON.parse(line.slice(6)).type, 'sessions');
      break;
    }
  }
  ctrl.abort();
});

test('task output serves a bounded log for its session and rejects links', async (t) => {
  const created = await call('POST', '/api/v1/sessions', { cwd: h.cwd });
  assert.equal(created.status, 201);
  const id = created.json.id as string;
  const dir = join('/tmp', `claude-${process.getuid?.() ?? 'user'}`, h.cwd.replace(/[^a-zA-Z0-9]/g, '-'), id, 'tasks');
  mkdirSync(dir, { recursive: true });
  t.after(() => rmSync(join(dir, '..', '..'), { recursive: true, force: true }));
  const path = `/api/v1/sessions/${id}/tasks`;
  const log = join(dir, 'b1.output');
  writeFileSync(log, 'first\nsecond\n');
  assert.deepEqual(await call('GET', `${path}/b1/output`), {
    status: 200, json: { text: 'first\nsecond\n', truncated: false },
  });
  writeFileSync(log, '前'.repeat(64 * 1024) + '后');
  const tail = await call('GET', `${path}/b1/output`);
  assert.equal(tail.status, 200);
  assert.deepEqual(tail.json, { text: '前'.repeat(21844) + '后', truncated: true });
  symlinkSync(log, join(dir, 'b2.output'));
  assert.equal((await call('GET', `${path}/b2/output`)).status, 404);
  assert.equal((await call('GET', `${path}/..%2Fb1/output`)).status, 404);
  assert.equal((await call('GET', '/api/v1/sessions/nope/tasks/b1/output')).status, 404);
});

test('layout: newest change per field wins, shared over the event stream', async () => {
  const empty = await call('GET', '/api/v1/layout');
  assert.deepEqual(empty.json.layout, {
    pinned: [], archived: [], groupOrder: [], projects: [], at: { pinned: 0, archived: 0, groupOrder: 0, projects: 0 },
  });

  const set = await call('PUT', '/api/v1/layout', { pinned: ['a', 'b', 'a'], groupOrder: ['g2', 'g1'], at: { pinned: 200, groupOrder: 200 } });
  assert.equal(set.status, 200);
  assert.deepEqual((set.json.layout as Layout).pinned, ['a', 'b']);
  // An older change (from a client that was offline) doesn't undo a newer one; other fields still apply.
  const stale = await call('PUT', '/api/v1/layout', { pinned: ['c'], archived: ['x'], at: { pinned: 100, archived: 100 } });
  assert.deepEqual(stale.json.layout, {
    pinned: ['a', 'b'], archived: ['x'], groupOrder: ['g2', 'g1'], projects: [], at: { pinned: 200, archived: 100, groupOrder: 200, projects: 0 },
  });
  assert.equal((await call('PUT', '/api/v1/layout', { pinned: 'a' })).status, 400);
  assert.equal((await call('PUT', '/api/v1/layout', { archived: [1] })).status, 400);

  // Projects are kept as clients send them, the newest list winning.
  const proj = { id: 'p1', name: 'binary', folder: '/src/binary', starred: true, env: [{ key: 'A', value: 'b' }] };
  const withProjects = await call('PUT', '/api/v1/layout', { projects: [proj], at: { projects: 300 } });
  assert.deepEqual((withProjects.json.layout as Layout).projects, [proj]);
  const older = await call('PUT', '/api/v1/layout', { projects: [], at: { projects: 250 } });
  assert.deepEqual((older.json.layout as Layout).projects, [proj]);
  assert.equal((await call('PUT', '/api/v1/layout', { projects: [{ name: 'no id' }] })).status, 400);
  assert.equal((await call('PUT', '/api/v1/layout', { projects: ['p1'] })).status, 400);

  // Clients get it right after the session list, and again whenever it changes.
  const ctrl = new AbortController();
  const res = await fetch(`${base}/api/v1/events`, { headers: { Authorization: `Bearer ${TOKEN}` }, signal: ctrl.signal });
  const reader = res.body!.getReader();
  let buf = '';
  const layouts = () => [...buf.matchAll(/event: layout\ndata: (.*)\n\n/g)].map((m) => JSON.parse(m[1]).layout as Layout);
  while (layouts().length < 1) buf += new TextDecoder().decode((await reader.read()).value);
  assert.deepEqual(layouts()[0].pinned, ['a', 'b']);
  // Without a time, the change is stamped now.
  const now = await call('PUT', '/api/v1/layout', { pinned: [] });
  assert.ok((now.json.layout as Layout).at.pinned > 200);
  while (layouts().length < 2) buf += new TextDecoder().decode((await reader.read()).value);
  assert.deepEqual(layouts()[1], now.json.layout);
  ctrl.abort();

  // It is kept across restarts.
  h.manager.store.flush();
  assert.deepEqual(new Store(join(h.root, 'home')).layout(), now.json.layout);
});

test('directory browsing', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'binaryd-dirs-')));
  mkdirSync(join(dir, 'repo', '.git'), { recursive: true });
  mkdirSync(join(dir, '.hidden'));
  writeFileSync(join(dir, 'file.txt'), '');
  const listing = await call('GET', `/api/v1/fs/dirs?path=${encodeURIComponent(dir)}`);
  assert.deepEqual(listing.json.entries, [{ name: 'repo', path: join(dir, 'repo'), isGit: true }]);
  const withHidden = await call('GET', `/api/v1/fs/dirs?path=${encodeURIComponent(dir)}&hidden=1`);
  assert.equal((withHidden.json.entries as unknown[]).length, 2);
  const made = await call('POST', '/api/v1/fs/mkdir', { path: join(dir, 'new', 'nested') });
  assert.equal(made.status, 201);
  assert.ok(statSync(join(dir, 'new', 'nested')).isDirectory());
  assert.equal((await call('GET', '/api/v1/fs/dirs?path=relative')).status, 400);
});

test('text follows Accept-Language', async () => {
  const get = (lang?: string) =>
    fetch(`${base}/api/v1/sessions/nope`, { headers: { Authorization: `Bearer ${TOKEN}`, ...(lang && { 'Accept-Language': lang }) } }).then(
      async (r) => ({ lang: r.headers.get('content-language'), body: (await r.json()) as { error: string } }),
    );
  assert.deepEqual(await get('en'), { lang: 'en', body: { error: 'Session not found' } });
  const zh = await get('zh-CN');
  assert.equal(zh.lang, 'zh');
  assert.notEqual(zh.body.error, 'Session not found');
  assert.deepEqual(await get(), { lang: 'en', body: { error: 'Session not found' } });
  const r = await fetch(`${base}/api/v1/info`, { headers: { Authorization: 'Bearer wrong', 'Accept-Language': 'en' } });
  assert.deepEqual(await r.json(), { error: 'Invalid token' });
});

test('a session in a linked worktree reports its main repository', async () => {
  const main = join(h.root, 'wtrepo');
  const wt = join(h.root, 'wt-2026-01-01');
  mkdirSync(join(main, '.git', 'worktrees', 'wt'), { recursive: true });
  mkdirSync(wt, { recursive: true });
  writeFileSync(join(wt, '.git'), `gitdir: ${join(main, '.git', 'worktrees', 'wt')}\n`);
  const id = randomUUID();
  writeTranscript(h.configDir, wt, id, [transcriptLine(id, wt, randomUUID(), null, 'user', 'hi')]);
  await h.manager.refreshList();
  const list = await call('GET', '/api/v1/sessions');
  const sum = (list.json.sessions as { id: string; mainDir?: string }[]).find((s) => s.id === id);
  assert.equal(sum?.mainDir, main);
});

test('sending to a session whose folder is gone is refused', async () => {
  const id = randomUUID();
  const gone = join(h.root, 'gone');
  writeTranscript(h.configDir, gone, id, [transcriptLine(id, gone, randomUUID(), null, 'user', 'old')]);
  await h.manager.refreshList();
  const list = await call('GET', '/api/v1/sessions');
  const sum = (list.json.sessions as { id: string; cwdExists?: boolean }[]).find((s) => s.id === id);
  assert.equal(sum?.cwdExists, false);
  const res = await call('POST', `/api/v1/sessions/${id}/messages`, { text: 'hi' });
  assert.equal(res.status, 409);
  assert.match(res.json.error as string, new RegExp(`${gone}$`));
});

/** Opens an SSE stream and resolves with the first event of the given type (and the response headers). */
function firstEvent(path: string, type: string, headers: Record<string, string> = {}): Promise<{ data: Record<string, unknown>; headers: IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = request(base + path, { headers: { Authorization: `Bearer ${TOKEN}`, ...headers } }, (res) => {
      const body = res.headers['content-encoding'] === 'gzip' ? res.pipe(createGunzip()) : res;
      let buf = '';
      body.on('data', (chunk: Buffer) => {
        buf += chunk.toString();
        const m = new RegExp(`event: ${type}\\ndata: (.*)\\n\\n`).exec(buf);
        if (m) {
          resolve({ data: JSON.parse(m[1]) as Record<string, unknown>, headers: res.headers });
          req.destroy();
        }
      });
      body.on('error', () => undefined);
    });
    req.on('error', (err) => (err.message.includes('socket hang up') ? undefined : reject(err)));
    req.end();
    setTimeout(() => reject(new Error(`no ${type} event`)), 5000).unref();
  });
}

test('gzip, snapshot size, resuming from cached uuids and paging by uuid', async () => {
  const id = randomUUID();
  const uuids = Array.from({ length: 6 }, () => randomUUID());
  writeTranscript(
    h.configDir,
    h.cwd,
    id,
    uuids.map((u, i) => transcriptLine(id, h.cwd, u, i ? uuids[i - 1] : null, i % 2 ? 'assistant' : 'user', `message ${i} ` + 'x'.repeat(400))),
  );
  await h.manager.refreshList();

  // Plain JSON replies are gzipped only for clients that take it.
  const raw = (headers: Record<string, string>) =>
    new Promise<{ encoding?: string; json: { entries: { uuid: string }[] } }>((resolve, reject) => {
      request(base + `/api/v1/sessions/${id}/entries`, { headers: { Authorization: `Bearer ${TOKEN}`, ...headers } }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const body = Buffer.concat(chunks);
          const text = res.headers['content-encoding'] === 'gzip' ? gunzipSync(body).toString() : body.toString();
          resolve({ encoding: res.headers['content-encoding'], json: JSON.parse(text) });
        });
      })
        .on('error', reject)
        .end();
    });
  const zipped = await raw({ 'Accept-Encoding': 'gzip, deflate' });
  assert.equal(zipped.encoding, 'gzip');
  assert.equal(zipped.json.entries.length, 6);
  assert.equal((await raw({})).encoding, undefined);

  // A gzipped event stream still delivers events as they happen.
  const snap = await firstEvent(`/api/v1/sessions/${id}/events?tail=2&compress=gzip`, 'snapshot', { 'Accept-Encoding': 'gzip' });
  assert.equal(snap.headers['content-encoding'], 'gzip');
  assert.deepEqual((snap.data.entries as { uuid: string }[]).map((e) => e.uuid), uuids.slice(4));
  assert.equal(snap.data.hasMore, true);

  // From a cache: only what follows the newest uuid the log still has.
  const delta = await firstEvent(`/api/v1/sessions/${id}/events?tail=60&after=${randomUUID()},${uuids[3]},${uuids[1]}`, 'delta');
  assert.equal(delta.data.anchor, uuids[3]);
  assert.deepEqual((delta.data.entries as { uuid: string }[]).map((e) => e.uuid), uuids.slice(4));
  assert.ok(delta.data.session);
  // Unknown uuids, or more new entries than the tail: a snapshot instead.
  const unknown = await firstEvent(`/api/v1/sessions/${id}/events?tail=3&after=${randomUUID()}`, 'snapshot');
  assert.equal((unknown.data.entries as unknown[]).length, 3);
  const tooMany = await firstEvent(`/api/v1/sessions/${id}/events?tail=2&after=${uuids[0]}`, 'snapshot');
  assert.equal((tooMany.data.entries as unknown[]).length, 2);

  // Older entries by the uuid of the oldest one the client has.
  const page = await call('GET', `/api/v1/sessions/${id}/entries?beforeUuid=${uuids[3]}&limit=2`);
  assert.deepEqual((page.json.entries as { uuid: string }[]).map((e) => e.uuid), uuids.slice(1, 3));
  assert.equal(page.json.hasMore, true);
  const gone = await call('GET', `/api/v1/sessions/${id}/entries?beforeUuid=${randomUUID()}`);
  assert.deepEqual(gone.json.entries, []);
});

test('files a conversation points at, relative to the session folder', async () => {
  const created = await call('POST', '/api/v1/sessions', { cwd: h.cwd, title: 'files' });
  const id = created.json.id as string;
  mkdirSync(join(h.cwd, 'out'), { recursive: true });
  writeFileSync(join(h.cwd, 'out', 'page.html'), '<h1>hi</h1>');
  const get = (p: string) => fetch(`${base}/api/v1/sessions/${id}/file?path=${encodeURIComponent(p)}`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  const page = await get('out/page.html');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type') ?? '', /^text\/html/);
  assert.equal(await page.text(), '<h1>hi</h1>');
  assert.equal((await get(join(h.cwd, 'out', 'page.html'))).status, 200);
  assert.equal((await get('out')).status, 404);
  assert.equal((await get('missing.png')).status, 404);
});

test('seen: marked from any client, only moves forward, kept across restarts', async () => {
  const created = await call('POST', '/api/v1/sessions', { cwd: h.cwd, title: 'seen' });
  const id = created.json.id as string;
  // Tracking started before this session: it is new, so unseen.
  assert.ok((created.json.seenAt as string) < (created.json.updatedAt as string));

  const marked = await call('POST', `/api/v1/sessions/${id}/seen`);
  assert.equal(marked.status, 200);
  assert.equal(marked.json.seenAt, marked.json.updatedAt);
  assert.equal((await call('POST', '/api/v1/sessions/nope/seen')).status, 404);

  const store = h.manager.store;
  const later = new Date(Date.now() + 60_000).toISOString();
  assert.equal(store.markSeen(id, later), true);
  assert.equal(store.markSeen(id, '2000-01-01T00:00:00.000Z'), false);
  assert.equal(store.seenAt(id), later);
  assert.equal((await call('GET', `/api/v1/sessions/${id}`)).json.seenAt, later);
  store.flush();
  assert.equal(new Store(join(h.root, 'home')).seenAt(id), later);

  store.pruneSeen((x) => x !== id);
  assert.notEqual(store.seenAt(id), later);
});

test('push registration requires authentication and an enabled provider', async () => {
  for (const method of ['PUT', 'DELETE']) {
    assert.equal((await call(method, '/api/v1/push', {}, null)).status, 401);
    assert.equal((await call(method, '/api/v1/push', {})).status, 404);
  }
  assert.equal((await call('GET', '/api/v1/info')).json.pushTopic, undefined);
});

test('notification inbox: offline replay stays silent, explicit reads sync and do not eat newer alerts', async () => {
  const m = h.manager;
  const { id } = await m.create({ cwd: h.cwd });
  m.notifyUser(id, { title: 'One', message: 'Review' });
  const [first] = m.store.unread();
  m.store.flush();
  assert.deepEqual(new Store(join(h.root, 'home')).unread(), [first]);
  const inboxes: string[][] = [];
  const alerts: string[] = [];
  const sub = m.subscribeGlobal((type, data) => {
    if (type === 'notificationInbox') inboxes.push(JSON.parse(data).unread.map((n: { id: string }) => n.id));
    if (type === 'agentNotification') alerts.push(JSON.parse(data).id);
    return true;
  });
  try {
    assert.deepEqual(inboxes, [[first.id]]);
    assert.deepEqual(alerts, []);
    const second = { ...first, id: randomUUID(), title: 'Two', at: first.at + 1 };
    m.emitNotice(second);
    assert.deepEqual(inboxes.at(-1), [second.id, first.id]);
    assert.equal((await call('POST', '/api/v1/notifications/read', { ids: 'all' })).status, 400);
    for (let i = 0; i < 2; i++) assert.equal((await call('POST', '/api/v1/notifications/read', { ids: [first.id] })).status, 200);
    m.emitNotice(first);
    assert.deepEqual(inboxes.at(-1), [second.id]);
    assert.deepEqual(alerts, [second.id]);
    m.markSeen(id);
    assert.equal(m.store.unread().length, 1);
    await call('POST', '/api/v1/notifications/read', { ids: [second.id] });
    m.store.flush();
    assert.deepEqual(new Store(join(h.root, 'home')).unread(), []);
    assert.deepEqual(inboxes.at(-1), []);
  } finally { sub.close(); }
});
