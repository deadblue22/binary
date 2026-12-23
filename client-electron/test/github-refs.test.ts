// GitHub references: detection (shared/github-refs.ts), the network
// process's references and history scan (net/transcript-state.ts), issue
// JSON (shared/github-issue.ts). Nothing here reaches GitHub.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GitHubReferences } from '../src/shared/github-refs.ts';
import { parseIssue, validReference } from '../src/shared/github-issue.ts';
import type { ApiClient } from '../src/net/api.ts';
import { SessionStream } from '../src/net/session-stream.ts';
import { TranscriptState } from '../src/net/transcript-state.ts';
import type { Entry, EntriesPage, Summary } from '../src/shared/wire.ts';

const text = (seq: number, t: string, kind: Entry['kind'] = 'assistant'): Entry => ({ seq, uuid: `u${seq}`, kind, blocks: [{ type: 'text', text: t }] });
const ids = (r: GitHubReferences | { repository: string; number: string; kind?: string }[]) =>
  (Array.isArray(r) ? r : r.values).map((x) => `${x.repository}#${x.number}${x.kind ? ':' + x.kind : ''}`);

test('detection: links and short forms in order, first appearance wins, typed upgrades untyped, dedup case-insensitive', () => {
  const r = new GitHubReferences();
  r.append([
    text(1, 'see acme/app#12 and https://github.com/acme/app/pull/7 then [PR #9](https://github.com/acme/lib/pull/9)', 'user'),
    text(2, 'ACME/App#12 again, issue acme/app#12, pr other/x#3, #44 bare, acme/app#012 leading zero'),
  ]);
  assert.deepEqual(ids(r), ['acme/app#12:Issue', 'acme/app#7:PR', 'acme/lib#9:PR', 'other/x#3:PR']);
});

test('detection: tool results and tool inputs only count full links; input keys are scanned sorted', () => {
  const r = new GitHubReferences();
  r.append([
    { seq: 1, uuid: 'a', kind: 'user', blocks: [{ type: 'tool_result', text: 'acme/app#5 and github.com/acme/app/issues/6' }] },
    { seq: 2, uuid: 'b', kind: 'assistant', blocks: [{ type: 'tool_use', name: 'Bash', input: { z: 'https://github.com/z/z/pull/1', a: ['https://github.com/a/a/issues/2', 'a/a#3'] } }] },
    { seq: 3, uuid: 'c', kind: 'system', text: 'https://github.com/s/s/pull/4' },
  ]);
  assert.deepEqual(ids(r), ['acme/app#6:Issue', 'a/a#2:Issue', 'z/z#1:PR']);
});

test('parseIssue mirrors the Swift decoding: kind, status, required fields, body cut to 512', () => {
  const base = { title: 'T', state: 'open', updated_at: '2026-01-02T03:04:05Z' };
  assert.deepEqual(parseIssue(base), { title: 'T', kind: 'Issue', status: 'open', updatedAt: Date.parse('2026-01-02T03:04:05Z') });
  assert.equal(parseIssue({ ...base, pull_request: null })!.kind, 'Issue');
  assert.equal(parseIssue({ ...base, pull_request: { merged_at: null } })!.kind, 'PR');
  assert.equal(parseIssue({ ...base, pull_request: { merged_at: '2026-01-01T00:00:00Z' }, state: 'closed' })!.status, 'merged');
  assert.equal(parseIssue({ ...base, merged_at: '2026-01-01T00:00:00Z', head: { ref: 'f' } })!.status, 'merged');
  assert.equal(parseIssue({ ...base, state: 'closed', draft: true })!.status, 'closed');
  assert.equal(parseIssue({ ...base, draft: true })!.status, 'draft');
  const pr = parseIssue({ ...base, head: { ref: 'feat' }, base: { ref: 'main' }, user: { login: 'ann' }, body: 'x'.repeat(600) })!;
  assert.deepEqual([pr.kind, pr.head, pr.base, pr.author, pr.body!.length], ['PR', 'feat', 'main', 'ann', 512]);
  assert.equal(parseIssue({ state: 'open', updated_at: base.updated_at }), null, 'title required');
  assert.equal(parseIssue({ ...base, updated_at: 'nope' }), null, 'a date required');
  assert.equal(parseIssue({ ...base, state: 'weird' }), null);
  assert.equal(parseIssue('x'), null);
});

test('validReference: what binaryd accepts', () => {
  assert.equal(validReference('acme/app', '12'), true);
  assert.equal(validReference('acme/..', '12'), false);
  assert.equal(validReference('../x', '12'), false);
  assert.equal(validReference('acme/app', '012'), false);
  assert.equal(validReference('acme/app/x', '1'), false);
});

const session = { id: 's' } as Summary;
const snap = (gen: string, entries: Entry[], hasMore = false) => ({ type: 'snapshot' as const, gen, entries, hasMore, session, partial: null, permissions: [] });

