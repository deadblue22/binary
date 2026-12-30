// The renderer's SessionController against stubs: the transcript worker, the
// Transcript view and the network process's port. Checks how each stream
// event changes what the view shows, and the outgoing-message lifecycle.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { NetToRenderer, RendererToNet, StreamEvent } from '../src/shared/protocol.ts';
import type { Summary } from '../src/shared/wire.ts';
import type { ToWorker } from '../src/renderer/transcript/worker-protocol.ts';

const posted: ToWorker[] = [];
class FakeWorker {
  onmessage: ((e: { data: unknown }) => void) | null = null;
  postMessage(m: ToWorker) {
    posted.push(m);
  }
}
Object.assign(globalThis, { Worker: FakeWorker, requestAnimationFrame: (f: () => void) => setTimeout(f, 0) });

const { SessionController } = await import('../src/renderer/state/session.ts');
const servers = await import('../src/renderer/state/servers.ts');
const { net, isViewOnly, list } = servers;

/** The network process: answers calls with `answer(method, args)`. */
let answer: (method: string, args: unknown[]) => { ok: true; value: unknown } | { ok: false; error: string; status?: number } = () => ({ ok: true, value: null });
const calls: { method: string; args: unknown[] }[] = [];
const port = {
  onmessage: null as ((e: { data: NetToRenderer }) => void) | null,
  start() {},
  close() {},
  postMessage(m: RendererToNet) {
    if (m.t !== 'call') return;
    calls.push({ method: m.method, args: m.args });
    const r = answer(m.method, m.args);
    setTimeout(() => port.onmessage?.({ data: r.ok ? { t: 'reply', id: m.id, ok: true, value: r.value } : { t: 'reply', id: m.id, ok: false, error: r.error, status: r.status } }), 0);
  },
};
net.attach(port as unknown as MessagePort);

function fakeTranscript() {
  return {
    colWidth: 600,
    onNearTop: null as null | (() => void),
    imageUrl: null as null | ((k: string) => string),
    outgoing: [] as { id: string; text: string; sent: boolean }[],
    streamed: [] as string[],
    ended: 0,
    clear() {},
    apply() {},
    setLoaded() {},
    async settled() {},
    setBusy() {},
    stream(_k: string, text: string) {
      this.streamed.push(text);
    },
    endStream() {
      this.ended++;
    },
    setOutgoing(l: { id: string; text: string; sent: boolean }[]) {
      this.outgoing = l;
    },
  };
}

const summary = (extra: Partial<Summary> = {}): Summary => ({
  id: 's1', title: 'T', cwd: '/w', project: 'w', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', state: 'idle', live: false,
  permissionMode: 'default', pending: 0, messages: 0, managed: true, ...extra,
});
const perm = (id: string) => ({ id, toolName: 'Write', input: {}, createdAt: '2026-01-01T00:00:00Z' });
const tick = () => new Promise((r) => setTimeout(r, 5));

list.setServers([{ id: 'S', name: 'srv' }]);

async function open(extra: Partial<Summary> = {}) {
  list.setSessions('S', [summary(extra)]);
  answer = (m) => (m === 'openSession' ? { ok: true, value: 7 } : m === 'checkFolder' ? { ok: true, value: 'exists' } : { ok: true, value: null });
  const t = fakeTranscript();
  const c = new SessionController('S', 's1', t as never);
  await c.open();
  posted.length = 0;
  return { c, t, ev: (e: StreamEvent) => c.handle(e) };
}

