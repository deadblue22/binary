// Live view of one session (the Swift client's SessionController): its
// event stream, summary, pending permission requests, the streaming block,
// optimistic outgoing messages, and the actions (send, interrupt, stop,
// answer a request, load older pages). The network process tracks the
// transcript itself (gen, lastSeq, the saved copy, paging; src/net/
// transcript-state.ts) and sends entries as JSON text, which goes to the
// worker unparsed; the worker's rows go to the Transcript view.
//
// Opening shows the saved copy first (the network process's memory copy
// arrives before the server is asked, else the disk copy), marked
// `refreshing` until the server answers with a snapshot or delta.

import { signal } from '@preact/signals';
import { imageUrl, type StreamEvent } from '../../shared/protocol.ts';
import type { Decision, PartialBlock, PermissionRequest, Summary, WireImage } from '../../shared/wire.ts';
import { onLanguage, tr, translations } from '../../shared/i18n.ts';
import type { Transcript } from '../transcript/transcript.ts';
import type { FromWorker, ToWorker } from '../transcript/worker-protocol.ts';
import { isBusy, isUnseen, status } from '../ui/status.ts';
import { NetError } from './net-client.ts';
import { checkFolder, markFolderMissing, markSeen, net, summaryOf, upsertSummary, watchSummary } from './servers.ts';

/** Entries the first snapshot asks for (Swift: TranscriptWindow.initial). */
export const INITIAL_TAIL = 60;
export const PAGE = 300;
/** A session shown with the app in front is marked seen after this pause (a running turn changes it every few seconds). */
export const SEEN_DELAY = 1500;

let worker: Worker | null = null;
const views = new Map<number, SessionController>();
let nextView = 1;
let nextOutgoing = 1;

function transcriptWorker(): Worker {
  if (!worker) {
    const w = new Worker('./worker.js');
    worker = w;
    w.onmessage = (e: MessageEvent<FromWorker>) => views.get(e.data.view)?.fromWorker(e.data);
    // The worker words rows (tool titles, labels) in the UI language too.
    const lang = () => w.postMessage({ type: 'lang', table: translations() } satisfies ToWorker);
    if (translations()) lang();
    onLanguage(lang);
  }
  return worker;
}

/** The app is in front (its window has focus): what marking seen waits for. */
export const appActive = signal(typeof document !== 'undefined' && document.hasFocus());
if (typeof window !== 'undefined') {
  window.addEventListener('focus', () => (appActive.value = true));
  window.addEventListener('blur', () => (appActive.value = false));
}

const COULD_NOT_LOAD = 'Could not load history. Check the agent on this server.';

export type SendOutcome = { ok: true; queued?: string } | { ok: false; error: string };

/** A message shown in the transcript from the moment it is sent until the server's copy arrives. */
export interface Outgoing {
  id: string;
  text: string;
  /** The server took it. */
  sent: boolean;
}

export class SessionController {
  readonly server: string;
  readonly id: string;
  readonly summary = signal<Summary | undefined>(undefined);
  readonly permissions = signal<PermissionRequest[]>([]);
  readonly partial = signal<PartialBlock | null>(null);
  readonly notice = signal<string | null>(null);
  /** The live stream is up (the header shows a warning while it is not, once something is shown). */
  readonly connected = signal(false);
  /** Something is shown: the saved copy, or the server's answer. */
  readonly loaded = signal(false);
  /** Showing the saved copy while the server's answer is on its way. */
  readonly refreshing = signal(false);
  readonly loadingOlder = signal(false);
  /** Older entries exist before the oldest row shown. */
  readonly hasMore = signal(false);
  readonly outgoing = signal<Outgoing[]>([]);

  private readonly view = nextView++;
  private sub = 0;
  private gen = '';
  private inflight = 0;
  private endStreamWhenIdle = false;
  private closed = false;
  private folderChecked = false;
  private seenKey = '';
  private seenTimer: ReturnType<typeof setTimeout> | undefined;
  private unwatch: () => void;
  private stopSeen: () => void;
  private tr: Transcript;

