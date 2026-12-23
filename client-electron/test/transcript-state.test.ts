import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TranscriptModel } from '../src/renderer/transcript/items.ts';
import { TranscriptState } from '../src/net/transcript-state.ts';
import { LIMITS } from '../src/net/cache.ts';
import { OutgoingSettler } from '../src/renderer/state/outgoing.ts';
import type { Entry, Summary } from '../src/shared/wire.ts';

const e = (seq: number, kind: Entry['kind'] = seq % 2 ? 'user' : 'assistant', text = `m${seq}`): Entry => ({ seq, uuid: `u${seq}`, kind, blocks: [{ type: 'text', text }] });
const range = (a: number, b: number, kind?: Entry['kind']) => Array.from({ length: b - a + 1 }, (_, i) => e(a + i, kind));
const session = { id: 's' } as Summary;
const snap = (gen: string, entries: Entry[], hasMore = false) => ({ type: 'snapshot' as const, gen, entries, hasMore, session, partial: null, permissions: [] });
const delta = (gen: string, anchor: string, anchorSeq: number, entries: Entry[]) => ({ type: 'delta' as const, gen, anchor, anchorSeq, entries, session, partial: null, permissions: [] });
const seqs = (l: Entry[]) => l.map((x) => x.seq);

test('first query asks for a tail snapshot; after one, gen and since; with a saved copy, its anchors', () => {
  const s = new TranscriptState();
  assert.deepEqual(s.query(60), { tail: 60, compress: 'gzip' });
  s.snapshot(snap('g1', range(5, 8), true));
  assert.deepEqual(s.query(60), { tail: 60, compress: 'gzip', gen: 'g1', since: 8 });
  assert.equal(s.current()!.gen, 'g1');

  const c = new TranscriptState();
  const entries = [...range(1, 7), e(8, 'result'), e(9, 'system')];
  assert.equal(c.showSaved({ gen: 'g0', lastSeq: 9, hasMore: true, entries }), true);
  // The 5 newest user / assistant uuids, newest first (result and system rows can vanish when the log reloads).
  assert.deepEqual(c.query(60, false), { tail: 60, after: 'u7,u6,u5,u4,u3' });
  assert.equal(c.fromCache, true);
  assert.equal(c.olderBySeq, false);
  assert.equal(c.showSaved({ gen: 'x', lastSeq: 1, hasMore: false, entries: [e(1)] }), false, 'only while nothing is shown');
});

test('entries: another generation is dropped; only seq > lastSeq is new', () => {
  const s = new TranscriptState();
  assert.equal(s.append('g1', [e(1)]), null, 'nothing before a generation is known');
  s.snapshot(snap('g1', range(1, 3)));
  assert.equal(s.append('g0', [e(4)]), null);
  assert.deepEqual(seqs(s.append('g1', [e(2), e(3), e(4), e(5)])!), [4, 5]);
  assert.equal(s.append('g1', [e(5)]), null);
  assert.equal(s.lastSeq, 5);
  assert.deepEqual(seqs(s.entries), [1, 2, 3, 4, 5]);
});

