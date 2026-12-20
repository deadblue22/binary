import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { gzipSync, createGzip, constants } from 'node:zlib';
import type { AddressInfo } from 'node:net';
import { SseParser } from '../src/net/sse.ts';
import { ApiClient, ApiError } from '../src/net/api.ts';
import { NetCore } from '../src/net/core.ts';
import type { NetToRenderer, StreamEvent } from '../src/shared/protocol.ts';

test('SSE parser: events split across chunks, comments, CRLF', () => {
  const p = new SseParser();
  const got: string[] = [];
  p.push(':' + ' '.repeat(10) + '\n\nevent: session\r\ndata: {"a"', (m) => got.push(m.event + m.data));
  p.push(':1}\n\n: ping\n\ndata: x\ndata: y\n\n', (m) => got.push(m.event + m.data));
  assert.deepEqual(got, ['session{"a":1}', 'messagex\ny']);
});

/** A fake binaryd: routes by path, records requests. */
async function fake(handler: (req: IncomingMessage, res: ServerResponse, body: string) => void) {
  const seen: { method: string; url: string; headers: IncomingMessage['headers']; body: string }[] = [];
  const srv = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ method: req.method!, url: req.url!, headers: req.headers, body });
      handler(req, res, body);
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  return { url, seen, close: () => new Promise<void>((r) => { srv.closeAllConnections(); srv.close(() => r()); }) };
}

test('API client: headers, JSON, errors with the server message, gzip', async () => {
  const s = await fake((req, res) => {
    if (req.url === '/api/v1/info') {
      const body = gzipSync(JSON.stringify({ name: 'x', pad: 'y'.repeat(2000) }));
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' });
      res.end(body);
    } else if (req.url?.startsWith('/api/v1/sessions/a%2Fb/messages')) {
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Folder missing' }));
    } else {
      res.writeHead(401);
      res.end('{"error":"nope"}');
    }
  });
  const api = new ApiClient(s.url + '/', 'tok', { lang: 'en' });
  assert.equal((await api.get<{ name: string }>('/info')).name, 'x');
  const h = s.seen[0].headers;
  assert.equal(h.authorization, 'Bearer tok');
  assert.equal(h['x-binary-agents'], '1');
  assert.equal(h['accept-language'], 'en');
  await assert.rejects(api.post('/sessions/a%2Fb/messages', { text: 'hi' }), (e: ApiError) => e.status === 409 && e.message === 'Folder missing');
  assert.equal(s.seen[1].body, '{"text":"hi"}');
  // REST errors carry the server's message (its own "Invalid token" for a 401), else the status text.
  await assert.rejects(api.get('/other'), (e: ApiError) => e.status === 401 && e.message === 'nope');
  assert.throws(() => new ApiClient('ftp://x', 't'), /Invalid URL/);
  await s.close();
});

