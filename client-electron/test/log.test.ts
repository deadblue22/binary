import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppLog, firstLine, scrub } from '../src/main/log.ts';

test('scrub: saved tokens, Bearer values and bin_ tokens never reach the log', () => {
  const secret = 'my-very-secret-token-value';
  assert.equal(scrub(`failed with ${secret} twice ${secret}`, [secret]), 'failed with [token] twice [token]');
  assert.equal(scrub('Authorization: Bearer abc.def-123'), 'Authorization: Bearer [token]');
  assert.equal(scrub('token bin_AbCdEf0123456789_-xyz in a URL'), 'token [token] in a URL');
  assert.equal(scrub('gh said gho_16C7e42F292c6912E7710c838347Ae178B4a and github_pat_11ABCDEFG0123456789_abcdefghijklmnop'), 'gh said [token] and [token]');
  // Short strings are not treated as secrets (an empty or tiny token would blank the line).
  assert.equal(scrub('a b c', ['', 'b']), 'a b c');
});

test('firstLine: a page error keeps its first line only, cut to 300 characters', () => {
  assert.equal(firstLine('TypeError: x is undefined\n    at secret stack with message text'), 'TypeError: x is undefined');
  const long = firstLine('E'.repeat(1000));
  assert.equal(long.length, 300);
  assert.ok(long.endsWith('…'));
});

test('AppLog: lines with time, source and level; secrets scrubbed; mode 0600; rotation keeps 3 old files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'be-log-'));
  try {
    const log = new AppLog(dir, { maxBytes: 400 });
    log.setSecrets(['super-secret-token-1']);
    log.error('net', 'server "devbox" offline: Invalid token super-secret-token-1');
    const text = readFileSync(log.path, 'utf8');
    assert.match(text, /^\d{4}-\d\d-\d\dT[\d:.]+Z net error server "devbox" offline: Invalid token \[token\]\n$/);
    assert.equal(statSync(log.path).mode & 0o777, 0o600);
    for (let i = 0; i < 40; i++) log.info('main', `line ${i} ${'x'.repeat(40)}`);
    assert.ok(statSync(log.path).size <= 400);
    for (const n of [1, 2, 3]) assert.ok(existsSync(join(dir, `binary-electron.${n}.log`)), `rotated file ${n}`);
    assert.ok(!existsSync(join(dir, 'binary-electron.4.log')));
    assert.match(readFileSync(log.path, 'utf8'), /line 39/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AppLog: over the rate limit lines are counted, and the count is written when the minute turns', () => {
  const dir = mkdtempSync(join(tmpdir(), 'be-log-'));
  try {
    let now = 1_000_000;
    const log = new AppLog(dir, { perMinute: 5, now: () => now });
    for (let i = 0; i < 12; i++) log.warn('renderer', `storm ${i}`);
    now += 60_000;
    log.info('main', 'after');
    const lines = readFileSync(log.path, 'utf8').trim().split('\n');
    assert.equal(lines.filter((l) => l.includes('storm')).length, 5);
    assert.match(lines.at(-2)!, /7 log lines left out/);
    assert.match(lines.at(-1)!, /after$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