test('saved copy, then the server: refreshing until a snapshot or delta; rows go to the worker as text', async () => {
  const { c, t, ev } = await open();
  assert.equal(t.imageUrl!('k/1'), 'app://app/image/S/s1/k%2F1');
  assert.equal(c.loaded.value, false);
  ev({ type: 'cached', hasMore: true, entriesJson: '[1]', count: 1 });
  assert.equal(c.loaded.value, false, 'receiving cached JSON does not hide the loading hint');
  const draw = async () => {
    c.fromWorker({ type: 'ops', view: (posted[0] as { view: number }).view, ops: [], buf: new ArrayBuffer(0), firstSeq: 1 });
    await tick();
  };
  await draw();
  assert.equal(c.loaded.value, true);
  assert.equal(c.refreshing.value, true);
  assert.equal(c.hasMore.value, true);
  assert.deepEqual(posted.map((m) => m.type), ['snapshot']);
  ev({ type: 'link', connected: false, error: 'Connection refused' });
  assert.equal(c.connected.value, false);
  assert.equal(c.notice.value, null, 'a dropped link is not a notice');
  ev({ type: 'link', connected: true });
  ev({ type: 'delta', gen: 'g', anchor: 'u1', mode: 'append', hasMore: true, session: summary({ title: 'New' }), partial: null, permissions: [perm('p1')], entriesJson: '[2]', count: 1 });
  assert.equal(c.refreshing.value, true, 'keep Updating until the delta has been drawn');
  await draw();
  assert.equal(c.refreshing.value, false);
  assert.equal(c.connected.value, true);
  assert.equal(c.summary.value!.title, 'New');
  assert.equal(list.server('S')!.nodes.get('s1')!.s.title, 'New', 'the sidebar gets it');
  assert.deepEqual(c.permissions.value.map((p) => p.id), ['p1']);
  assert.deepEqual(posted.map((m) => m.type), ['snapshot', 'entries']);
  // A delta that changed the rows replaces them; an empty append posts nothing.
  ev({ type: 'delta', gen: 'g', anchor: 'u1', mode: 'replace', hasMore: false, session: summary(), partial: null, permissions: [], entriesJson: '[]', count: 0 });
  ev({ type: 'delta', gen: 'g', anchor: 'u1', mode: 'append', hasMore: false, session: summary(), partial: null, permissions: [], entriesJson: '[]', count: 0 });
  assert.deepEqual(posted.map((m) => m.type), ['snapshot', 'entries', 'snapshot']);
  // Entries of another generation are not this view's.
  ev({ type: 'entries', gen: 'other', entriesJson: '[]', count: 1 });
  ev({ type: 'entries', gen: 'g', entriesJson: '[3]', count: 1 });
  assert.deepEqual(posted.map((m) => m.type), ['snapshot', 'entries', 'snapshot', 'entries']);
  c.close();
});

test('permissions, partial, notice, session', async () => {
  const { c, t, ev } = await open();
  ev({ type: 'snapshot', gen: 'g', hasMore: false, session: summary(), partial: { messageId: 'm', index: 0, type: 'text', text: 'hel', size: 3 }, permissions: [], entriesJson: '[]', count: 0 });
  assert.deepEqual(t.streamed, ['hel']);
  ev({ type: 'permission', permission: perm('a') });
  ev({ type: 'permission', permission: perm('a') });
  ev({ type: 'permission', permission: perm('b') });
  assert.deepEqual(c.permissions.value.map((p) => p.id), ['a', 'b'], 'deduplicated by id');
  ev({ type: 'permission_resolved', id: 'a' });
  assert.deepEqual(c.permissions.value.map((p) => p.id), ['b']);
  ev({ type: 'permissions', permissions: [perm('c')] });
  assert.deepEqual(c.permissions.value.map((p) => p.id), ['c']);
  ev({ type: 'partial', partial: null });
  assert.ok(t.ended >= 0);
  ev({ type: 'notice', level: 'warn', text: 'Heads up' });
  assert.equal(c.notice.value, 'Heads up');
  ev({ type: 'session', session: summary({ title: 'Renamed' }) });
  assert.equal(c.summary.value!.title, 'Renamed');
  c.close();
});

