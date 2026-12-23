// One session's event stream (GET /sessions/{id}/events), the network side
// of the Swift SessionController.start: it shows the saved copy first (from
// memory at once, else from disk), then asks the server for a tail snapshot,
// for what followed a saved copy (`after` anchors, answered with a delta), or
// on reconnects for what was missed (gen and since). It keeps the transcript
// state (transcript-state.ts), stores it in the cache on every change (the
// disk write waits out a pause) and when it stops, and pages older entries.
//
// Transcript entries are passed on as JSON text, never handed to the
// renderer as objects (see shared/protocol.ts). Events reset the reconnect
// backoff (1, 2, 4, 8, then 10 s); a 404 ends the stream.

import { ApiError, Backoff, sleep, type ApiClient } from './api.ts';
import type { LocalCache } from './cache.ts';
import { TranscriptState } from './transcript-state.ts';
import type { OlderPage, StreamEvent } from '../shared/protocol.ts';
import type { EntriesPage, PartialBlock, PermissionRequest, SessionEvent, Summary } from '../shared/wire.ts';

export interface SessionStreamOptions {
  compress?: boolean;
  /** Where saved copies come from and go. */
  cache?: LocalCache;
  /** The server id (the cache's folder). */
  server?: string;
  /** Every summary the stream receives (the network process keeps the session list current with it). */
  onSummary?: (s: Summary) => void;
}

export class SessionStream {
  readonly session: string;
  readonly state = new TranscriptState();
  private ctl: AbortController | undefined;
  /** Aborts the current attempt only (a language switch reconnects now). */
  private attempt: AbortController | undefined;
  private wake: AbortController | undefined;
  private started = false;
  private scanning?: { epoch: number; promise: Promise<void> };

  private readonly api: ApiClient;
  private readonly tail: number;
  private emit?: (ev: StreamEvent) => void;
  private link?: Extract<StreamEvent, { type: 'link' }>;
  private summary?: Summary;
  private partial: PartialBlock | null = null;
  private permissions: PermissionRequest[] = [];
  private readonly opts: SessionStreamOptions;

  constructor(api: ApiClient, session: string, tail: number, emit: ((ev: StreamEvent) => void) | undefined, opts: SessionStreamOptions = {}) {
    this.api = api;
    this.session = session;
    this.tail = tail;
    this.emit = emit;
    this.opts = opts;
  }