test('SSE stream: gzipped events arrive one by one; a silent link times out', async () => {
  const s = await fake((req, res) => {
    if (req.url?.startsWith('/api/v1/quiet')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(':\n\n');
      return; // then nothing
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Content-Encoding': 'gzip' });
    const z = createGzip({ flush: constants.Z_SYNC_FLUSH });
    z.pipe(res);
    z.write('event: a\ndata: {"type":"a"}\n\n');
    setTimeout(() => z.write('event: b\ndata: {"type":"b"}\n\n'), 100);
    setTimeout(() => z.end(), 200);
  });
  const api = new ApiClient(s.url, 't');
  const got: [string, number][] = [];
  const t0 = Date.now();
  await assert.rejects(api.stream('/events', {}, new AbortController().signal, (m) => got.push([m.data, Date.now() - t0])), /Connection closed/);
  assert.deepEqual(got.map((g) => g[0]), ['{"type":"a"}', '{"type":"b"}']);
  assert.ok(got[0][1] < 90, 'first event delivered before the second was written (gzip flushed per event)');
  await assert.rejects(api.stream('/quiet', {}, new AbortController().signal, () => {}, undefined, 300), /timed out/);
  await s.close();
});

test('NetCore: global list, session stream with resume by gen/since, calls', async () => {
  let opens = 0;
  const s = await fake((req, res, body) => {
    const u = new URL(req.url!, 'http://x');
    if (u.pathname === '/api/v1/info') return void res.end(JSON.stringify({ name: 'srv', models: [] }));
    if (u.pathname === '/api/v1/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`event: sessions\ndata: ${JSON.stringify({ type: 'sessions', sessions: [{ id: 's1', title: 'One' }] })}\n\n`);
      res.write(`event: session\ndata: ${JSON.stringify({ type: 'session', session: { id: 's1', title: 'Uno' } })}\n\n`);
      return;
    }
    if (u.pathname === '/api/v1/sessions/s1/events') {
      opens++;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (opens === 1) {
        assert.equal(u.searchParams.get('tail'), '60');
        res.write(`data: ${JSON.stringify({ type: 'snapshot', gen: 'g1', hasMore: true, entries: [{ seq: 5, uuid: 'a', kind: 'user' }], session: { id: 's1' }, partial: null, permissions: [] })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: 'entries', gen: 'g1', entries: [{ seq: 6, uuid: 'b', kind: 'assistant' }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: 'entries', gen: 'old', entries: [{ seq: 7, uuid: 'c', kind: 'assistant' }] })}\n\n`);
        setTimeout(() => res.destroy(), 50); // the link drops
      } else {
        assert.equal(u.searchParams.get('gen'), 'g1');
        assert.equal(u.searchParams.get('since'), '6');
        res.write(`data: ${JSON.stringify({ type: 'partial', partial: { messageId: 'm', index: 0, type: 'text', text: 'hel', size: 3 } })}\n\n`);
      }
      return;
    }
    if (u.pathname === '/api/v1/sessions/s1/permissions/r1') return void res.end(JSON.stringify({ ok: true, echo: body }));
    res.writeHead(404);
    res.end('{"error":"not found"}');
  });
  const core = new NetCore();
  const msgs: NetToRenderer[] = [];
  core.configure([{ id: 'S', name: 'srv', url: s.url, token: 't', local: false }]);
  const send = core.attach({ post: (m) => msgs.push(m) });
  const wait = async (f: () => unknown, ms = 4000) => {
    const t0 = Date.now();
    while (!f()) {
      if (Date.now() - t0 > ms) throw new Error('timeout');
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  await wait(() => msgs.some((m) => m.t === 'global' && m.ev.type === 'session'));
  assert.ok(msgs.some((m) => m.t === 'status' && m.status.kind === 'online'));
  // A renderer that attaches later gets the list with the update folded in.
  const late: NetToRenderer[] = [];
  core.attach({ post: (m) => late.push(m) });
  const list = late.find((m) => m.t === 'global' && m.ev.type === 'sessions');
  assert.ok(list && list.t === 'global' && list.ev.type === 'sessions' && list.ev.sessions[0].title === 'Uno');

  send({ t: 'call', id: 1, method: 'openSession', args: ['S', 's1', 60] });
  const stream = () => msgs.filter((m): m is Extract<NetToRenderer, { t: 'stream' }> => m.t === 'stream').map((m) => m.ev);
  await wait(() => stream().some((e) => e.type === 'partial'), 6000);
  const evs = stream().filter((e) => e.type !== 'link') as StreamEvent[];
  assert.deepEqual(evs.map((e) => e.type), ['snapshot', 'entries', 'partial'], 'entries of another generation are dropped');
  const snap = evs[0];
  assert.ok(snap.type === 'snapshot' && JSON.parse(snap.entriesJson)[0].uuid === 'a' && snap.count === 1);
  assert.ok(stream().some((e) => e.type === 'link' && !e.connected), 'the drop is reported');

  send({ t: 'call', id: 2, method: 'respond', args: ['S', 's1', 'r1', { behavior: 'allow' }] });
  send({ t: 'call', id: 3, method: 'stop', args: ['S', 'nope'] });
  await wait(() => msgs.filter((m) => m.t === 'reply').length >= 3);
  const r3 = msgs.find((m) => m.t === 'reply' && m.id === 3);
  assert.ok(r3 && r3.t === 'reply' && !r3.ok && r3.status === 404 && r3.error === 'not found');
  assert.equal(s.seen.find((x) => x.url.includes('permissions'))?.body, '{"behavior":"allow"}');
  core.shutdown();
  await s.close();
});

test('NetCore: a new UI language changes Accept-Language and reconnects the global and session streams', async () => {
  const s = await fake((req, res) => {
    const u = new URL(req.url!, 'http://x');
    if (u.pathname === '/api/v1/info') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ name: 'srv' }));
    } else if (u.pathname.endsWith('/events')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (u.pathname === '/api/v1/events') res.write(`data: ${JSON.stringify({ type: 'sessions', sessions: [] })}\n\n`);
      else res.write(`data: ${JSON.stringify({ type: 'snapshot', gen: 'g1', hasMore: false, session: { id: 's1' }, partial: null, permissions: [], entries: [{ seq: 4, uuid: 'u' }] })}\n\n`);
    } else {
      res.writeHead(404);
      res.end('{}');
    }
  });
  const core = new NetCore();
  const cfg = [{ id: 'S', name: 'srv', url: s.url, token: 't', local: false }];
  core.configure(cfg, 'en');
  const send = core.attach({ post: () => {} });
  const wait = async (f: () => boolean) => {
    for (let i = 0; i < 200 && !f(); i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(f());
  };
  await wait(() => s.seen.some((r) => r.url.startsWith('/api/v1/events')));
  send({ t: 'call', id: 1, method: 'openSession', args: ['S', 's1', 60] });
  await wait(() => s.seen.some((r) => r.url.startsWith('/api/v1/sessions/s1/events')));
  const before = s.seen.length;
  core.configure(cfg, 'zh');
  await wait(() => s.seen.slice(before).some((r) => r.url.startsWith('/api/v1/events')) && s.seen.slice(before).some((r) => r.url.startsWith('/api/v1/sessions/s1/events')));
  const after = s.seen.slice(before);
  assert.ok(after.every((r) => r.headers['accept-language'] === 'zh-CN,zh;q=0.9,en;q=0.5'));
  // The session stream resumed where it was.
  assert.match(after.find((r) => r.url.startsWith('/api/v1/sessions/s1/events'))!.url, /gen=g1&since=4/);
  core.shutdown();
  await s.close();
});

