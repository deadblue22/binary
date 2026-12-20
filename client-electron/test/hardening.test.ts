import { test } from 'node:test';
import assert from 'node:assert/strict';
import { refusedSwitch } from '../src/main/hardening.ts';

test('the production bundle refuses remote debugging switches; a test build does not', () => {
  const has = (...on: string[]) => (s: string) => on.includes(s);
  assert.equal(refusedSwitch(false, has('remote-debugging-port')), 'remote-debugging-port');
  assert.equal(refusedSwitch(false, has('remote-debugging-pipe')), 'remote-debugging-pipe');
  assert.equal(refusedSwitch(false, has()), undefined);
  assert.equal(refusedSwitch(true, has('remote-debugging-port')), undefined);
});
