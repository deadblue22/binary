import { test } from 'node:test';
import assert from 'node:assert/strict';
import { refusedSwitch, testHooksAllowed } from '../src/main/hardening.ts';

test('test hooks and devtools: from source always, packaged only with an end-to-end driver or BINARY_ELECTRON_DEBUG=1', () => {
  assert.equal(testHooksAllowed({ packaged: false, env: {} }), true);
  assert.equal(testHooksAllowed({ packaged: true, env: {} }), false);
  assert.equal(testHooksAllowed({ packaged: true, env: { BINARY_ELECTRON_DEBUG: '0' } }), false);
  assert.equal(testHooksAllowed({ packaged: true, env: { BINARY_ELECTRON_DEBUG: '1' } }), true);
  assert.equal(testHooksAllowed({ packaged: true, env: { BINARY_ELECTRON_E2E: '/x/drive.cjs' } }), true);
});

test('the packaged app refuses remote debugging switches unless asked for on purpose', () => {
  const has = (...on: string[]) => (s: string) => on.includes(s);
  assert.equal(refusedSwitch({ packaged: true, env: {}, hasSwitch: has('remote-debugging-port') }), 'remote-debugging-port');
  assert.equal(refusedSwitch({ packaged: true, env: {}, hasSwitch: has('remote-debugging-pipe') }), 'remote-debugging-pipe');
  assert.equal(refusedSwitch({ packaged: true, env: {}, hasSwitch: has() }), undefined);
  assert.equal(refusedSwitch({ packaged: true, env: { BINARY_ELECTRON_DEBUG: '1' }, hasSwitch: has('remote-debugging-port') }), undefined);
  assert.equal(refusedSwitch({ packaged: false, env: {}, hasSwitch: has('remote-debugging-port') }), undefined);
});
