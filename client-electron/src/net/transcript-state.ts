// One open session's transcript as the network process tracks it: the
// Swift SessionController's entries / gen / lastSeq / hasMore bookkeeping and
// its event rules, without any UI. It decides the resume query (gen and
// since, or the `after` anchors of a saved copy), applies snapshot, delta,
// entries and older pages with their generation checks, and is the cache's
// source for this session (`current()`).
//
// Only the newest entries are held (a window of LIMITS.memoryEntries plus a
// little slack, which is all the cache keeps); the GitHub references of rows
// that leave the window are folded into the reference history as they go, so
// no event costs work in proportion to the whole transcript.

import { GitHubReferences, type GitHubReference, type GitHubReferenceHistory } from '../shared/github-refs.ts';
import type { Entry, EntriesPage, SessionEvent } from '../shared/wire.ts';
import { historyBefore, keepingLast, LIMITS, type CachedTranscript } from './cache.ts';

type Snapshot = Extract<SessionEvent, { type: 'snapshot' }>;
type Delta = Extract<SessionEvent, { type: 'delta' }>;

/** What a delta did to the rows shown. */
export type DeltaResult =
  /** The saved copy was right up to the anchor and had nothing after it: these entries follow. */
  | { mode: 'append'; entries: Entry[] }
  /** The rows changed otherwise: show these instead. */
  | { mode: 'replace'; entries: Entry[]; hasMore: boolean };

const SLACK = 64;

export class TranscriptState {
  /** The server's generation, once it answered. */
  gen: string | undefined;
  lastSeq = 0;
  /** The newest entries, oldest first. */
  entries: Entry[] = [];
  /** Older entries exist before the oldest one loaded (the view can page). */
  hasMore = false;
  /** The oldest entry loaded (it may have left `entries`): where the next page starts. */
  oldest: { seq: number; uuid: string } | undefined;
  /** Paging by seq is valid; false while the oldest entries came from a saved copy of an older generation (page by uuid). */
  olderBySeq = true;
  /** Showing a saved copy that the server has not confirmed yet. */
  fromCache = false;

  private cachedGen: string | undefined;
  private cachedSeqsMatch = false;
  /** References before the oldest loaded entry, as far as known. */
  private refBase: GitHubReferenceHistory | undefined;
  /** References of loaded entries that left `entries`, oldest first. */
  private dropped = new GitHubReferences();
  /** Loaded entries exist before entries[0]. */
  private trimmed = false;
  /** Bumped whenever the rows are replaced (a saved copy, a snapshot, a delta): a reference history scan of the old rows stops. */
  epoch = 0;

  /** Shows a saved copy (only while nothing else is shown). */
  showSaved(t: CachedTranscript): boolean {
    if (this.entries.length || this.gen) return false;
    this.entries = t.entries.slice();
    this.hasMore = t.hasMore;
    this.refBase = t.referenceHistory;
    this.cachedGen = t.gen;
    this.cachedSeqsMatch = t.seqsMatchGen === true;
    this.olderBySeq = false;
    this.oldest = this.entries[0] && { seq: this.entries[0].seq, uuid: this.entries[0].uuid };
    this.fromCache = true;
    this.epoch++;
    return true;
  }

  /** Newest user / assistant entries, newest first (live-only result rows vanish when the server reloads a log). */
  anchors(): string[] {
    const out: string[] = [];
    for (let i = this.entries.length - 1; i >= 0 && out.length < 5; i--) {
      const e = this.entries[i];
      if (e.kind === 'user' || e.kind === 'assistant') out.push(e.uuid);
    }
    return out;
  }

  /** The stream's query: a tail snapshot, resumed by gen and since, or by the saved copy's anchors. */
  query(tail: number, compress = true): Record<string, string | number> {
    const q: Record<string, string | number> = { tail };
    if (compress) q.compress = 'gzip';
    if (this.gen) {
      q.gen = this.gen;
      q.since = this.lastSeq;
    } else {
      const a = this.anchors();
      if (a.length) q.after = a.join(',');
    }
    return q;
  }

