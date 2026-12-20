// One session's event stream (GET /sessions/{id}/events). The first
// connection asks for a snapshot of the latest `tail` entries; reconnects
// resume the same log with since/gen, so only what was missed is sent (the
// server answers with a fresh snapshot when its log was rebuilt meanwhile).
// Transcript entries are passed on as JSON text, never handed to the
// renderer as objects (see shared/protocol.ts).

import { ApiError, Backoff, type ApiClient } from './api.ts';
import type { StreamEvent } from '../shared/protocol.ts';
import type { SessionEvent } from '../shared/wire.ts';

export class SessionStream {
  private ctl: AbortController | undefined;
  private gen = '';
  private lastSeq = 0;

  private readonly api: ApiClient;
  readonly session: string;
  private readonly tail: number;
  private readonly emit: (ev: StreamEvent) => void;
  private readonly opts: { compress?: boolean };

  constructor(api: ApiClient, session: string, tail: number, emit: (ev: StreamEvent) => void, opts: { compress?: boolean } = {}) {
    this.api = api;
    this.session = session;
    this.tail = tail;
    this.emit = emit;
    this.opts = opts;
  }

  start(): void {
    if (this.ctl) return;
    this.ctl = new AbortController();
    void this.run(this.ctl.signal);
  }

  stop(): void {
    this.ctl?.abort();
    this.ctl = undefined;
  }

  private async run(signal: AbortSignal): Promise<void> {
    const backoff = new Backoff(10);
    while (!signal.aborted) {
      const query: Record<string, string | number | undefined> = this.gen
        ? { gen: this.gen, since: this.lastSeq }
        : { tail: this.tail };
      if (this.opts.compress !== false) query.compress = 'gzip';
      try {
        await this.api.stream(
          `/sessions/${encodeURIComponent(this.session)}/events`,
          query,
          signal,
          (m) => this.handle(m.data),
          () => {
            backoff.reset();
            this.emit({ type: 'link', connected: true });
          },
        );
      } catch (err) {
        if (signal.aborted) return;
        const status = err instanceof ApiError ? err.status : 0;
        this.emit({ type: 'link', connected: false, error: (err as Error).message, notFound: status === 404 });
        if (status === 404) return;
      }
      if (signal.aborted) return;
      await sleep(backoff.next(), signal);
    }
  }

  private handle(data: string): void {
    let ev: SessionEvent;
    try {
      ev = JSON.parse(data) as SessionEvent;
    } catch {
      return;
    }
    switch (ev.type) {
      case 'snapshot':
        this.gen = ev.gen;
        this.lastSeq = ev.entries.length ? ev.entries[ev.entries.length - 1].seq : 0;
        this.emit({
          type: 'snapshot', gen: ev.gen, hasMore: ev.hasMore, session: ev.session, partial: ev.partial,
          permissions: ev.permissions, entriesJson: JSON.stringify(ev.entries), count: ev.entries.length,
        });
        break;
      case 'delta':
        this.gen = ev.gen;
        this.lastSeq = ev.entries.length ? ev.entries[ev.entries.length - 1].seq : ev.anchorSeq;
        this.emit({
          type: 'delta', gen: ev.gen, anchor: ev.anchor, session: ev.session, partial: ev.partial,
          permissions: ev.permissions, entriesJson: JSON.stringify(ev.entries), count: ev.entries.length,
        });
        break;
      case 'entries': {
        if (ev.gen !== this.gen) return;
        const fresh = ev.entries.filter((e) => e.seq > this.lastSeq);
        if (!fresh.length) return;
        this.lastSeq = fresh[fresh.length - 1].seq;
        this.emit({ type: 'entries', gen: ev.gen, entriesJson: JSON.stringify(fresh), count: fresh.length });
        break;
      }
      default:
        this.emit(ev);
    }
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((r) => {
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal.removeEventListener('abort', done);
      r();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}
