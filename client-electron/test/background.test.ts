import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BackgroundSessions } from '../src/net/background.ts';
import type { SessionStream } from '../src/net/session-stream.ts';
import type { Summary } from '../src/shared/wire.ts';

function session(id: string, state = 'running', extra: Partial<Summary> = {}): Summary {
  return { id, state, live: true, updatedAt: '2026-12-24T00:00:00Z', ...extra } as Summary;
}

function fixture() {
  const started: string[] = [];
  const stopped: string[] = [];
  const create = (session: string) => ({
    session,
    start() { started.push(session); },
    stop() { stopped.push(session); },
    background() {},
  } as unknown as SessionStream);
  const pool = new BackgroundSessions(id => id === 'foreground', create);
  return { pool, create, started, stopped };
}

test('background slots are bounded, skip open views and do not churn when full', t => {
  const { pool, create, started, stopped } = fixture();
  t.after(() => pool.stop());
  const sessions = Array.from({ length: 12 }, (_, i) => session(String(i)));
  pool.update({ type: 'sessions', sessions: [session('foreground'), ...sessions] });
  assert.deepEqual(started, ['0', '1', '2', '3', '4', '5', '6', '7']);
  for (const s of sessions) pool.update({ type: 'session', session: s });
  pool.park(create('idle'));
  assert.deepEqual(stopped, ['idle']);
  pool.update({ type: 'session', session: session('0', 'idle') });
  assert.deepEqual(stopped, ['idle', '0']);
  assert.equal(started[8], '8');
  pool.update({ type: 'removed', id: '1' });
  assert.equal(started[9], '9');
  pool.update({ type: 'sessions', sessions: [] });
  assert.equal(stopped.length, 11);
});

test('background work stays subscribed, idle grace expires and reactivation cancels expiry', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { pool, create, started, stopped } = fixture();
  t.after(() => pool.stop());
  pool.update({ type: 'sessions', sessions: [
    session('elsewhere', 'running', { requiresHandoff: true }),
    session('offline', 'waiting', { live: false }),
    session('ambient', 'idle', { tasks: [{ ambient: true }] as Summary['tasks'] }),
    session('task', 'idle', { tasks: [{ ambient: false }] as Summary['tasks'] }),
    session('approval', 'waiting'),
  ] });
  assert.deepEqual(started, ['task', 'approval']);
  pool.park(create('recent'));
  pool.update({ type: 'session', session: session('task', 'idle') });
  t.mock.timers.tick(29_999);
  assert.deepEqual(stopped, []);
  pool.update({ type: 'session', session: session('task', 'starting') });
  t.mock.timers.tick(1);
  assert.deepEqual(stopped, ['recent']);
  pool.stop();
  t.mock.timers.tick(60_000);
  assert.deepEqual(stopped, ['recent', 'task', 'approval']);
});
