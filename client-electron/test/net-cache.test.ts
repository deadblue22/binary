// The network process against a fake binaryd: saved copies (memory and
// disk), offline open, catching up with a delta, resume, 404, the session
// list cache, images, mark seen, the folder probe, language and headers.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { NetCore } from '../src/net/core.ts';
import { LIMITS } from '../src/net/cache.ts';
import type { NetToRenderer, StreamEvent } from '../src/shared/protocol.ts';
import type { Entry } from '../src/shared/wire.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(f: () => T, ms = 6000): Promise<NonNullable<T>> {
  const t0 = Date.now();
  for (;;) {
    const v = f();
    if (v) return v as NonNullable<T>;
    if (Date.now() - t0 > ms) throw new Error('timeout');
    await sleep(15);
  }
}

const e = (seq: number): Entry => ({ seq, uuid: `u${seq}`, kind: seq % 2 ? 'user' : 'assistant', blocks: [{ type: 'text', text: `m${seq}` }] });
const sse = (res: ServerResponse, ev: object) => res.write(`event: x\ndata: ${JSON.stringify(ev)}\n\n`);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

interface Seen { method: string; url: URL; headers: IncomingMessage['headers']; body: string }

async function fakeServer() {
  const seen: Seen[] = [];
  const state = { down: false, streams: new Set<ServerResponse>(), imageHits: 0 };
  let onSessionEvents: (u: URL, res: ServerResponse) => void = () => {};
  const srv = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const url = new URL(req.url!, 'http://x');
      seen.push({ method: req.method!, url, headers: req.headers, body });
      if (state.down) return void req.socket.destroy();
      const p = url.pathname;
      const json = (status: number, v: unknown) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(v));
      };
      if (p === '/api/v1/info') return json(200, { name: 'srv', models: [] });
      if (p === '/api/v1/usage') return json(200, { usage: { available: true, windows: [] }, agentUsage: { codex: { available: false } } });
      if (p === '/api/v1/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        sse(res, { type: 'sessions', sessions: [{ id: 's1', title: 'One', updatedAt: '2026-01-02T00:00:00.000Z', seenAt: '2026-01-01T00:00:00.000Z' }] });
        state.streams.add(res);
        return;
      }
      if (p === '/api/v1/sessions/gone/events') return json(404, { error: 'Not found' });
      if (p === '/api/v1/sessions/s1/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        state.streams.add(res);
        return onSessionEvents(url, res);
      }
      if (p === '/api/v1/sessions/s1/seen') return json(200, { id: 's1', title: 'stale', seenAt: '2026-01-03T00:00:00.000Z' });
      if (p === '/api/v1/sessions/s1/messages') return json(202, { ok: true });
      if (p === '/api/v1/fs/dirs') {
        const path = url.searchParams.get('path');
        if (path === '/gone') return json(400, { error: "ENOENT: no such file or directory, scandir '/gone'" });
        if (path === '/other') return json(404, { error: 'Not found' });
        return json(200, { path, entries: [] });
      }
      if (p === '/api/v1/sessions/s1/images/k1') {
        state.imageHits++;
        res.writeHead(200, { 'Content-Type': 'image/png' });
        return void res.end(PNG);
      }
      if (p === '/api/v1/sessions/s1/images/k404') {
        state.imageHits++;
        return json(404, { error: 'Image not found or no longer cached' });
      }
      json(404, { error: 'Not found' });
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`,
    seen,
    state,
    sessionEvents(f: (u: URL, res: ServerResponse) => void) {
      onSessionEvents = f;
    },
    dropStreams() {
      for (const r of state.streams) r.destroy();
      state.streams.clear();
    },
    close: () => new Promise<void>((r) => { srv.closeAllConnections(); srv.close(() => r()); }),
  };
}

function client(core: NetCore) {
  const msgs: NetToRenderer[] = [];
  const send = core.attach({ post: (m) => msgs.push(m) });
  let id = 100;
  const call = (method: string, ...args: unknown[]) => {
    const n = id++;
    send({ t: 'call', id: n, method: method as never, args });
    return n;
  };
  const reply = (n: number) => until(() => msgs.find((m): m is Extract<NetToRenderer, { t: 'reply' }> => m.t === 'reply' && m.id === n));
  const value = async <T>(n: number) => {
    const r = await reply(n);
    if (!r.ok) throw new Error(r.error);
    return r.value as T;
  };
  const stream = (sub: number) => msgs.flatMap((m) => (m.t === 'stream' && m.sub === sub ? [m.ev] : []));
  return { msgs, call, reply, value, stream };
}

test('saved copies: memory before the reply, disk when offline, a delta catches up, resume by gen and since', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'be-netcache-'));
  const saved = { ...LIMITS };
  LIMITS.sessionsDelay = 40;
  LIMITS.transcriptDelay = 40;
  const s = await fakeServer();
  try {
    // 1. First open: a tail snapshot, then a live entry.
    s.sessionEvents((u, res) => {
      assert.equal(u.searchParams.get('tail'), '60');
      assert.equal(u.searchParams.get('compress'), 'gzip');
      sse(res, { type: 'snapshot', gen: 'g1', hasMore: false, entries: [e(1), e(2), e(3)], session: { id: 's1', title: 'live' }, partial: null, permissions: [] });
      sse(res, { type: 'entries', gen: 'g1', entries: [e(4)] });
    });
    const core1 = new NetCore(undefined, { cacheDir: dir });
    core1.configure([{ id: 'S', name: 'srv', url: s.url, token: 't', local: false }]);
    const c1 = client(core1);
    await until(() => c1.msgs.some((m) => m.t === 'global' && m.ev.type === 'sessions'));
    const sub1 = await c1.value<number>(c1.call('openSession', 'S', 's1', 60));
    await until(() => c1.stream(sub1).some((ev) => ev.type === 'entries'));
    assert.deepEqual(c1.stream(sub1).map((ev) => ev.type), ['link', 'snapshot', 'entries']);
    // The session list is saved (debounced), with the stream's summary folded in.
    await until(() => existsSync(join(dir, 'S', 'sessions.json')));
    await until(() => JSON.parse(readFileSync(join(dir, 'S', 'sessions.json'), 'utf8'))[0].title === 'live');

    // 2. Closing writes the transcript now.
    await c1.value(c1.call('closeSession', sub1));
    const file = join(dir, 'S', 'transcripts', 's1.json');
    await until(() => existsSync(file));
    const disk = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(disk.gen, 'g1');
    assert.equal(disk.lastSeq, 4);
    assert.equal(disk.entries.length, 4);

    // 3. Reopening: the memory copy is posted before the call's reply.
    s.sessionEvents(() => {});
    const n = c1.call('openSession', 'S', 's1', 60);
    const sub2 = (await c1.value<number>(n));
    const iCached = c1.msgs.findIndex((m) => m.t === 'stream' && m.sub === sub2 && m.ev.type === 'cached');
    const iReply = c1.msgs.findIndex((m) => m.t === 'reply' && m.id === n);
    assert.ok(iCached >= 0 && iCached < iReply, 'cached copy first');
    const cached = c1.stream(sub2)[0] as Extract<StreamEvent, { type: 'cached' }>;
    assert.equal(cached.count, 4);
    await until(() => s.seen.some((x) => x.url.pathname === '/api/v1/sessions/s1/events' && x.url.searchParams.get('after')));
    const q = s.seen.filter((x) => x.url.pathname === '/api/v1/sessions/s1/events').pop()!.url;
    assert.equal(q.searchParams.get('after'), 'u4,u3,u2,u1', 'a saved copy is resumed by its anchors');
    assert.equal(q.search.indexOf('after') < q.search.indexOf('compress') && q.search.indexOf('compress') < q.search.indexOf('tail'), true, 'query keys sorted');
    core1.shutdown();
    s.dropStreams();

    // 4. A new process while the server is down: the saved list and the disk copy show.
    s.state.down = true;
    const core2 = new NetCore(undefined, { cacheDir: dir });
    core2.configure([{ id: 'S', name: 'srv', url: s.url, token: 't', local: false }]);
    const c2 = client(core2);
    const list = await until(() => c2.msgs.find((m) => m.t === 'global' && m.ev.type === 'sessions'));
    assert.ok(list.t === 'global' && list.ev.type === 'sessions' && list.ev.sessions[0].title === 'live', 'saved list while connecting');
    await until(() => c2.msgs.some((m) => m.t === 'status' && m.status.kind === 'offline'));
    s.sessionEvents((u, res) => {
      if (u.searchParams.get('after')) {
        assert.equal(u.searchParams.get('after'), 'u4,u3,u2,u1');
        sse(res, { type: 'delta', gen: 'g1', anchor: 'u4', anchorSeq: 4, entries: [e(5)], session: { id: 's1', title: 'live' }, partial: null, permissions: [] });
        setTimeout(() => res.destroy(), 30);
      } else {
        assert.equal(u.searchParams.get('gen'), 'g1');
        assert.equal(u.searchParams.get('since'), '5');
        sse(res, { type: 'session', session: { id: 's1', title: 'resumed' } });
        sse(res, { type: 'entries', gen: 'g1', entries: [e(5), e(6)] });
      }
    });
    const sub3 = await c2.value<number>(c2.call('openSession', 'S', 's1', 60));
    const fromDisk = await until(() => c2.stream(sub3).find((ev) => ev.type === 'cached'));
    assert.ok(fromDisk.type === 'cached' && fromDisk.count === 4 && JSON.parse(fromDisk.entriesJson)[3].uuid === 'u4');
    const drop = await until(() => c2.stream(sub3).find((ev) => ev.type === 'link'));
    assert.ok(drop.type === 'link' && !drop.connected && !drop.apiError, 'a failed link, not a server error');
    // An older page while offline fails (the copy's oldest entry is paged by uuid).
    const pr = await c2.reply(c2.call('olderPage', sub3, 300));
    assert.equal(pr.ok, true, 'nothing older in this copy: hasMore is false');

    // 5. The server is back: a delta appends what followed, then a drop and a resume by gen/since.
    s.state.down = false;
    const d = await until(() => c2.stream(sub3).find((ev) => ev.type === 'delta'), 8000);
    assert.ok(d.type === 'delta' && d.mode === 'append' && d.count === 1 && JSON.parse(d.entriesJson)[0].seq === 5);
    const fresh = await until(() => c2.stream(sub3).find((ev) => ev.type === 'entries'), 8000);
    assert.ok(fresh.type === 'entries' && fresh.count === 1 && JSON.parse(fresh.entriesJson)[0].seq === 6, 'only seq > lastSeq');
    const links = c2.stream(sub3).filter((ev) => ev.type === 'link').map((ev) => ev.type === 'link' && ev.connected);
    assert.deepEqual(links.slice(-3), [true, false, true]);
    core2.shutdown();
  } finally {
    Object.assign(LIMITS, saved);
    await s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('404 ends a session stream; a server error is an apiError', async () => {
  const s = await fakeServer();
  const core = new NetCore();
  core.configure([{ id: 'S', name: 'srv', url: s.url, token: 't', local: false }]);
  const c = client(core);
  const sub = await c.value<number>(c.call('openSession', 'S', 'gone', 60));
  const ev = await until(() => c.stream(sub).find((x) => x.type === 'link'));
  assert.ok(ev.type === 'link' && ev.notFound && ev.apiError && ev.error === 'HTTP 404');
  await sleep(1300);
  assert.equal(s.seen.filter((x) => x.url.pathname.endsWith('/gone/events')).length, 1, 'no retry');
  core.shutdown();
  await s.close();
});

test('calls: mark seen, folder probe, images through the cache with a 404 remembered, send body, language', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'be-netcache-'));
  const s = await fakeServer();
  const core = new NetCore(undefined, { cacheDir: dir });
  core.configure([{ id: 'S', name: 'srv', url: s.url, token: 't', local: false }]);
  const c = client(core);
  await until(() => c.msgs.some((m) => m.t === 'global' && m.ev.type === 'sessions'));
  // The usage poll runs once /info answers.
  await until(() => c.msgs.some((m) => m.t === 'global' && m.ev.type === 'agentUsage' && m.ev.agent === 'codex'));
  assert.ok(c.msgs.some((m) => m.t === 'global' && m.ev.type === 'usage'));

  const seen = await c.value<{ seenAt: string }>(c.call('markSeen', 'S', 's1'));
  assert.equal(seen.seenAt, '2026-01-03T00:00:00.000Z');
  const post = s.seen.find((x) => x.url.pathname.endsWith('/seen'))!;
  assert.equal(post.body, '{}');
  assert.equal(post.headers['content-type'], 'application/json');

  assert.equal(await c.value(c.call('checkFolder', 'S', '/gone')), 'missing');
  assert.equal(await c.value(c.call('checkFolder', 'S', '/other')), 'unknown', 'a 404 without the words is the endpoint, not the folder');
  assert.equal(await c.value(c.call('checkFolder', 'S', '/here')), 'exists');

  const img = await core.image('S', 's1', 'k1');
  assert.ok(img.ok && img.type === 'image/png' && img.data.length === PNG.length);
  await core.image('S', 's1', 'k1');
  assert.equal(s.state.imageHits, 1, 'second time from the cache');
  await until(() => existsSync(join(dir, 'S', 'images', 's1-k1')));
  const miss = await core.image('S', 's1', 'k404');
  assert.ok(!miss.ok && miss.status === 404);
  await core.image('S', 's1', 'k404');
  assert.equal(s.state.imageHits, 2, 'a 404 is remembered');

  await c.value(c.call('send', 'S', 's1', 'hi'));
  assert.equal(s.seen.find((x) => x.url.pathname.endsWith('/messages'))!.body, '{"text":"hi","steer":false}');
  await c.value(c.call('send', 'S', 's1', 'more', { steer: true, images: [{ mediaType: 'image/png', data: 'AAAA' }] }));
  assert.equal(s.seen.filter((x) => x.url.pathname.endsWith('/messages'))[1].body, '{"text":"more","steer":true,"images":[{"mediaType":"image/png","data":"AAAA"}]}');
  assert.equal(s.seen[0].headers['accept-language'], 'en');
  assert.equal(s.seen[0].headers['x-binary-agents'], '1');

  // A language switch reconnects with the new Accept-Language, session streams included.
  s.sessionEvents((_u, res) => sse(res, { type: 'snapshot', gen: 'g', hasMore: false, entries: [], session: { id: 's1' }, partial: null, permissions: [] }));
  const sub = await c.value<number>(c.call('openSession', 'S', 's1', 60));
  await until(() => c.stream(sub).some((x) => x.type === 'snapshot'));
  const before = s.seen.length;
  await c.value(c.call('setLanguage', 'zh'));
  await until(() => s.seen.slice(before).some((x) => x.url.pathname === '/api/v1/info'));
  await until(() => s.seen.slice(before).some((x) => x.url.pathname === '/api/v1/sessions/s1/events'));
  for (const x of s.seen.slice(before)) assert.equal(x.headers['accept-language'], 'zh-CN,zh;q=0.9,en;q=0.5');
  assert.ok(c.msgs.some((m) => m.t === 'status' && m.status.kind === 'connecting'));

  assert.ok((await c.value<number>(c.call('cacheSize'))) > 0);
  await c.value(c.call('clearCache'));
  assert.equal(existsSync(dir), false);
  core.shutdown();
  await s.close();
  rmSync(dir, { recursive: true, force: true });
});

test('active sessions keep one stream through switches and replay the latest tail, partial and approvals', async t => {
  const s = await fakeServer();
  const core = new NetCore();
  t.after(async () => { core.shutdown(); await s.close(); });
  const session = { id: 's1', title: 'running', state: 'running', live: true, updatedAt: '2026-12-23T00:00:00Z' };
  let source: ServerResponse | undefined;
  s.sessionEvents((_, res) => {
    source = res;
    sse(res, { type: 'snapshot', gen: 'A', session, partial: null, permissions: [], entries: [e(1), e(2)], hasMore: false });
  });
  core.configure([{ id: 'S', name: 'srv', url: s.url, token: 't', local: false }]);
  const c = client(core);
  await until(() => c.msgs.some(m => m.t === 'global' && m.ev.type === 'sessions'));
  const global = [...s.state.streams][0];
  sse(global, { type: 'session', session });
  const stream = await until(() => source);
  const first = await c.value<number>(c.call('openSession', 'S', 's1', 2));
  await until(() => c.stream(first).find(m => m.type === 'snapshot'));
  await c.value(c.call('closeSession', first));
  const count = c.stream(first).length;
  sse(stream, { type: 'entries', gen: 'A', entries: [e(3), e(4)] });
  sse(stream, { type: 'partial', partial: { type: 'text', text: 'still streaming' } });
  sse(stream, { type: 'permission', permission: { id: 'gone' } });
  sse(stream, { type: 'permission', permission: { id: 'new' } });
  sse(stream, { type: 'permission_resolved', id: 'gone' });
  await sleep(100);
  assert.equal(c.stream(first).length, count, 'no events to the old view');
  const second = await c.value<number>(c.call('openSession', 'S', 's1', 2));
  const replay = c.stream(second).find(ev => ev.type === 'snapshot');
  assert.ok(replay && replay.type === 'snapshot');
  assert.deepEqual(JSON.parse(replay.entriesJson), [e(3), e(4)]);
  assert.equal(replay.hasMore, true);
  assert.equal(replay.partial?.text, 'still streaming');
  assert.deepEqual(replay.permissions.map(p => p.id), ['new']);
  sse(stream, { type: 'entries', gen: 'A', entries: [e(5)] });
  await until(() => c.stream(second).some(ev => ev.type === 'entries'));
  assert.equal(s.seen.filter(x => x.url.pathname.endsWith('s1/events')).length, 1);
  assert.equal(s.seen.filter(x => x.url.pathname.endsWith('/seen')).length, 0);
  await c.value(c.call('closeSession', second));
  sse(global, { type: 'removed', id: 's1' });
  await until(() => stream.destroyed);
});
