// Where a transcript's rows come from. A live session (state/session.ts
// SessionController) pages older history; a read-only source (a subagent's
// conversation, a saved copy) has a fixed list of entries and no paging.
// Both feed the shared transcript worker, which keeps each view's items and
// answers find.

import { onLanguage, translations } from '../../shared/i18n.ts';
import type { FindOptions } from './items.ts';
import type { Pager, Transcript } from './transcript.ts';
import type { FromWorker, ToWorker } from './worker-protocol.ts';

/** What the transcript's find bar and jumps need from the rows' source (Swift TranscriptSource). */
export interface TranscriptSource extends Pager {
  /** Ids of the loaded rows containing `query`, newest first. */
  find(query: string, options: FindOptions): Promise<string[]>;
}

// ---- the shared worker ------------------------------------------------------------------

let worker: Worker | null = null;
const handlers = new Map<number, (m: FromWorker) => void>();
let nextView = 1;
let nextReq = 1;
const finds = new Map<number, (ids: string[]) => void>();

function transcriptWorker(): Worker {
  if (!worker) {
    worker = new Worker('./worker.js');
    worker.onmessage = (e: MessageEvent<FromWorker>) => {
      const m = e.data;
      if (m.type === 'found') {
        finds.get(m.req)?.(m.ids);
        finds.delete(m.req);
        return;
      }
      handlers.get(m.view)?.(m);
    };
    // The worker words rows (tool titles, labels) in the UI language too.
    const w = worker;
    const lang = () => w.postMessage({ type: 'lang', table: translations() } satisfies ToWorker);
    if (translations()) lang();
    onLanguage(lang);
  }
  return worker;
}

/** A view in the worker: its own item model. */
export function openWorkerView(handler: (m: FromWorker) => void): number {
  const view = nextView++;
  handlers.set(view, handler);
  return view;
}

export function closeWorkerView(view: number): void {
  handlers.delete(view);
  postToWorker({ type: 'close', view });
}

export function postToWorker(m: ToWorker): void {
  transcriptWorker().postMessage(m);
}

/** Find in a view's loaded rows. */
export function findInWorker(view: number, query: string, options: FindOptions): Promise<string[]> {
  if (!query) return Promise.resolve([]);
  const req = nextReq++;
  return new Promise((res) => {
    finds.set(req, res);
    postToWorker({ type: 'find', view, req, query, options });
  });
}

// ---- a read-only source -------------------------------------------------------------------

/**
 * A fixed list of entries shown read-only, without paging (a subagent's
 * conversation). `entriesJson` is the JSON text of the entries, as the
 * network process forwards it.
 */
export class EntriesSource implements TranscriptSource {
  readonly hasMore = false;
  readonly loadingOlder = false;
  private readonly view: number;
  private closed = false;
  private readonly transcript: Transcript;

  constructor(transcript: Transcript, entriesJson: string, ctx: { cwd?: string; home?: string; agy?: boolean } = {}) {
    this.transcript = transcript;
    this.view = openWorkerView((m) => {
      if (this.closed) return;
      if (m.type === 'ops') this.transcript.apply(m.ops, m.buf);
    });
    transcript.clear();
    transcript.cwd = ctx.cwd;
    transcript.home = ctx.home;
    transcript.pager = this;
    postToWorker({ type: 'open', view: this.view, agy: ctx.agy, colWidth: transcript.colWidth, cwd: ctx.cwd, home: ctx.home });
    postToWorker({ type: 'snapshot', view: this.view, json: entriesJson, hasMore: false });
    transcript.setLoaded(true);
  }

  /** New entries at the end (a subagent still running). */
  append(entriesJson: string): void {
    postToWorker({ type: 'entries', view: this.view, json: entriesJson });
  }

  /** Every row anew (a subagent's conversation read again). */
  replace(entriesJson: string): void {
    postToWorker({ type: 'snapshot', view: this.view, json: entriesJson, hasMore: false });
  }

  async loadOlder(): Promise<void> {}

  find(query: string, options: FindOptions): Promise<string[]> {
    return findInWorker(this.view, query, options);
  }

  close(): void {
    this.closed = true;
    closeWorkerView(this.view);
    if (this.transcript.pager === this) this.transcript.pager = null;
  }
}