test('answering a permission another client already answered (409): the card goes, no notice; other failures keep it and say why', async () => {
  const { c, ev } = await open();
  ev({ type: 'snapshot', gen: 'g', hasMore: false, session: summary(), partial: null, permissions: [perm('a'), perm('b')], entriesJson: '[]', count: 0 });
  answer = (m) => (m === 'respond' ? { ok: false, error: 'The permission request no longer exists', status: 409 } : { ok: true, value: null });
  assert.equal(await c.respond(perm('a'), { behavior: 'allow' }), true);
  assert.deepEqual(c.permissions.value.map((p) => p.id), ['b']);
  assert.equal(c.notice.value, null);
  answer = (m) => (m === 'respond' ? { ok: false, error: 'Connection refused' } : { ok: true, value: null });
  assert.equal(await c.respond(perm('b'), { behavior: 'allow' }), false);
  assert.deepEqual(c.permissions.value.map((p) => p.id), ['b']);
  assert.equal(c.notice.value, 'Connection refused');
  c.close();
});

test("a server error before the first load of another agent's session; 404", async () => {
  const { c, ev } = await open({ agent: 'codex' });
  ev({ type: 'link', connected: false, error: 'HTTP 502', apiError: true });
  assert.equal(c.notice.value, 'Could not load history. Check the agent on this server.');
  assert.equal(c.loaded.value, true);
  ev({ type: 'snapshot', gen: 'g', hasMore: false, session: summary({ agent: 'codex' }), partial: null, permissions: [], entriesJson: '[]', count: 0 });
  assert.equal(c.notice.value, null, 'a snapshot clears it');
  ev({ type: 'link', connected: true });
  ev({ type: 'link', connected: false, error: 'HTTP 404', apiError: true, notFound: true });
  assert.equal(c.notice.value, 'Session not found');
  c.close();
});

test('outgoing: shown at once, marked sent, settled by the worker; queued and failed ones leave', async () => {
  const { c, t } = await open();
  answer = (m) => (m === 'send' ? { ok: true, value: { ok: true } } : { ok: true, value: null });
  const p = c.send('  hello  ', { fileNames: ['a.pdf'] });
  assert.deepEqual(t.outgoing.map((o) => [o.text, o.sent]), [['📎 a.pdf\n\nhello', false]], 'before the server answers');
  assert.deepEqual(await p, { ok: true });
  assert.deepEqual(t.outgoing.map((o) => o.sent), [true]);
  const id = t.outgoing[0].id;
  assert.deepEqual(posted.map((m) => m.type), ['outgoing', 'outgoingSent']);
  assert.deepEqual(calls.at(-1), { method: 'send', args: ['S', 's1', '  hello  ', { images: undefined, steer: undefined }] });
  c.fromWorker({ type: 'settled', view: (posted[0] as { view: number }).view, ids: [id] });
  assert.deepEqual(t.outgoing, []);

  answer = (m) => (m === 'send' ? { ok: true, value: { ok: true, queued: 'q1' } } : { ok: true, value: null });
  assert.deepEqual(await c.send('later'), { ok: true, queued: 'q1' });
  assert.deepEqual(t.outgoing, [], 'queued messages show in the queue instead');

  assert.equal(isViewOnly('S', c.summary.value!), false);
  answer = (m) => (m === 'send' ? { ok: false, error: 'Folder missing', status: 409 } : { ok: true, value: null });
  const r = await c.send('x');
  assert.deepEqual(r, { ok: false, error: 'Folder missing' });
  assert.deepEqual(t.outgoing, []);
  assert.equal(c.notice.value, 'Folder missing');
  assert.equal(isViewOnly('S', c.summary.value!), true, 'a 409 marks the folder missing');
  c.close();
});

test('switching sessions before a send finishes leaves the new transcript alone', async (t0) => {
  for (const result of ['sent', 'queued', 'failed']) {
    await t0.test(result, async () => {
      const { c, t } = await open();
      answer = (method) => {
        if (method !== 'send') return { ok: true, value: null };
        if (result === 'failed') return { ok: false, error: 'offline' };
        return { ok: true, value: result === 'queued' ? { queued: 'q1' } : {} };
      };
      const pending = c.send('message from A');
      c.close();
      const next = new SessionController('S', 's2', t as never);
      next.showOutgoing({ text: 'message from B', sent: false });
      const r = await pending;
      assert.equal(r.ok, result !== 'failed');
      assert.deepEqual(t.outgoing.map(o => o.text), ['message from B']);
      next.close();
    });
  }
});

