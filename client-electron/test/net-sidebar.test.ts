import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { NetCore } from '../src/net/core.ts';
import type { NetToRenderer } from '../src/shared/protocol.ts';

test('NetCore: the sidebar\'s calls (layout, search, subagents)', async () => {
  const seen: { method: string; url: string; body: string }[] = [];
  const srv = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ method: req.method!, url: req.url!, body });
      const u = new URL(req.url!, 'http://x');
      const json = (v: unknown, status = 200) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(v));
      };
      if (u.pathname === '/api/v1/info') return json({ name: 'srv', models: [] });
      if (u.pathname === '/api/v1/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ type: 'sessions', sessions: [{ id: 's1', title: 'One' }] })}\n\n`);
        return;
      }
      if (u.pathname === '/api/v1/sessions/s1' && req.method === 'PATCH') return json({ session: { id: 's1', title: 'One', ...JSON.parse(body) }, warnings: [] });
      if (u.pathname === '/api/v1/sessions/s1/takeover') return json({ session: { id: 's1', title: 'One', state: 'idle' } });
      if (u.pathname === '/api/v1/layout') return json({ layout: { ...JSON.parse(body), projects: [] } });
      if (u.pathname === '/api/v1/sessions/s1/subagents') return json({ subagents: [{ id: 'a1', title: 'Explore', entries: 2 }] });
      if (u.pathname === '/api/v1/search') return json({ error: 'not found' }, 404);
      json({ error: 'not found' }, 404);
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  const core = new NetCore();
  const msgs: NetToRenderer[] = [];
  core.configure([{ id: 'S', name: 'srv', url, token: 't', local: false }]);
  const send = core.attach({ post: (m) => msgs.push(m) });
  const reply = async (id: number) => {
    for (let i = 0; i < 200; i++) {
      const r = msgs.find((m) => m.t === 'reply' && m.id === id);
      if (r && r.t === 'reply') return r;
      await new Promise((res) => setTimeout(res, 10));
    }
    throw new Error('no reply ' + id);
  };
  send({ t: 'call', id: 2, method: 'putLayout', args: ['S', { pinned: ['s1'], at: { pinned: 5 } }] });
  const r2 = await reply(2);
  assert.ok(r2.ok && (r2.value as { pinned: string[] }).pinned[0] === 's1');
  assert.equal(seen.find((x) => x.method === 'PUT')?.url, '/api/v1/layout');
  // An older server without search: no hits, no error.
  send({ t: 'call', id: 3, method: 'search', args: ['S', 'needle', 200] });
  const r3 = await reply(3);
  assert.ok(r3.ok && Array.isArray(r3.value) && !(r3.value as unknown[]).length);
  assert.equal(seen.find((x) => x.url.startsWith('/api/v1/search'))?.url, '/api/v1/search?limit=200&q=needle');
  send({ t: 'call', id: 4, method: 'subagents', args: ['S', 's1'] });
  const r4 = await reply(4);
  assert.ok(r4.ok && (r4.value as { id: string }[])[0].id === 'a1');
  send({ t: 'call', id: 5, method: 'subagents', args: ['S', 'zz'] });
  const r5 = await reply(5);
  assert.ok(!r5.ok && r5.status === 404);
  core.shutdown();
  srv.closeAllConnections();
  await new Promise<void>((r) => srv.close(() => r()));
});
