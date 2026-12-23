import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { earlierMessages } from '../src/history.js';

const line = (o: object) => JSON.stringify(o);
const msg = (uuid: string, parentUuid: string | null, type: string, extra: object = {}) =>
  line({ uuid, parentUuid, type, message: { role: type, content: uuid }, ...extra });
const boundary = (uuid: string, logicalParentUuid: string) =>
  line({ uuid, parentUuid: null, logicalParentUuid, type: 'system', subtype: 'compact_boundary' });

test('earlierMessages walks back across every compaction boundary', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'hist-')), 's.jsonl');
  writeFileSync(file, [
    msg('a1', null, 'user'),
    msg('a2', 'a1', 'assistant'),
    msg('side', 'a2', 'assistant', { isSidechain: true }),
    boundary('b1', 'a2'),
    msg('s1', 'b1', 'user', { isCompactSummary: true }),
    msg('c1', 's1', 'user'),
    msg('c2', 'c1', 'assistant'),
    boundary('b2', 'c2'),
    msg('s2', 'b2', 'user', { isCompactSummary: true }),
    msg('d1', 's2', 'user'),
  ].join('\n') + '\n');
  const got = await earlierMessages(file, { type: 'user', uuid: 's2', isCompactSummary: true });
  assert.deepEqual(got.map((m) => m.uuid), ['a1', 'a2', 's1', 'c1', 'c2']);
});

test('earlierMessages is empty when the history was never compacted', async () => {
  assert.deepEqual(await earlierMessages('/nonexistent', { type: 'user', uuid: 'x' }), []);
  assert.deepEqual(await earlierMessages('/nonexistent', { type: 'user', uuid: 'x', isCompactSummary: true }), []);
});

test('attachments between a compact boundary and summary do not hide earlier messages', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'hist-')), 's.jsonl');
  writeFileSync(file, [
    msg('question', null, 'user'),
    msg('answer', 'question', 'assistant'),
    boundary('b1', 'answer'),
    msg('s1', 'b1', 'user', { isCompactSummary: true }),
    msg('more', 's1', 'user'),
    msg('branch', 's1', 'assistant'),
    boundary('b2', 'more'),
    line({ uuid: 'a', type: 'attachment', parentUuid: 'b2' }),
    line({ uuid: 'b', type: 'attachment', parentUuid: 'a' }),
    msg('s2', 'b', 'user', { isCompactSummary: true }),
    // Preserved messages can reappear with their parent rewritten.
    msg('more', 's2', 'user'),
  ].join('\n'));
  const got = await earlierMessages(file, { type: 'user', uuid: 's2', isCompactSummary: true });
  assert.deepEqual(got.map(m => m.uuid), ['question', 'answer', 's1', 'more']);
});

test('a preserved tail pointing back to the summary must not loop or include a sidechain', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'hist-')), 's.jsonl');
  writeFileSync(file, [
    msg('old', null, 'user'),
    msg('side', 'old', 'assistant', { isSidechain: true }),
    boundary('b', 'tail'),
    msg('summary', 'b', 'user', { isCompactSummary: true }),
    msg('tail', 'summary', 'assistant'),
    line({ uuid: 'loop', parentUuid: 'loop', type: 'attachment' }),
    msg('broken', 'loop', 'user', { isCompactSummary: true }),
  ].join('\n'));
  const read = (uuid: string) => earlierMessages(file, { type: 'user', uuid, isCompactSummary: true });
  assert.deepEqual((await read('summary')).map(m => m.uuid), ['old']);
  assert.deepEqual(await read('broken'), []);
});