test('delta: anchor found and nothing after it shown: append; a live-only row after it: replace; unknown anchor: replace with hasMore', () => {
  const a = new TranscriptState();
  a.showSaved({ gen: 'g1', lastSeq: 10, hasMore: true, entries: range(5, 10), seqsMatchGen: true });
  const r = a.delta(delta('g1', 'u10', 10, range(11, 12)));
  assert.equal(r.mode, 'append');
  assert.deepEqual(seqs(r.entries), [11, 12]);
  assert.deepEqual(seqs(a.entries), [5, 6, 7, 8, 9, 10, 11, 12]);
  assert.equal(a.lastSeq, 12);
  assert.equal(a.olderBySeq, true, 'same generation and its seqs matched: page by seq');
  assert.equal(a.fromCache, false);
  assert.deepEqual(a.query(60), { tail: 60, compress: 'gzip', gen: 'g1', since: 12 });

  // The saved copy holds a prefix of what came: still an append of the rest.
  const p = new TranscriptState();
  p.showSaved({ gen: 'g1', lastSeq: 11, hasMore: false, entries: range(5, 11) });
  const rp = p.delta(delta('g2', 'u10', 3, [e(11), e(12)]));
  assert.equal(rp.mode, 'append');
  assert.deepEqual(seqs(rp.entries), [12]);
  assert.equal(p.olderBySeq, false, 'another generation: the kept rows are paged by uuid');

  // A row after the anchor that the server no longer has (live-only): replaced.
  const b = new TranscriptState();
  b.showSaved({ gen: 'g1', lastSeq: 11, hasMore: false, entries: [...range(5, 10), e(11, 'result')] });
  const rb = b.delta(delta('g2', 'u10', 10, [e(12)]));
  assert.equal(rb.mode, 'replace');
  assert.ok(rb.mode === 'replace' && rb.hasMore === false);
  assert.deepEqual(seqs(rb.entries), [5, 6, 7, 8, 9, 10, 12]);
  assert.equal(b.lastSeq, 12);

  // Anchor not found: the delta's entries replace everything, older ones may exist.
  const c = new TranscriptState();
  c.showSaved({ gen: 'g1', lastSeq: 9, hasMore: false, entries: range(5, 9) });
  const rc = c.delta(delta('g2', 'zz', 40, range(41, 42)));
  assert.ok(rc.mode === 'replace' && rc.hasMore === true);
  assert.deepEqual(seqs(c.entries), [41, 42]);
  assert.equal(c.olderBySeq, true);
  assert.equal(c.lastSeq, 42);
});

test('a delta with no entries: lastSeq is the anchor seq', () => {
  const s = new TranscriptState();
  s.showSaved({ gen: 'g1', lastSeq: 10, hasMore: false, entries: range(9, 10) });
  const r = s.delta(delta('g1', 'u10', 10, []));
  assert.ok(r.mode === 'append' && r.entries.length === 0);
  assert.equal(s.lastSeq, 10);
});

test('older pages: by seq, by uuid for a saved copy of another generation; another generation is ignored; empty means no more', () => {
  const s = new TranscriptState();
  s.showSaved({ gen: 'old', lastSeq: 30, hasMore: true, entries: range(20, 30) });
  // Offline (no server generation yet): any page with a generation is ignored.
  assert.deepEqual(s.pageQuery(300), { beforeUuid: 'u20', limit: 300 });
  s.delta(delta('new', 'u29', 7, [e(31)]));
  assert.equal(s.olderBySeq, false);
  assert.deepEqual(s.pageQuery(300), { beforeUuid: 'u20', limit: 300 });
  assert.equal(s.page({ gen: 'other', entries: range(1, 3), hasMore: true }), null);
  const p = s.page({ gen: 'new', entries: range(10, 19), hasMore: true })!;
  assert.deepEqual(seqs(p.entries), range(10, 19).map((x) => x.seq));
  assert.equal(s.olderBySeq, true);
  assert.deepEqual(s.pageQuery(300), { before: 10, limit: 300 });
  assert.deepEqual(s.page({ gen: 'new', entries: [], hasMore: true }), { entries: [], hasMore: false });
  assert.equal(s.pageQuery(300), null);
});

test('the window keeps the newest entries; the saved copy says more exists and folds the references of dropped rows', () => {
  const s = new TranscriptState();
  const first = e(1, 'user', 'start: o/r#7');
  s.snapshot(snap('g', [first], false));
  for (let i = 2; i <= 800; i += 50) s.append('g', range(i, Math.min(800, i + 49)));
  assert.ok(s.entries.length <= LIMITS.memoryEntries + 64);
  const cur = s.current()!;
  assert.equal(cur.entries.length, LIMITS.memoryEntries);
  assert.equal(cur.entries[cur.entries.length - 1].seq, 800);
  assert.equal(cur.hasMore, true);
  assert.deepEqual(cur.referenceHistory, { before: null, references: [{ repository: 'o/r', number: '7' }] });
  // The view still pages from the oldest loaded entry, not the window's.
  assert.equal(s.hasMore, false);
  assert.equal(s.oldest!.seq, 1);
});

test('a page into a full window: the oldest loaded entry moves, the window stays', () => {
  const s = new TranscriptState();
  s.snapshot(snap('g', range(1000, 1059), true));
  const p = s.page({ gen: 'g', entries: range(700, 999), hasMore: true })!;
  assert.equal(p.entries.length, 300);
  assert.equal(s.entries.length, 360);
  s.page({ gen: 'g', entries: range(400, 699), hasMore: true });
  assert.equal(s.entries.length, LIMITS.memoryEntries);
  assert.equal(s.entries[0].seq, 460);
  assert.deepEqual(s.pageQuery(300), { before: 400, limit: 300 });
  assert.equal(s.current()!.hasMore, true);
});