test('NetCore: composer and session-control calls (queue, fork, takeover, PATCH, commands, MCP, permission answers)', async () => {
  const s = await fake((req, res, body) => {
    const u = new URL(req.url!, 'http://x');
    const json = (v: unknown, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(v));
    };
    if (u.pathname === '/api/v1/info') return json({ name: 'srv', models: [] });
    if (u.pathname === '/api/v1/events') return void res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (req.method === 'DELETE' && u.pathname === '/api/v1/sessions/s1/queue/q1') return json({ ok: true });
    if (req.method === 'DELETE') return json({ error: 'gone' }, 404);
    if (u.pathname === '/api/v1/sessions/s1/fork') return json({ id: 'f1', title: 'Fork', echo: body }, 201);
    if (u.pathname === '/api/v1/sessions/s1/takeover') return json({ session: { id: 's1', title: 'Mine' }, former: { holder: 'terminal', pid: 9, interrupted: true } });
    if (req.method === 'PATCH' && u.pathname === '/api/v1/sessions/s1') return json({ session: { id: 's1', model: 'opus' }, warnings: ['restart'] });
    if (u.pathname === '/api/v1/commands') return u.searchParams.get('session') === 's1' ? json({ commands: [{ name: 'compact', description: 'c' }] }) : json({ error: 'x' }, 500);
    if (u.pathname === '/api/v1/sessions/s1/mcp') return json({ live: true, servers: [{ name: 'a b', status: 'pending', tools: 0 }] });
    if (u.pathname === '/api/v1/sessions/s1/mcp/a%20b%2Fc/reconnect') return json({ ok: true });
    if (u.pathname === '/api/v1/sessions/s1/permissions/r1') return json({ ok: true });
    json({ error: 'not found' }, 404);
  });
  const core = new NetCore();
  const msgs: NetToRenderer[] = [];
  core.configure([{ id: 'S', name: 'srv', url: s.url, token: 't', local: false }]);
  const send = core.attach({ post: (m) => msgs.push(m) });
  let id = 0;
  const call = async (method: string, ...args: unknown[]) => {
    const n = ++id;
    send({ t: 'call', id: n, method: method as never, args });
    for (let i = 0; i < 200; i++) {
      const r = msgs.find((m) => m.t === 'reply' && m.id === n);
      if (r && r.t === 'reply') return r;
      await new Promise((res) => setTimeout(res, 10));
    }
    throw new Error('no reply to ' + method);
  };
  assert.ok((await call('cancelQueued', 'S', 's1', 'q1')).ok);
  const gone = await call('cancelQueued', 'S', 's1', 'q2');
  assert.ok(!gone.ok && gone.status === 404);
  const fork = await call('fork', 'S', 's1', { text: 'hi', images: [] });
  assert.ok(fork.ok && (fork.value as { id: string }).id === 'f1');
  assert.equal(s.seen.find((x) => x.url.endsWith('/fork'))?.body, '{"text":"hi"}', 'empty fields are left out');
  const empty = await call('fork', 'S', 's1', {});
  assert.ok(empty.ok);
  assert.equal(s.seen.filter((x) => x.url.endsWith('/fork'))[1].body, '{}');
  const take = await call('takeover', 'S', 's1');
  assert.ok(take.ok && (take.value as { former: { holder: string } }).former.holder === 'terminal');
  const up = await call('update', 'S', 's1', { model: 'opus' });
  assert.ok(up.ok && (up.value as { warnings: string[] }).warnings[0] === 'restart');
  const patch = s.seen.find((x) => x.method === 'PATCH')!;
  assert.equal(patch.body, '{"model":"opus"}');
  assert.equal(patch.headers['content-type'], 'application/json');
  const cmds = await call('commands', 'S', { session: 's1' });
  assert.ok(cmds.ok && (cmds.value as { name: string }[])[0].name === 'compact');
  const none = await call('commands', 'S', { cwd: '/w' });
  assert.ok(none.ok && none.value === null, 'a failed list is no list, not an error');
  assert.ok(s.seen.some((x) => x.url === '/api/v1/commands?cwd=%2Fw'));
  const mcp = await call('mcpServers', 'S', 's1');
  assert.ok(mcp.ok && (mcp.value as { live: boolean }).live);
  assert.ok((await call('reconnectMcp', 'S', 's1', 'a b/c')).ok, 'the server name is one path segment');
  const decision = { behavior: 'allow', updatedInput: { questions: [], answers: { Q: 'a, b' } }, remember: true };
  assert.ok((await call('respond', 'S', 's1', 'r1', decision)).ok);
  assert.deepEqual(JSON.parse(s.seen.find((x) => x.url.endsWith('/permissions/r1'))!.body), decision);
  core.shutdown();
  await s.close();
});