  constructor(server: string, id: string, transcript: Transcript, ctx: { home?: string } = {}) {
    this.server = server;
    this.id = id;
    this.tr = transcript;
    this.summary.value = summaryOf(server, id);
    views.set(this.view, this);
    this.post({ type: 'open', view: this.view, colWidth: transcript.colWidth, cwd: this.summary.value?.cwd, home: ctx.home });
    transcript.clear();
    transcript.imageUrl = (key) => imageUrl(server, id, key);
    transcript.onNearTop = () => void this.loadOlder();
    // The sidebar's copy changes too (global events, marking seen).
    this.unwatch = watchSummary(server, id, (s) => {
      if (this.closed || this.summary.peek() === s) return;
      this.summary.value = s;
      this.updateBusy();
      this.updateSeen();
    });
    this.stopSeen = appActive.subscribe(() => this.updateSeen());
    this.updateBusy();
    this.checkFolderOnce();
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
    this.unwatch();
    this.stopSeen();
    clearTimeout(this.seenTimer);
    if (this.tr.onNearTop) this.tr.onNearTop = null;
    this.tr.imageUrl = null;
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
      this.tr.apply(m.ops, m.buf);
      if (m.settled) this.settled(m.settled);
      if (!this.inflight && this.endStreamWhenIdle) {
        this.endStreamWhenIdle = false;
        if (!this.partial.value) this.tr.endStream();
      }
      this.loaded.value = true;
    } else if (m.type === 'settled') {
      this.settled(m.ids);
    } else if (m.type === 'error') {
      this.notice.value = m.message;
    }
  }

  private settled(ids: string[]): void {
    const gone = new Set(ids);
    this.setOutgoing(this.outgoing.value.filter((o) => !gone.has(o.id)));
  }

  private setOutgoing(list: Outgoing[]): void {
    this.outgoing.value = list;
    this.tr.setOutgoing(list);
  }

  private setSummary(s: Summary): void {
    this.summary.value = s;
    upsertSummary(this.server, s);
    this.updateBusy();
    this.updateSeen();
    this.checkFolderOnce();
  }

  private updateBusy(): void {
    const s = this.summary.value;
    this.tr.setBusy(!!s && isBusy(status(s)));
  }

  /** While shown with the app in front, tells the server the user has seen it: on opening and after each change. */
  private updateSeen(): void {
    const s = this.summary.peek();
    const active = appActive.peek();
    const key = `${s?.updatedAt}|${s?.seenAt}|${active}`;
    if (key === this.seenKey || this.closed) return;
    this.seenKey = key;
    clearTimeout(this.seenTimer);
    if (!active || !s || !isUnseen(s)) return;
    this.seenTimer = setTimeout(() => {
      if (!this.closed) void markSeen(this.server, this.id);
    }, SEEN_DELAY);
  }

  private checkFolderOnce(): void {
    const s = this.summary.peek();
    if (this.folderChecked || !s) return;
    this.folderChecked = true;
    void checkFolder(this.server, s);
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

  /** Stream events (exported for tests). */
  handle(ev: StreamEvent): void {
    switch (ev.type) {
      case 'link':
        if (ev.connected) {
          this.connected.value = true;
          break;
        }
        if (this.summary.peek()?.agent && !this.loaded.peek() && ev.apiError) {
          this.loaded.value = true;
          this.notice.value = tr(COULD_NOT_LOAD);
        }
        if (ev.notFound) {
          this.notice.value = tr('Session not found');
          break;
        }
        this.connected.value = false;
        break;
      case 'cached':
        this.hasMore.value = ev.hasMore;
        this.post({ type: 'snapshot', view: this.view, json: ev.entriesJson, hasMore: ev.hasMore });
        this.refreshing.value = true;
        this.loaded.value = true;
        break;
      case 'snapshot':
        if (this.notice.peek() === tr(COULD_NOT_LOAD)) this.notice.value = null;
        this.gen = ev.gen;
        this.hasMore.value = ev.hasMore;
        this.post({ type: 'snapshot', view: this.view, json: ev.entriesJson, hasMore: ev.hasMore });
        this.permissions.value = ev.permissions;
        this.setSummary(ev.session);
        this.setPartial(ev.partial);
        this.refreshing.value = false;
        break;
      case 'delta':
        this.gen = ev.gen;
        this.hasMore.value = ev.hasMore;
        if (ev.mode === 'replace') this.post({ type: 'snapshot', view: this.view, json: ev.entriesJson, hasMore: ev.hasMore });
        // Usually the saved copy was already up to date.
        else if (ev.count) this.post({ type: 'entries', view: this.view, json: ev.entriesJson });
        this.permissions.value = ev.permissions;
        this.setSummary(ev.session);
        this.setPartial(ev.partial);
        this.refreshing.value = false;
        this.loaded.value = true;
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
    if (!this.hasMore.peek() || this.loadingOlder.peek() || this.closed || !this.sub) return;
    this.loadingOlder.value = true;
    try {
      const page = await net.call.olderPage(this.sub, PAGE);
      if (this.closed || page.ignored) return;
      this.hasMore.value = page.hasMore;
      this.post({ type: 'page', view: this.view, json: page.entriesJson, hasMore: page.hasMore });
    } catch (err) {
      if (!this.closed) this.notice.value = (err as Error).message;
    } finally {
      this.loadingOlder.value = false;
    }
  }

  /**
   * Sends a message, shown in the transcript at once ("Sending…", then
   * "Sent") until the server's copy arrives. Documents show as "📎 name"
   * lines above the text, as the server's copy does. A queued or failed
   * message leaves the transcript (queued ones show in the queue).
   */
  async send(text: string, opts: { images?: WireImage[]; steer?: boolean; fileNames?: string[] } = {}): Promise<SendOutcome> {
    const shown = [...(opts.fileNames ?? []).map((n) => `📎 ${n}`), text.trim()].filter(Boolean).join('\n\n');
    const id = String(nextOutgoing++);
    this.post({ type: 'outgoing', view: this.view, id, text: shown });
    this.setOutgoing([...this.outgoing.value, { id, text: shown, sent: false }]);
    let queued: string | undefined;
    try {
      queued = (await net.call.send(this.server, this.id, text, { images: opts.images, steer: opts.steer })).queued;
    } catch (err) {
      this.drop(id);
      const msg = (err as Error).message;
      const st = err instanceof NetError ? err.status ?? 0 : 0;
      // 409: the server says this session can only be viewed here (SSH / missing folder).
      if (st > 0 && (st === 409 || /does not exist/i.test(msg) || msg.includes('ENOENT')) && !this.summary.peek()?.agent) markFolderMissing(this.server, this.id);
      this.notice.value = msg;
      return { ok: false, error: msg };
    }
    if (queued) {
      this.drop(id);
      return { ok: true, queued };
    }
    if (this.outgoing.value.some((o) => o.id === id)) {
      this.setOutgoing(this.outgoing.value.map((o) => (o.id === id ? { ...o, sent: true } : o)));
      this.post({ type: 'outgoingSent', view: this.view, id });
    }
    return { ok: true };
  }

  private drop(id: string): void {
    this.post({ type: 'outgoingDrop', view: this.view, id });
    if (this.outgoing.value.some((o) => o.id === id)) this.setOutgoing(this.outgoing.value.filter((o) => o.id !== id));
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
