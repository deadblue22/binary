import assert from 'node:assert/strict';
import { test } from 'node:test';
import { copyNotice, performCopy } from '../src/renderer/ui/clipboard.ts';

test('repeated copy extends feedback and a menu action clears the previous checkmark', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let checked = false;
  const check = (value: boolean) => { checked = value; };
  const write = async () => {};
  await performCopy(write, check);
  t.mock.timers.tick(800);
  await performCopy(write, check);
  t.mock.timers.tick(800);
  assert.equal(checked, true);
  assert.equal(copyNotice.value, null);
  await performCopy(write);
  assert.equal(checked, false);
  assert.equal(copyNotice.value, 'copied');
  t.mock.timers.tick(1200);
  assert.equal(copyNotice.value, null);
});

test('failed writes never show success, even when an older asynchronous copy finishes later', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const checks: boolean[] = [];
  const slow = performCopy(() => pending, value => checks.push(value));
  await performCopy(async () => { throw new Error('private'); }, value => checks.push(value));
  finish();
  await slow;
  assert.deepEqual(checks, []);
  assert.equal(copyNotice.value, 'failed');
  t.mock.timers.tick(2400);
  assert.equal(copyNotice.value, null);
});
