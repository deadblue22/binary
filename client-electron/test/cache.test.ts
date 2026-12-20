import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileName, keepingLast, LIMITS, LocalCache, type CachedTranscript } from '../src/net/cache.ts';
import { GitHubReferences } from '../src/shared/github-refs.ts';
import type { Entry } from '../src/shared/wire.ts';

const tmp = () => mkdtempSync(join(tmpdir(), 'be-cache-'));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const entry = (seq: number, text = `m${seq}`, kind: Entry['kind'] = seq % 2 ? 'user' : 'assistant'): Entry => ({ seq, uuid: `u${seq}`, kind, blocks: [{ type: 'text', text }] });
const transcript = (n: number, extra: Partial<CachedTranscript> = {}): CachedTranscript => ({
  gen: 'g', lastSeq: n, hasMore: false, entries: Array.from({ length: n }, (_, i) => entry(i + 1)), ...extra,
});

async function until(f: () => boolean, ms = 3000): Promise<void> {
  const t0 = Date.now();
  while (!f()) {
    if (Date.now() - t0 > ms) throw new Error('timeout');
    await sleep(10);
  }
}

test('file names: anything but ASCII letters, digits, - and _ becomes _', () => {
  assert.equal(fileName('abc-DEF_123'), 'abc-DEF_123');
  assert.equal(fileName('a/b.c d:é'), 'a_b_c_d__');
});

test('GitHub references: links, short forms, dedup with typed mentions winning, tool input links only', () => {
  const r = new GitHubReferences();
  r.append([
    { seq: 1, uuid: 'a', kind: 'user', blocks: [{ type: 'text', text: 'see owner/repo#12 and [PR #3](https://github.com/o/r/pull/3) but not #4 or x/y#05' }] },
    { seq: 2, uuid: 'b', kind: 'assistant', blocks: [{ type: 'text', text: 'PR owner/repo#12 fixed' }, { type: 'tool_use', input: { z: 'a/b#9', a: 'https://github.com/A/B/issues/7' } }] },
    { seq: 3, uuid: 'c', kind: 'user', blocks: [{ type: 'tool_result', text: 'owner/repo#99 https://github.com/o/r/issues/5' }] },
    { seq: 4, uuid: 'd', kind: 'system', text: 'o/r#1' },
  ]);
  assert.deepEqual(r.values, [
    { repository: 'owner/repo', number: '12', kind: 'PR' },
    { repository: 'o/r', number: '3', kind: 'PR' },
    { repository: 'A/B', number: '7', kind: 'Issue' },
    { repository: 'o/r', number: '5', kind: 'Issue' },
  ]);
});

test('keepingLast: the last entries, hasMore, references of dropped rows folded into the history', () => {
  const t = transcript(5);
  t.entries[0].blocks = [{ type: 'text', text: 'about o/r#1' }];
  assert.equal(keepingLast(t, 5), t);
  const k = keepingLast(t, 3);
  assert.deepEqual(k.entries.map((e) => e.seq), [3, 4, 5]);
  assert.equal(k.hasMore, true);
  // Nothing older than the copy existed: the history is complete (no cursor).
  assert.deepEqual(k.referenceHistory, { before: null, references: [{ repository: 'o/r', number: '1' }] });
  // With older entries unscanned, the cursor is the first entry of the copy.
  const k2 = keepingLast({ ...t, hasMore: true }, 3);
  assert.equal(k2.referenceHistory!.before, 'u1');
});

