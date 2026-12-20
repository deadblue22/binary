// Live view of one session (the Swift client's SessionController): its
// event stream, summary, pending permission requests, the streaming block,
// and the actions (send, interrupt, stop, answer a request). Transcript
// entries go from the network process to the worker as JSON text; the
// worker's rows go to the Transcript view.

import { signal } from '@preact/signals';
import type { StreamEvent } from '../../shared/protocol.ts';
import type { Decision, PartialBlock, PermissionRequest, Summary } from '../../shared/wire.ts';
import { tr } from '../../shared/i18n.ts';
import type { Transcript } from '../transcript/transcript.ts';
import type { FromWorker, ToWorker } from '../transcript/worker-protocol.ts';
import { isBusy, status } from '../ui/status.ts';
import { NetError } from './net-client.ts';
import { net, summaryOf, upsertSummary } from './servers.ts';

/** Entries the first snapshot asks for (Swift: TranscriptWindow.initial). */
export const INITIAL_TAIL = 60;
export const PAGE = 300;

let worker: Worker | null = null;
const views = new Map<number, SessionController>();
let nextView = 1;

function transcriptWorker(): Worker {
  if (!worker) {
    worker = new Worker('./worker.js');
    worker.onmessage = (e: MessageEvent<FromWorker>) => views.get(e.data.view)?.fromWorker(e.data);
  }
  return worker;
}

export type SendOutcome = { ok: true; queued?: string } | { ok: false; error: string };

export class SessionController {
  readonly server: string;
  readonly id: string;
  readonly summary = signal<Summary | undefined>(undefined);
  readonly permissions = signal<PermissionRequest[]>([]);
  readonly partial = signal<PartialBlock | null>(null);
  readonly notice = signal<string | null>(null);
  readonly connected = signal(false);
  readonly loaded = signal(false);
  readonly loadingOlder = signal(false);

  private readonly view = nextView++;
  private sub = 0;
  private gen = '';
  private firstSeq = 0;
  private hasMore = false;
  private inflight = 0;
  private endStreamWhenIdle = false;
  private closed = false;
  private tr: Transcript;

  constructor(server: string, id: string, transcript: Transcript, ctx: { home?: string } = {}) {
    this.server = server;
    this.id = id;
    this.tr = transcript;
    this.summary.value = summaryOf(server, id);
    views.set(this.view, this);
    this.post({ type: 'open', view: this.view, colWidth: transcript.colWidth, cwd: this.summary.value?.cwd, home: ctx.home });
    transcript.clear();
    transcript.onNearTop = () => void this.loadOlder();
    this.updateBusy();
  }

  async open(): Promise<void> {
    try {
      this.sub = await net.call.openSession(this.server, this.id, INITIAL_TAIL);
    } catch (err) {
      this.notice.value = (err as Error).message;
      return;
    }
    if (this.closed) {
      void net.call.closeSession(this.sub);
      return;
    }
    net.onStream(this.sub, (ev) => this.handle(ev));
  }

  close(): void {
    this.closed = true;
    if (this.sub) {
      net.offStream(this.sub);
      void net.call.closeSession(this.sub);
    }
    this.post({ type: 'close', view: this.view });
    views.delete(this.view);
    if (this.tr.onNearTop) this.tr.onNearTop = null;
  }

  private post(m: ToWorker): void {
    if (m.type === 'snapshot' || m.type === 'entries' || m.type === 'page') this.inflight++;
    transcriptWorker().postMessage(m);
  }

  /** Rows from the worker. */
  fromWorker(m: FromWorker): void {
    if (this.closed) return;
    if (m.type === 'ops') {
      this.inflight = Math.max(0, this.inflight - 1);
      this.firstSeq = m.firstSeq;
      this.tr.apply(m.ops, m.buf);
      if (!this.inflight && this.endStreamWhenIdle) {
        this.endStreamWhenIdle = false;
        if (!this.partial.value) this.tr.endStream();
      }
      this.loaded.value = true;
    } else if (m.type === 'error') {
      this.notice.value = m.message;
    }
  }