  snapshot(ev: Snapshot): void {
    let base: GitHubReferenceHistory | undefined;
    const first = ev.entries[0];
    const cur = this.current();
    if (ev.hasMore && cur && cur.gen === ev.gen && first) {
      const start = cur.entries.findIndex((e) => e.uuid === first.uuid);
      if (start >= 0) base = historyBefore(cur, start);
    }
    this.epoch++;
    this.gen = ev.gen;
    this.entries = ev.entries.slice();
    this.lastSeq = ev.entries.length ? ev.entries[ev.entries.length - 1].seq : 0;
    this.hasMore = ev.hasMore;
    this.olderBySeq = true;
    this.oldest = first && { seq: first.seq, uuid: first.uuid };
    this.refBase = base;
    this.dropped = new GitHubReferences();
    this.trimmed = false;
    this.fromCache = false;
    this.trim();
  }

  /** The saved copy up to the anchor is still right; anything after it (live-only rows) is replaced by what the server sent. */
  delta(ev: Delta): DeltaResult {
    let i = -1;
    for (let j = this.entries.length - 1; j >= 0; j--) {
      if (this.entries[j].uuid === ev.anchor) {
        i = j;
        break;
      }
    }
    let result: DeltaResult;
    this.epoch++;
    if (i >= 0) {
      if ((this.gen ?? this.cachedGen) !== ev.gen) {
        this.refBase = undefined;
        this.dropped = new GitHubReferences();
      }
      const after = this.entries.length - 1 - i;
      // Usually the saved copy ends at the anchor or holds a prefix of what came: rows only get added.
      // Older servers sometimes treated the compact summary as the start.
      // If the new log has more rows before this anchor, re-enable paging
      // and reset the view's loading row even when no new text arrived.
      const recovered = !this.hasMore && this.entries[0].subtype === 'compact_summary' && ev.anchorSeq > i + 1;
      if (recovered) this.hasMore = true;
      let prefix = !recovered && after <= ev.entries.length;
      for (let k = 0; prefix && k < after; k++) if (this.entries[i + 1 + k].uuid !== ev.entries[k].uuid) prefix = false;
      this.entries = this.entries.slice(0, i + 1).concat(ev.entries);
      // Seqs of the kept entries still hold if the log is the same generation.
      this.olderBySeq = this.cachedSeqsMatch && this.cachedGen === ev.gen;
      result = prefix ? { mode: 'append', entries: ev.entries.slice(after) } : { mode: 'replace', entries: [], hasMore: false };
    } else {
      this.refBase = undefined;
      this.dropped = new GitHubReferences();
      this.trimmed = false;
      this.entries = ev.entries.slice();
      this.hasMore = true;
      this.olderBySeq = true;
      this.oldest = ev.entries[0] && { seq: ev.entries[0].seq, uuid: ev.entries[0].uuid };
      result = { mode: 'replace', entries: [], hasMore: true };
    }
    this.gen = ev.gen;
    this.lastSeq = ev.entries.length ? ev.entries[ev.entries.length - 1].seq : ev.anchorSeq;
    this.fromCache = false;
    this.trim();
    if (result.mode === 'replace') {
      result.entries = this.entries.slice();
      result.hasMore = this.hasMore || this.trimmed;
    }
    return result;
  }

  /** Live entries: dropped when of another generation; only those after lastSeq are new. */
  append(gen: string, entries: Entry[]): Entry[] | null {
    if (gen !== this.gen) return null;
    let k = 0;
    while (k < entries.length && entries[k].seq <= this.lastSeq) k++;
    const fresh = k ? entries.filter((e) => e.seq > this.lastSeq) : entries;
    if (!fresh.length) return null;
    for (const e of fresh) this.entries.push(e);
    this.lastSeq = fresh[fresh.length - 1].seq;
    if (!this.oldest) this.oldest = { seq: fresh[0].seq, uuid: fresh[0].uuid };
    if (this.entries.length > LIMITS.memoryEntries + SLACK) this.trim();
    return fresh;
  }

  /** The query for the page before the oldest loaded entry, or null when there is none. */
  pageQuery(limit: number): Record<string, string | number> | null {
    if (!this.hasMore || !this.oldest) return null;
    return this.olderBySeq ? { before: this.oldest.seq, limit } : { beforeUuid: this.oldest.uuid, limit };
  }

