import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { Push, registration } from '../src/push.js';

test('APNs registrations persist, rotate and expire without disclosing session contents', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'binary-apns-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'devices.json');
  const sent: { token: string; payload: string }[] = [];
  let reason = 'Success';
  const make = () => new Push('dev.binary.test', file, async (token, payload) => {
    sent.push({ token, payload });
    return reason;
  }, () => {});
  const d = { server: randomUUID(), token: 'fc'.repeat(32) };
  assert.ok(registration.safeParse(d).success);
  assert.equal(registration.safeParse({ ...d, token: '../device' }).success, false);
  assert.equal(registration.safeParse({ ...d, server: 'not a uuid' }).success, false);
  make().register({ ...d, token: '00'.repeat(32) }, 'en', false);
  make().register(d, 'zh', false);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const push = make();
  const s = { id: 'codex:123', state: 'idle', pendingCount: 0, live: true, title: 'secret' };
  function observe(state: string, pendingCount = 0) {
    Object.assign(s, { state, pendingCount });
    push.observe(s);
  }
  observe('starting');
  observe('idle');
  observe('running');
  observe('waiting', 1);
  observe('waiting', 1);
  observe('running');
  observe('idle');
  observe('idle');
  observe('running');
  observe('error');
  observe('error');
  assert.deepEqual(sent, ['需要审批', '任务已完成', '任务出错'].map(alert => ({
    token: d.token, payload: JSON.stringify({ aps: { alert, sound: 'default' }, server: d.server, session: s.id }),
  })));
  push.register(d, 'zh', true);
  observe('waiting', 1);
  assert.equal(sent.length, 3);
  push.register(d, 'en', false);
  reason = 'Unregistered';
  observe('error');
  await setImmediate();
  observe('waiting', 1);
  assert.equal(sent.length, 4);
});

test('APNs delivery failures do not affect session updates or log tokens', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'binary-apns-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const logs: string[] = [];
  const push = new Push('dev.binary.test', join(dir, 'devices.json'), async token => {
    throw Error('failed for ' + token);
  }, line => logs.push(line));
  push.register({ server: randomUUID(), token: 'bc'.repeat(32) }, 'en', false);
  const s = { id: '123', live: true, state: 'running', pendingCount: 0 };
  push.observe(s);
  s.live = false;
  s.state = 'idle';
  push.observe(s);
  s.state = 'error';
  push.observe(s);
  await setImmediate();
  assert.deepEqual(logs, ['APNs delivery failed']);
});

test('agent push defaults to a generic label, with previews per registered device', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'binary-apns-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sent: string[] = [];
  const push = new Push('test', join(dir, 'devices.json'), async (_, data) => {
    sent.push(data);
    return 'Success';
  }, () => {});
  const server = randomUUID();
  push.register({ server, token: 'ac'.repeat(32) }, 'en', false);
  push.register({ server: randomUUID(), token: 'de'.repeat(32), agentPreviews: true }, 'zh', false);
  const n = { id: randomUUID(), session: 's', title: 'My project', message: 'Please review', at: Date.now() };
  push.agent(n);
  assert.equal(sent.length, 2);
  assert.deepEqual(JSON.parse(sent[0]), { server, session: 's', agentNotification: n.id, aps: { alert: 'Agent update', sound: 'default' } });
  assert.deepEqual(JSON.parse(sent[1]).aps.alert, { title: 'Agent 发来提醒', subtitle: n.title, body: n.message });
});