  private setSummary(s: Summary): void {
    this.summary.value = s;
    upsertSummary(this.server, s);
    this.updateBusy();
  }

  private updateBusy(): void {
    const s = this.summary.value;
    this.tr.setBusy(!!s && isBusy(status(s)));
  }

  private setPartial(p: PartialBlock | null): void {
    this.partial.value = p;
    if (p) {
      this.endStreamWhenIdle = false;
      this.tr.stream(p.type, p.text ?? '', p.name, p.messageId);
    } else if (this.inflight) {
      // The block's final entry is still in the worker: keep showing the
      // stream until its row arrives, so the text never blinks out.
      this.endStreamWhenIdle = true;
    } else this.tr.endStream();
  }

  private handle(ev: StreamEvent): void {
    switch (ev.type) {
      case 'link':
        this.connected.value = ev.connected;
        if (ev.notFound) this.notice.value = tr('Session not found');
        break;
      case 'snapshot':
        this.gen = ev.gen;
        this.hasMore = ev.hasMore;
        this.post({ type: 'snapshot', view: this.view, json: ev.entriesJson, hasMore: ev.hasMore });
        this.permissions.value = ev.permissions;
        this.setSummary(ev.session);
        this.setPartial(ev.partial);
        break;
      case 'delta':
        // Only sent when the client names cached entries (`after`), which this client does not do yet.
        this.gen = ev.gen;
        this.post({ type: 'entries', view: this.view, json: ev.entriesJson });
        this.permissions.value = ev.permissions;
        this.setSummary(ev.session);
        this.setPartial(ev.partial);
        break;
      case 'entries':
        if (ev.gen !== this.gen) return;
        this.post({ type: 'entries', view: this.view, json: ev.entriesJson });
        break;
      case 'partial':
        this.setPartial(ev.partial);
        break;
      case 'session':
        this.setSummary(ev.session);
        break;
      case 'permission':
        if (!this.permissions.value.some((p) => p.id === ev.permission.id)) this.permissions.value = [...this.permissions.value, ev.permission];
        break;
      case 'permissions':
        this.permissions.value = ev.permissions;
        break;
      case 'permission_resolved':
        this.permissions.value = this.permissions.value.filter((p) => p.id !== ev.id);
        break;
      case 'notice':
        this.notice.value = ev.text;
        break;
    }
  }

  /** The next page of history (called when the view nears the top). */
  async loadOlder(): Promise<void> {
    if (!this.hasMore || this.loadingOlder.value || !this.firstSeq || this.closed) return;
    this.loadingOlder.value = true;
    try {
      const page = await net.call.entriesPage(this.server, this.id, this.firstSeq, PAGE);
      if (this.closed || page.gen !== this.gen) return;
      this.hasMore = page.count ? page.hasMore : false;
      this.post({ type: 'page', view: this.view, json: page.entriesJson, hasMore: this.hasMore });
    } catch (err) {
      this.notice.value = (err as Error).message;
    } finally {
      this.loadingOlder.value = false;
    }
  }

  async send(text: string): Promise<SendOutcome> {
    try {
      const r = await net.call.send(this.server, this.id, text);
      return { ok: true, queued: r.queued };
    } catch (err) {
      const msg = (err as Error).message;
      this.notice.value = msg;
      return { ok: false, error: msg };
    }
  }

  async interrupt(): Promise<void> {
    await this.act(() => net.call.interrupt(this.server, this.id));
  }

  async stop(): Promise<void> {
    await this.act(() => net.call.stop(this.server, this.id));
  }

  async respond(req: PermissionRequest, d: Decision): Promise<void> {
    await this.act(async () => {
      await net.call.respond(this.server, this.id, req.id, d);
      this.permissions.value = this.permissions.value.filter((p) => p.id !== req.id);
    });
  }

  private async act(f: () => Promise<unknown>): Promise<void> {
    try {
      await f();
    } catch (err) {
      this.notice.value = err instanceof NetError ? err.message : String(err);
    }
  }
}