  /** An older page: ignored when of another generation (null); an empty page means nothing is older. */
  page(p: EntriesPage): { entries: Entry[]; hasMore: boolean } | null {
    if (p.gen && p.gen !== this.gen) return null;
    // An unknown uuid gives nothing: the server no longer has those.
    this.hasMore = p.entries.length ? (p.hasMore ?? false) : false;
    this.olderBySeq = true;
    if (p.entries.length) {
      this.oldest = { seq: p.entries[0].seq, uuid: p.entries[0].uuid };
      if (this.trimmed) this.prependDropped(p.entries);
      else {
        this.entries = p.entries.concat(this.entries);
        this.trim();
      }
    }
    return { entries: p.entries, hasMore: this.hasMore };
  }

  /** A returning view starts at the retained tail. Its old paging cursor
   * may be thousands of entries above the rows we still have in memory. */
  resumeTail(limit: number): void {
    const current = this.current();
    if (!current) return;
    const tail = keepingLast(current, limit);
    this.epoch++;
    this.entries = tail.entries.slice();
    this.hasMore = tail.hasMore;
    const first = this.entries[0];
    this.oldest = first && { seq: first.seq, uuid: first.uuid };
    this.refBase = tail.referenceHistory;
    this.dropped = new GitHubReferences();
    this.trimmed = false;
  }

  /** The transcript to keep (memory and disk), or null before any generation is known. */
  current(): CachedTranscript | null {
    const gen = this.gen ?? this.cachedGen;
    if (!gen || !this.entries.length) return null;
    let refs: GitHubReferenceHistory | undefined;
    if (this.trimmed) {
      const base = this.hasMore ? (this.refBase ?? { before: this.oldest?.uuid ?? null, references: [] }) : { before: null, references: [] };
      const r = new GitHubReferences(base.references);
      r.merge(this.dropped);
      refs = { before: base.before ?? null, references: r.values };
    } else refs = this.refBase;
    const t: CachedTranscript = {
      gen, lastSeq: this.lastSeq, hasMore: this.hasMore || this.trimmed, entries: this.entries, seqsMatchGen: this.olderBySeq,
      ...(refs && { referenceHistory: refs }),
    };
    return keepingLast(t, LIMITS.memoryEntries);
  }

  // ---- GitHub references (the inspector's list; Swift GitHubReferenceCard.rows) ----------

  /** Older history exists whose references are not known yet (Swift needsReferenceHistory). */
  needsHistory(): boolean {
    return this.hasMore && (!this.refBase || this.refBase.before != null);
  }

  /** References of every loaded row (oldest first), then those of the history before them. */
  references(): GitHubReference[] {
    const r = new GitHubReferences();
    r.merge(this.dropped);
    r.append(this.entries);
    if (this.refBase) r.merge(this.refBase.references);
    return r.values;
  }

  /**
   * Scans the history before the loaded rows for references, a page of 300
   * at a time by `beforeUuid` (Swift GitHubReferenceHistory.scan), keeping
   * what it found after each page (`onPage`: save it, tell the views). Needs
   * the server's answer (a generation). Stops quietly when the rows were
   * replaced meanwhile or a page is of another generation; rejects when a
   * page fails.
   */
  async scanHistory(pageBefore: (uuid: string) => Promise<EntriesPage>, onPage: () => void, alive: () => boolean = () => true): Promise<void> {
    if (!this.needsHistory() || !this.gen || this.fromCache || !this.oldest) return;
    const epoch = this.epoch;
    const gen = this.gen;
    let h: GitHubReferenceHistory = this.refBase ?? { before: this.oldest.uuid, references: [] };
    while (h.before) {
      const cursor = h.before;
      const page = await pageBefore(cursor);
      if (epoch !== this.epoch || !alive()) return;
      if (page.gen && page.gen !== gen) return;
      const refs = new GitHubReferences(h.references);
      refs.append(page.entries);
      const next = page.entries[0]?.uuid;
      h = { before: page.hasMore && next && next !== cursor ? next : null, references: refs.values };
      this.refBase = h;
      onPage();
    }
  }

  /** Keeps the window at its size, folding the references of the rows that leave it. */
  private trim(): void {
    const over = this.entries.length - LIMITS.memoryEntries;
    if (over <= 0) return;
    const gone = this.entries.splice(0, over);
    this.dropped.append(gone);
    this.trimmed = true;
  }

  private prependDropped(older: Entry[]): void {
    const r = new GitHubReferences();
    r.append(older);
    r.merge(this.dropped);
    this.dropped = r;
  }
}