test('transcripts: memory limits, debounced private writes, 200 on disk, LRU of 30 per server', async () => {
  const root = join(tmp(), 'cache');
  const saved = { ...LIMITS };
  LIMITS.transcriptDelay = 80;
  const c = new LocalCache(root, { trimAtStart: false });
  try {
    c.store('S', 'a/1', transcript(700));
    const mem = c.memoryTranscript('S', 'a/1')!;
    assert.equal(mem.entries.length, 600);
    assert.equal(mem.hasMore, true);
    const path = c.transcriptPath('S', 'a/1');
    assert.ok(path.endsWith(join('S', 'transcripts', 'a_1.json')));
    assert.equal(existsSync(path), false, 'written only after the pause');
    // Another store restarts the pause.
    await sleep(50);
    c.store('S', 'a/1', transcript(700));
    await sleep(50);
    assert.equal(existsSync(path), false);
    await until(() => existsSync(path));
    const disk = JSON.parse(readFileSync(path, 'utf8')) as CachedTranscript;
    assert.equal(disk.entries.length, 200);
    assert.equal(disk.entries[199].seq, 700);
    assert.equal(disk.hasMore, true);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(statSync(join(root, 'S')).mode & 0o777, 0o700);
    assert.equal(statSync(join(root, 'S', 'transcripts')).mode & 0o777, 0o700);
    // flush writes at once.
    c.store('S', 'b', transcript(3), true);
    await until(() => existsSync(c.transcriptPath('S', 'b')));
    // 30 per server in memory, least recently used out first.
    for (let i = 0; i < 31; i++) c.store('S2', `s${i}`, transcript(1));
    assert.equal(c.memoryTranscript('S2', 's0'), null);
    assert.ok(c.memoryTranscript('S2', 's1'));
    c.store('S2', 'new', transcript(1));
    assert.ok(c.memoryTranscript('S2', 's1'), 'reading made s1 recent');
    assert.equal(c.memoryTranscript('S2', 's2'), null);
  } finally {
    Object.assign(LIMITS, saved);
    c.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test('transcripts: a disk read touches the mtime and lands in memory; a source is read lazily', async () => {
  const root = tmp();
  const c = new LocalCache(root, { trimAtStart: false });
  const path = c.transcriptPath('S', 'x');
  mkdirSync(join(root, 'S', 'transcripts'), { recursive: true });
  writeFileSync(path, JSON.stringify(transcript(4)));
  const old = new Date(Date.now() - 86_400_000);
  utimesSync(path, old, old);
  const t = await c.transcript('S', 'x');
  assert.equal(t!.entries.length, 4);
  assert.ok(statSync(path).mtimeMs > old.getTime() + 1000, 'mtime touched (drives the LRU trim)');
  assert.ok(c.memoryTranscript('S', 'x'));
  assert.equal(await c.transcript('S', 'missing'), null);
  let reads = 0;
  const src = { current: () => (reads++, transcript(2)) };
  c.store('S', 'live', src);
  assert.equal(reads, 0, 'storing does not read the source');
  assert.equal(c.memoryTranscript('S', 'live')!.entries.length, 2);
  assert.equal(reads, 1);
  c.flushAll();
  assert.equal(JSON.parse(readFileSync(c.transcriptPath('S', 'live'), 'utf8')).entries.length, 2, 'flushAll writes synchronously');
  c.dispose();
  rmSync(root, { recursive: true, force: true });
});

test('session lists: debounced 5 s (encoded when written), read back', async () => {
  const root = tmp();
  const saved = { ...LIMITS };
  LIMITS.sessionsDelay = 60;
  const c = new LocalCache(root, { trimAtStart: false });
  let calls = 0;
  const list = () => (calls++, [{ id: 'a', title: 'A' }] as never[]);
  c.storeSessions('S', list);
  c.storeSessions('S', list);
  assert.equal(calls, 0);
  await until(() => existsSync(join(root, 'S', 'sessions.json')));
  assert.equal(calls, 1);
  assert.deepEqual(await c.sessions('S'), [{ id: 'a', title: 'A' }]);
  assert.equal(await c.sessions('T'), null);
  Object.assign(LIMITS, saved);
  c.dispose();
  rmSync(root, { recursive: true, force: true });
});

test('images: memory, disk; size and clear', async () => {
  const root = join(tmp(), 'cache');
  const c = new LocalCache(root, { trimAtStart: false });
  const data = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
  c.storeImage('S', 's/1', 'k:1', data);
  assert.deepEqual(await c.image('S', 's/1', 'k:1'), data);
  const path = c.imagePath('S', 's/1', 'k:1');
  assert.ok(path.endsWith(join('S', 'images', 's_1-k_1')));
  await until(() => existsSync(path));
  const c2 = new LocalCache(root, { trimAtStart: false });
  assert.deepEqual(await c2.image('S', 's/1', 'k:1'), data, 'from disk');
  assert.equal(await c2.size(), data.length);
  c.store('S', 'x', transcript(1), true);
  await until(() => existsSync(c.transcriptPath('S', 'x')));
  await c.clear();
  assert.equal(existsSync(root), false);
  assert.equal(c.memoryTranscript('S', 'x'), null);
  assert.equal(await c.size(), 0);
  c.dispose();
  c2.dispose();
});

test('trim: least recently used files go until under 90% of the cap; at most once a minute', async () => {
  const root = tmp();
  let now = 1_000_000;
  const c = new LocalCache(root, { trimAtStart: false, now: () => now });
  mkdirSync(join(root, 'S', 'images'), { recursive: true });
  const files = ['a', 'b', 'c', 'd'].map((n, i) => {
    const p = join(root, 'S', 'images', n);
    writeFileSync(p, Buffer.alloc(100));
    const t = new Date(Date.now() - (10 - i) * 60_000);
    utimesSync(p, t, t);
    return p;
  });
  await c.trim(350);
  assert.deepEqual(files.map((f) => existsSync(f)), [false, true, true, true], '400 > 350: the oldest goes, 300 <= 315');
  const saved = LIMITS.disk;
  LIMITS.disk = 250;
  writeFileSync(files[0], Buffer.alloc(100));
  await c.trimSoon();
  assert.equal(existsSync(files[2]), false, 'over the cap: the oldest went');
  writeFileSync(files[0], Buffer.alloc(200));
  now += 30_000;
  await c.trimSoon();
  assert.equal(existsSync(files[0]), true, 'not again within a minute');
  now += 31_000;
  await c.trimSoon();
  assert.equal(existsSync(files[3]), false);
  LIMITS.disk = saved;
  c.dispose();
  rmSync(root, { recursive: true, force: true });
});