test('late events from a closed view cannot reach a reopened session with the same id', async () => {
  const { c, t, ev } = await open();
  answer = (method) => ({ ok: true, value: method === 'update' ? { session: summary({ title: 'stale' }) } : null });
  const update = c.update({ title: 'stale' });
  c.close();
  const reopened = new SessionController('S', 's1', t as never);
  posted.length = 0;
  ev({ type: 'partial', partial: { messageId: 'old', index: 0, type: 'text', text: 'late reply', size: 10 } });
  ev({ type: 'cached', hasMore: false, entriesJson: '[]', count: 0 });
  await update;
  assert.equal(reopened.summary.value?.title, 'T');
  assert.deepEqual(t.streamed, []);
  assert.deepEqual(posted, []);
  reopened.close();
});

test('older pages go through the stream; marking seen and the folder probe', async () => {
  servers.missingFolders.value = new Set();
  const { c, ev } = await open({ updatedAt: '2026-01-02T00:00:00Z', seenAt: '2026-01-01T00:00:00Z', cwd: '/gone', id: 's1' });
  assert.ok(calls.some((x) => x.method === 'checkFolder' && x.args[1] === '/gone'));
  ev({ type: 'snapshot', gen: 'g', hasMore: true, session: summary(), partial: null, permissions: [], entriesJson: '[]', count: 0 });
  answer = (m) => (m === 'olderPage' ? { ok: true, value: { hasMore: false, entriesJson: '[0]', count: 1 } } : { ok: true, value: null });
  await c.loadOlder();
  assert.deepEqual(calls.at(-1), { method: 'olderPage', args: [7, 300] });
  assert.equal(c.hasMore.value, false);
  assert.deepEqual(posted.map((m) => m.type), ['snapshot', 'page']);
  await c.loadOlder();
  assert.equal(calls.filter((x) => x.method === 'olderPage').length, 1, 'nothing more to load');
  c.close();

  // markSeen: only for an unseen session; only seenAt is taken from the answer.
  list.setSessions('S', [summary({ updatedAt: '2026-01-02T00:00:00Z', seenAt: '2026-01-01T00:00:00Z' })]);
  answer = (m) => (m === 'markSeen' ? { ok: true, value: summary({ title: 'stale', seenAt: '2026-01-03T00:00:00Z' }) } : { ok: true, value: null });
  await servers.markSeen('S', 's1');
  const s = list.server('S')!.nodes.get('s1')!.s;
  assert.equal(s.seenAt, '2026-01-03T00:00:00Z');
  assert.equal(s.title, 'T');
  const n = calls.length;
  await servers.markSeen('S', 's1');
  assert.equal(calls.length, n, 'seen already: no request');
  await tick();
});

test('a draining server that ignores Fast cannot silently confirm the change', async () => {
  const { c } = await open();
  answer = () => ({ ok: true, value: { session: summary() } });
  await c.update({ fastMode: true });
  assert.match(c.notice.value ?? '', /Fast mode was not applied/);
  c.close();
});

test('restore clears the missing-folder marker and updates the open session', async () => {
  const { c } = await open({ cwdExists: false });
  servers.markFolderMissing('S', 's1');
  answer = m => m === 'restore' ? { ok: true, value: summary({ cwd: '/new', cwdExists: true }) } : { ok: true, value: null };
  await c.restore('directory', '/w', '/new');
  assert.equal(c.summary.value?.cwd, '/new');
  assert.equal(isViewOnly('S', c.summary.value!), false);
  assert.equal(c.restoring.value, false);
  c.close();
});