  /** Starts the stream. The in-memory saved copy, if any, is emitted before this returns. */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.ctl = new AbortController();
    const { cache, server } = this.opts;
    if (cache && server) {
      const t = cache.memoryTranscript(server, this.session);
      if (t) this.showSaved(t);
    }
    void this.run(this.ctl.signal);
  }

  /** Keep the subscription, but never post into a closed renderer subscription. */
  background(): void {
    this.emit = undefined;
    this.state.epoch++; // invalidate outstanding page and reference reads
  }

  /** Replay one coherent tail to the new view without reconnecting. */
  foreground(emit: (ev: StreamEvent) => void, limit: number, latest?: Summary): void {
    this.emit = emit;
    if (this.link) emit(this.link);
    const state = this.state;
    if (!state.gen && !state.entries.length) return;
    // An in-flight delta can refer to an older anchor in the saved copy.
    if (state.gen) state.resumeTail(limit);
    const rows = { hasMore: state.hasMore, entriesJson: JSON.stringify(state.entries), count: state.entries.length };
    if (state.gen && this.summary) {
      emit({ type: 'snapshot', gen: state.gen, ...rows, session: latest ?? this.summary, partial: this.partial, permissions: this.permissions });
    } else {
      emit({ type: 'cached', ...rows });
    }
  }

  private status(ev: Extract<StreamEvent, { type: 'link' }>): void {
    this.link = ev;
    this.emit?.(ev);
  }

  /** Stops it; the transcript is written to the cache now (unless `save` is false). */
  stop(save = true): void {
    this.ctl?.abort();
    this.ctl = undefined;
    if (save) this.save(true);
  }

  /** Queues the transcript's write (the caller flushes the cache right after). */
  persist(): void {
    this.save();
  }

  /** Drops the current connection and connects again at once (resuming by gen and since). */
  restart(): void {
    this.attempt?.abort();
    this.wake?.abort();
  }

  private showSaved(t: Parameters<TranscriptState['showSaved']>[0]): void {
    if (!this.state.showSaved(t)) return;
    this.emit?.({ type: 'cached', hasMore: t.hasMore, entriesJson: JSON.stringify(t.entries), count: t.entries.length });
  }

  private save(flush = false): void {
    const { cache, server } = this.opts;
    if (!cache || !server || !this.state.gen) return;
    cache.store(server, this.session, this.state, flush);
  }

  private async run(signal: AbortSignal): Promise<void> {
    const { cache, server } = this.opts;
    if (cache && server && !this.state.entries.length) {
      const t = await cache.transcript(server, this.session);
      if (signal.aborted) return;
      if (t) this.showSaved(t);
    }
    const backoff = new Backoff(10);
    while (!signal.aborted) {
      const attempt = new AbortController();
      this.attempt = attempt;
      const onAbort = () => attempt.abort();
      signal.addEventListener('abort', onAbort, { once: true });
      let linked = false;
      try {
        await this.api.stream(`/sessions/${encodeURIComponent(this.session)}/events`, this.state.query(this.tail, this.opts.compress !== false), attempt.signal, (m) => {
          if (signal.aborted || attempt.signal.aborted) return;
          if (!linked) {
            linked = true;
            this.status({ type: 'link', connected: true });
          }
          backoff.reset();
          this.handle(m.data);
        });
      } catch (err) {
        if (signal.aborted) return;
        if (!attempt.signal.aborted) {
          const e = err instanceof ApiError ? err : new ApiError(String(err), 0, true);
          this.status({ type: 'link', connected: false, error: e.message, apiError: !e.network, notFound: e.status === 404 });
          if (e.status === 404) return;
        }
      } finally {
        signal.removeEventListener('abort', onAbort);
      }
      if (signal.aborted) return;
      if (attempt.signal.aborted) {
        // Restarted on purpose: connect again now.
        backoff.reset();
        continue;
      }
      const wake = new AbortController();
      this.wake = wake;
      const onStop = () => wake.abort();
      signal.addEventListener('abort', onStop, { once: true });
      await sleep(backoff.next(), wake.signal);
      signal.removeEventListener('abort', onStop);
    }
  }

  handle(data: string): void {
    let ev: SessionEvent;
    try {
      ev = JSON.parse(data) as SessionEvent;
    } catch {
      return;
    }
    // Partial text and approval cards are not transcript entries. Keep their
    // latest values so returning to a running turn needs no new server event.
    switch (ev.type) {
      case 'snapshot':
      case 'delta':
        this.summary = ev.session;
        this.partial = ev.partial;
        this.permissions = ev.permissions;
        break;
      case 'session': this.summary = ev.session; break;
      case 'partial': this.partial = ev.partial; break;
      case 'permissions': this.permissions = ev.permissions; break;
      case 'permission':
        if (!this.permissions.some(p => p.id === ev.permission.id)) this.permissions = [...this.permissions, ev.permission];
        break;
      case 'permission_resolved': this.permissions = this.permissions.filter(p => p.id !== ev.id); break;
    }
    switch (ev.type) {
      case 'snapshot':
        this.state.snapshot(ev);
        this.opts.onSummary?.(ev.session);
        this.emit?.({
          type: 'snapshot', gen: ev.gen, hasMore: ev.hasMore, session: ev.session, partial: ev.partial,
          permissions: ev.permissions, entriesJson: JSON.stringify(ev.entries), count: ev.entries.length,
        });
        this.save();
        break;
      case 'delta': {
        const r = this.state.delta(ev);
        this.opts.onSummary?.(ev.session);
        this.emit?.({
          type: 'delta', gen: ev.gen, anchor: ev.anchor, session: ev.session, partial: ev.partial, permissions: ev.permissions,
          mode: r.mode, hasMore: r.mode === 'replace' ? r.hasMore : this.state.hasMore, entriesJson: JSON.stringify(r.entries), count: r.entries.length,
        });
        this.save();
        break;
      }
      case 'entries': {
        const fresh = this.state.append(ev.gen, ev.entries);
        if (!fresh) return;
        this.emit?.({ type: 'entries', gen: ev.gen, entriesJson: JSON.stringify(fresh), count: fresh.length });
        this.save();
        break;
      }
      case 'session':
        this.opts.onSummary?.(ev.session);
        this.emit?.(ev);
        break;
      default:
        this.emit?.(ev);
    }
  }

  /**
   * The page before the oldest loaded entry: by seq, or by uuid while the
   * oldest entries came from a saved copy of another generation. A page of
   * another generation is ignored.
   */
  async older(limit: number): Promise<OlderPage> {
    const q = this.state.pageQuery(limit);
    if (!q) return { hasMore: false, entriesJson: '[]', count: 0 };
    const epoch = this.state.epoch;
    const page = await this.api.get<EntriesPage>(`/sessions/${encodeURIComponent(this.session)}/entries`, q);
    const r = epoch === this.state.epoch ? this.state.page(page) : null;
    if (!r) return { hasMore: this.state.hasMore, entriesJson: '[]', count: 0, ignored: true };
    this.save();
    return { hasMore: r.hasMore, entriesJson: JSON.stringify(r.entries), count: r.entries.length, gen: page.gen };
  }

  /**
   * Scans the history before the loaded rows for GitHub references (one scan
   * at a time; a second call joins it). The history is saved with the
   * transcript after each page, and views hear `references`.
   */
  scanReferences(): Promise<void> {
    // A parked stream can be reopened before its last page returns. That
    // scan belongs to the old view and will drop the page on its epoch check.
    const epoch = this.state.epoch;
    if (this.scanning?.epoch === epoch) return this.scanning.promise;
    const path = `/sessions/${encodeURIComponent(this.session)}/entries`;
    const p = this.state
      .scanHistory(
        (uuid) => this.api.get<EntriesPage>(path, { beforeUuid: uuid, limit: 300 }),
        () => {
          this.save();
          this.emit?.({ type: 'references' });
        },
        () => !!this.ctl,
      )
      .finally(() => {
        if (this.scanning?.promise === p) this.scanning = undefined;
      });
    this.scanning = { epoch, promise: p };
    return p;
  }
}