test('references: loaded rows first, then the scanned history; needsHistory until the history reaches the start', async () => {
  const s = new TranscriptState();
  s.snapshot(snap('g1', [text(10, 'a/a#10'), text(11, 'b/b#11')], true));
  assert.deepEqual(ids(s.references()), ['a/a#10', 'b/b#11']);
  assert.equal(s.needsHistory(), true);

  const pages: Record<string, EntriesPage> = {
    u10: { gen: 'g1', hasMore: true, entries: [text(8, 'c/c#8'), text(9, 'a/a#10 d/d#9')] },
    u8: { gen: 'g1', hasMore: false, entries: [text(7, 'e/e#7')] },
  };
  const asked: string[] = [];
  let saved = 0;
  await s.scanHistory(async (u) => {
    asked.push(u);
    return pages[u];
  }, () => saved++);
  assert.deepEqual(asked, ['u10', 'u8']);
  assert.equal(saved, 2);
  // Older pages' references follow the newer ones (Swift appends each page's).
  assert.deepEqual(ids(s.references()), ['a/a#10', 'b/b#11', 'c/c#8', 'd/d#9', 'e/e#7']);
  assert.equal(s.needsHistory(), false);
  // The cache keeps it.
  const cur = s.current()!;
  assert.equal(cur.referenceHistory!.before, null);
  assert.deepEqual(ids(cur.referenceHistory!.references), ['c/c#8', 'a/a#10', 'd/d#9', 'e/e#7']);
});

test('returning to a parked stream starts a fresh scan even with an old page in flight', async () => {
  const pages: ((page: EntriesPage) => void)[] = [];
  const api = {
    stream: () => new Promise<void>(() => {}),
    get: () => new Promise<EntriesPage>(resolve => pages.push(resolve)),
  } as unknown as ApiClient;
  const events: string[] = [];
  const stream = new SessionStream(api, 's', 60, undefined);
  stream.start();
  try {
    stream.handle(JSON.stringify(snap('g1', [text(10, 'a/a#10')], true)));
    const stale = stream.scanReferences();
    stream.background();
    stream.foreground(ev => events.push(ev.type), 60);
    const current = stream.scanReferences();
    assert.equal(pages.length, 2);
    pages[0]({ gen: 'g1', entries: [text(8, 'old/repo#1')], hasMore: false });
    await stale;
    assert.equal(stream.scanReferences(), current, 'the old request must not clear the new scan');
    pages[1]({ gen: 'g1', entries: [text(8, 'new/repo#2')], hasMore: false });
    await current;
    assert.deepEqual(ids(stream.state.references()), ['a/a#10', 'new/repo#2']);
    assert.deepEqual(events, ['snapshot', 'references']);
    assert.equal(stream.state.needsHistory(), false);
  } finally {
    stream.stop();
  }
});

test('history scan: stops when the cursor does not move, on another generation, and when the rows were replaced; a failing page rejects', async () => {
  const stuck = new TranscriptState();
  stuck.snapshot(snap('g1', [text(5, '')], true));
  let calls = 0;
  await stuck.scanHistory(async () => {
    calls++;
    return { gen: 'g1', hasMore: true, entries: [text(5, 'x/x#1')] };
  }, () => {});
  assert.equal(calls, 1);
  assert.equal(stuck.needsHistory(), false);

  const other = new TranscriptState();
  other.snapshot(snap('g1', [text(5, '')], true));
  await other.scanHistory(async () => ({ gen: 'g2', hasMore: false, entries: [text(1, 'x/x#1')] }), () => assert.fail('no page kept'));
  assert.deepEqual(other.references(), []);
  assert.equal(other.needsHistory(), true);

  const replaced = new TranscriptState();
  replaced.snapshot(snap('g1', [text(5, '')], true));
  await replaced.scanHistory(async () => {
    replaced.snapshot(snap('g1', [text(6, '')], true));
    return { gen: 'g1', hasMore: false, entries: [text(1, 'x/x#1')] };
  }, () => assert.fail('cancelled'));
  assert.deepEqual(replaced.references(), []);

  const failing = new TranscriptState();
  failing.snapshot(snap('g1', [text(5, '')], true));
  await assert.rejects(failing.scanHistory(async () => {
    throw new Error('offline');
  }, () => {}));

  // A saved copy the server has not confirmed is not scanned.
  const cached = new TranscriptState();
  cached.showSaved({ gen: 'g1', lastSeq: 5, hasMore: true, entries: [text(5, '')] });
  await cached.scanHistory(async () => assert.fail('not asked'), () => {});
});

test('history scan: continues from the saved history cursor', async () => {
  const s = new TranscriptState();
  s.showSaved({ gen: 'g1', lastSeq: 9, hasMore: true, entries: [text(9, '')], referenceHistory: { before: 'u4', references: [{ repository: 'k/k', number: '4' }] } });
  s.delta({ type: 'delta', gen: 'g1', anchor: 'u9', anchorSeq: 9, entries: [], session, partial: null, permissions: [] });
  // A delta of the same generation keeps the saved history.
  assert.equal(s.needsHistory(), true);
  const asked: string[] = [];
  await s.scanHistory(async (u) => {
    asked.push(u);
    return { gen: 'g1', hasMore: false, entries: [text(3, 'm/m#3')] };
  }, () => {});
  assert.deepEqual(asked, ['u4']);
  assert.deepEqual(ids(s.references()), ['k/k#4', 'm/m#3']);
});