test('ServerConnection: retries back off 1, 2, 4, 8, 15 s even when /info answers and /events fails; an event starts the wait over', async () => {
  const { ServerConnection } = await import('../src/net/connection.ts');
  let events = 0;
  const s = await fake((req, res) => {
    if (req.url === '/api/v1/info') return res.writeHead(200, { 'Content-Type': 'application/json' }), res.end('{"name":"x"}');
    if (req.url?.startsWith('/api/v1/usage')) return res.writeHead(404), res.end('{}');
    if (req.url === '/api/v1/events') {
      events++;
      // The 7th attempt brings an event, then the stream ends.
      if (events === 7) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: {"type":"sessions","sessions":[]}\n\n');
        return res.end();
      }
      return res.writeHead(500), res.end('{"error":"broken"}');
    }
    res.writeHead(404), res.end('{}');
  });
  const delays: number[] = [];
  const conn = new ServerConnection({ id: 'S', name: 'x', url: s.url, token: 't', local: false }, { status: () => {}, event: () => {} }, 'en', undefined, async (ms) => {
    delays.push(ms);
    await new Promise((r) => setTimeout(r, 0));
  });
  conn.start();
  for (let i = 0; i < 400 && delays.length < 8; i++) await new Promise((r) => setTimeout(r, 10));
  conn.stop();
  await s.close();
  assert.deepEqual(delays.slice(0, 8), [1000, 2000, 4000, 8000, 15000, 15000, 1000, 2000]);
});