test('a snapshot of the same generation keeps the references of rows before it', () => {
  const s = new TranscriptState();
  s.showSaved({ gen: 'g', lastSeq: 5, hasMore: false, entries: [e(1, 'user', 'see a/b#3'), ...range(2, 5)] });
  s.snapshot(snap('g', range(3, 6), true));
  assert.deepEqual(s.current()!.referenceHistory, { before: null, references: [{ repository: 'a/b', number: '3' }] });
  s.snapshot(snap('g2', range(3, 6), true));
  assert.equal(s.current()!.referenceHistory, undefined, 'another generation: unknown');
});

test('outgoing survives a late cache, older page and refreshed history on either side of the acknowledgement', () => {
  for (const ackFirst of [true, false]) {
    const o = new OutgoingSettler();
    o.add('1', 'continue', []);
    if (ackFirst) o.markSent('1');
    const old = [{ id: 'cached', text: 'continue' }, { id: 'older', text: 'page' }];
    const replay = [{ id: 'new-id', text: 'previous turn' }];
    assert.deepEqual(o.settle(old, 'stored'), []);
    assert.deepEqual(o.settle(replay, 'sync'), []);
    o.markSent('1');
    assert.deepEqual(o.settle([...old, ...replay]), []);
    assert.deepEqual(o.settle([{ id: 'echo', text: 'continue' }], ackFirst ? 'sync' : 'live'), ['1']);
  }
});

test('outgoing: a new row with the same text settles it; else the oldest sent; rows shown before never do', () => {
  const o = new OutgoingSettler();
  o.add('1', 'hello', ['old']);
  o.add('2', 'second', ['old']);
  assert.deepEqual(o.settle([{ id: 'old', text: 'hello' }]), [], 'a row shown when it was sent');
  assert.deepEqual(o.settle([{ id: 'n1', text: '  second \n' }]), ['2'], 'same trimmed text, not the first in line');
  assert.deepEqual(o.settle([{ id: 'n2', text: 'reworded' }]), [], 'not sent yet: only an exact copy settles it');
  o.markSent('1');
  assert.deepEqual(o.settle([{ id: 'n2', text: 'reworded' }]), ['1'], 'sent: the server may reword it');
  assert.equal(o.list.length, 0);
  o.add('3', 'x', ['old', 'n1', 'n2']);
  o.markSent('3');
  assert.deepEqual(o.settle([{ id: 'n2', text: 'reworded' }, { id: 'n1', text: 'second' }]), [], 'rows that were already there');
  assert.equal(o.remove('3'), true);
});

test('find reaches messages before a compact summary after a stale cache gets an empty delta', () => {
  const state = new TranscriptState();
  const entries = [{ ...e(1, 'system'), subtype: 'compact_summary', text: 'context' }, e(2, 'user')];
  state.showSaved({ gen: 'old', entries, lastSeq: 2, hasMore: false });
  const result = state.delta(delta('new', 'u2', 502, []));
  assert.ok(result.mode === 'replace' && result.hasMore);
  const model = new TranscriptModel();
  model.reset(result.entries, result.hasMore);
  assert.deepEqual(state.pageQuery(300), { beforeUuid: 'u1', limit: 300 });
  const page = state.page({ gen: 'new', entries: [e(201, 'user', 'early needle')], hasMore: true })!;
  model.prepend(page.entries, page.hasMore);
  assert.deepEqual(state.pageQuery(300), { before: 201, limit: 300 });
  assert.deepEqual(model.find('needle', { tools: false, thinking: false }), ['u201']);
});

test('returning to a live session pages from the displayed tail, never from an old scroll position', () => {
  const state = new TranscriptState();
  state.snapshot(snap('live', range(601, 660), true));
  state.page({ gen: 'live', entries: range(301, 600), hasMore: true });
  state.page({ gen: 'live', entries: range(1, 300), hasMore: false });
  state.append('live', range(661, 666));
  state.resumeTail(60);
  assert.equal(state.entries.length, 60);
  assert.equal(state.lastSeq, 666);
  assert.deepEqual(state.pageQuery(300), { before: 607, limit: 300 });
});
