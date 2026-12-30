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

import { computed, signal, type ReadonlySignal } from '@preact/signals';
import { initialTail, imageUrl, type StreamEvent } from '../../shared/protocol.ts';
import type { Decision, McpResponse, PartialBlock, PermissionRequest, SettingsUpdate, SlashCommand, Summary, WireImage } from '../../shared/wire.ts';
import { tr } from '../../shared/i18n.ts';
import { withoutBoardHint, type FindOptions } from '../transcript/items.ts';
import { closeWorkerView, findInWorker, openWorkerView, postToWorker, type TranscriptSource } from '../transcript/source.ts';
import type { PendingImage } from '../composer/attachments.ts';
import type { Transcript } from '../transcript/transcript.ts';
import type { FromWorker, ToWorker } from '../transcript/worker-protocol.ts';
import { isBusy, isUnseen, stateLabel, status } from '../ui/status.ts';
import { NetError } from './net-client.ts';
import { clearFolderMissing, checkFolder, isViewOnly, markFolderMissing, markSeen, net, servers, summaryOf, upsertSummary, watchSummary } from './servers.ts';
import { canForkSession, levelsFor, provider, scoped, type ScopedInfo } from '../composer/format.ts';
import { SettingSteps } from '../composer/steps.ts';

export const PAGE = 300;
/** A session shown with the app in front is marked seen after this pause (a running turn changes it every few seconds). */
export const SEEN_DELAY = 1500;

let nextOutgoing = 1;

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
  /** Thumbnails plus the upload bytes for the viewer until the server copy arrives. */
  images?: PendingImage[];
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
  /** A fork is being made (the title menu's and the handoff bar's Continue in a fork). */
  readonly forking = signal(false);
  /** The server's info, scoped to this session's agent (ServerInfo.scoped). */
  readonly info: ReadonlySignal<ScopedInfo>;
  /** The effort levels the current model offers; none: no effort button. */
  readonly effortLevels: ReadonlySignal<string[]>;
  /** Pending effort and model steps (⌘[ / ⌘], ⌘↑ / ⌘↓, the slider). */
  readonly steps: SettingSteps;
  /** Bumped when rows arrive or more GitHub references are known (the inspector's references list asks again; renderer/github/). */
  readonly rowsVersion = signal(0);

  private readonly view: number;
  private sub = 0;
  private gen = '';
  private inflight = 0;
  /** Resolved when the worker has answered every batch posted so far. */
  private drained: (() => void)[] = [];
  private endStreamWhenIdle = false;
  private closed = false;
  private folderChecked = false;
  private seenKey = '';
  private seenTimer: ReturnType<typeof setTimeout> | undefined;
  private unwatch: () => void;
  private stopSeen: () => void;
  private stopReading?: () => void;
  private tr: Transcript;

  constructor(server: string, id: string, transcript: Transcript, ctx: { home?: string } = {}) {
    this.server = server;
    this.id = id;
    this.tr = transcript;
    this.summary.value = summaryOf(server, id);
    this.info = computed(() => {
      const s = this.summary.value;
      return scoped(servers.value.find((x) => x.view.id === server)?.info, provider(s), s?.agentOptions);
    });
    this.effortLevels = computed(() => {
      const s = this.summary.value;
      return levelsFor(this.info.value, s?.model || s?.lastModel);
    });
    this.steps = new SettingSteps({
      effort: () => this.summary.value?.effort ?? '',
      appliedEffort: () => this.summary.value?.appliedEffort,
      model: () => this.summary.value?.model ?? '',
      levels: () => this.effortLevels.peek(),
      models: () => this.info.peek().models,
      lastModel: () => this.summary.peek()?.lastModel,
      apply: (u) => this.update(u),
    });
    this.view = openWorkerView((m) => this.fromWorker(m));
    this.post({ type: 'open', view: this.view, agy: id.startsWith('agy-'), colWidth: transcript.colWidth, cwd: this.summary.value?.cwd, home: ctx.home });
    transcript.clear();
    transcript.imageUrl = (key) => imageUrl(server, id, key);
    transcript.cwd = this.summary.value?.cwd;
    transcript.home = ctx.home;
    transcript.pager = this.source;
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

  /** The network process's stream of this session (0 until opened). */
  get stream(): number {
    return this.sub;
  }

  /** The server's generation of the transcript ('' until it answered). */
  get generation(): string {
    return this.gen;
  }

  /** What the transcript's find bar and jumps use: older pages, and find in the loaded rows (worker). */
  readonly source: TranscriptSource = (() => {
    const self = this;
    return {
      get hasMore() {
        return self.hasMore.peek();
      },
      get canPrefetch() {
        return self.connected.peek() && !self.refreshing.peek() && !self.closed;
      },
      get loadingOlder() {
        return self.loadingOlder.peek();
      },
      // Resolves once the page's rows are prepared (find and jumps look for them next).
      loadOlder: async () => {
        await self.loadOlder();
        await self.whenDrained();
      },
      find: (query: string, options: FindOptions) => findInWorker(self.view, query, options),
    };
  })();

  async open(): Promise<void> {
    try {
      this.sub = await net.call.openSession(this.server, this.id, initialTail(this.id));
    } catch (err) {
      this.loaded.value = true;
      this.notice.value = (err as Error).message;
      return;
    }
    if (this.closed) {
      this.releaseStream();
      return;
    }
    net.onStream(this.sub, (ev) => this.handle(ev));
  }

  private releaseStream(): void {
    const sub = this.sub;
    net.offStream(sub);
    // Events in flight can still enter the early-event buffer until the
    // network process acknowledges the close. Discard them with this view.
    void net.call.closeSession(sub).then(() => net.offStream(sub));
  }

  close(): void {
    this.closed = true;
    if (this.sub) this.releaseStream();
    closeWorkerView(this.view);
    this.unwatch();
    this.stopSeen();
    this.stopReading?.();
    clearTimeout(this.seenTimer);
    if (this.tr.onNearTop) this.tr.onNearTop = null;
    this.tr.imageUrl = null;
    if (this.tr.pager === this.source) this.tr.pager = null;
    for (const f of this.drained.splice(0)) f();
  }

  private post(m: ToWorker): void {
    if (this.closed) return;
    if (m.type === 'snapshot' || m.type === 'entries' || m.type === 'page') this.inflight++;
    postToWorker(m);
  }

  /** Waits until the worker has turned every posted batch into rows. */
  private whenDrained(): Promise<void> {
    if (!this.inflight || this.closed) return Promise.resolve();
    return new Promise((res) => this.drained.push(res));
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
      if (!this.inflight) for (const f of this.drained.splice(0)) f();
      this.tr.setLoaded(true);
      if (!this.loaded.peek() || this.refreshing.peek()) this.afterDraw();
      this.rowsVersion.value++;
    } else if (m.type === 'settled') {
      this.settled(m.ids);
    } else if (m.type === 'error') {
      this.loaded.value = true;
      this.refreshing.value = false;
      this.notice.value = m.message;
    }
  }

  /** Receiving JSON is not the same as having the new session on screen.
   * Keep the loading / sync hint until the worker's rows have been laid out. */
  private afterDraw(): void {
    const confirmed = !!this.gen && !this.inflight;
    void this.tr.settled().then(() => {
      if (this.closed) return;
      this.loaded.value = true;
      if (confirmed) this.refreshing.value = false;
      this.stopReading ??= this.readWhileVisible();
    });
  }

  /** Start only after a successful draw. Focus and inbox snapshots can arrive
   * in either order, independently of changes to the session's seenAt. */
  private readWhileVisible(): () => void {
    const inbox = computed(() => {
      if (!appActive.value) return;
      const source = servers.value.find(s => s.view.id === this.server);
      return source?.status.kind === 'online' ? source.unread : undefined;
    });
    return inbox.subscribe(unread => {
      const ids = unread?.filter(n => n.session === this.id).map(n => n.id);
      if (ids?.length) {
        // Keep the server authoritative. Retry on refocus or the next snapshot.
        void net.call.readNotifications(this.server, ids).catch(() => {});
      }
    });
  }

  private settled(ids: string[]): void {
    const gone = new Set(ids);
    this.setOutgoing(this.outgoing.value.filter((o) => !gone.has(o.id)));
  }

  private setOutgoing(list: Outgoing[]): void {
    // The pane is shared. A send can finish after another session owns it.
    if (this.closed) return;
    this.outgoing.value = list;
    this.tr.setOutgoing(list);
  }

  private setSummary(s: Summary): void {
    if (this.closed) return;
    this.summary.value = s;
    upsertSummary(this.server, s);
    this.updateBusy();
    this.updateSeen();
    this.checkFolderOnce();
  }

  /** Tool calls without a result spin while busy; the activity row says what runs (SessionController.activityText). */
  private updateBusy(): void {
    const s = this.summary.value;
    const busy = !!s && isBusy(status(s));
    this.tr.setBusy(busy, busy ? s!.activity || stateLabel(status(s!)) : null, !!s && status(s) === 'waiting');
    if (s) this.tr.cwd = s.cwd;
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
      const text = p.type === 'text' && this.id.startsWith('agy-') ? withoutBoardHint(p.text ?? '') : p.text ?? '';
      this.tr.stream(p.type, text, p.name, p.messageId, p.size);
    } else if (this.inflight) {
      // The block's final entry is still in the worker: keep showing the
      // stream until its row arrives, so the text never blinks out.
      this.endStreamWhenIdle = true;
    } else this.tr.endStream();
  }

  /** Stream events (exported for tests). */
  handle(ev: StreamEvent): void {
    if (this.closed) return;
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
          this.loaded.value = true;
          this.notice.value = tr('Session not found');
          break;
        }
        this.connected.value = false;
        break;
      case 'cached':
        this.hasMore.value = ev.hasMore;
        this.post({ type: 'snapshot', view: this.view, json: ev.entriesJson, hasMore: ev.hasMore, cached: true });
        this.refreshing.value = true;
        break;
      case 'snapshot':
        if (this.notice.peek() === tr(COULD_NOT_LOAD)) this.notice.value = null;
        this.gen = ev.gen;
        this.hasMore.value = ev.hasMore;
        this.post({ type: 'snapshot', view: this.view, json: ev.entriesJson, hasMore: ev.hasMore });
        this.permissions.value = ev.permissions;
        this.setSummary(ev.session);
        this.setPartial(ev.partial);
        break;
      case 'delta':
        this.gen = ev.gen;
        this.hasMore.value = ev.hasMore;
        if (ev.mode === 'replace') this.post({ type: 'snapshot', view: this.view, json: ev.entriesJson, hasMore: ev.hasMore });
        // Usually the saved copy was already up to date.
        else if (ev.count) this.post({ type: 'entries', view: this.view, json: ev.entriesJson, catchUp: true });
        this.permissions.value = ev.permissions;
        this.setSummary(ev.session);
        this.setPartial(ev.partial);
        if (!this.inflight) this.afterDraw();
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
      case 'references':
        this.rowsVersion.value++;
        break;
    }
  }

  /**
   * The next page of history (called when the view nears the top, and by
   * find and jumps, through `source`).
   */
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

  /** Also used for the first message already accepted by POST /sessions. */
  showOutgoing(message: Omit<Outgoing, 'id'>): string {
    const id = String(nextOutgoing++);
    this.post({ type: 'outgoing', view: this.view, id, text: message.text });
    this.setOutgoing([...this.outgoing.value, { ...message, id }]);
    if (message.sent) this.post({ type: 'outgoingSent', view: this.view, id });
    return id;
  }

  /**
   * Sends a message, shown in the transcript at once ("Sending…", then
   * "Sent") until the server's copy arrives. Documents show as "📎 name"
   * lines above the text, as the server's copy does. A queued or failed
   * message leaves the transcript (queued ones show in the queue).
   */
  async send(text: string, opts: { images?: WireImage[]; steer?: boolean; fileNames?: string[]; previews?: PendingImage[] } = {}): Promise<SendOutcome> {
    const shown = [...(opts.fileNames ?? []).map((n) => `📎 ${n}`), text.trim()].filter(Boolean).join('\n\n');
    const id = this.showOutgoing({ text: shown, sent: false, images: opts.previews });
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

  /**
   * Answers a permission request; the card goes on success, the notice says
   * why not. A 409 means the request is already settled (another client,
   * say the native app, answered it first, or the turn ended): the card goes
   * without an error, as `permission_resolved` would take it away. Returns
   * whether the card is gone.
   */
  async respond(req: PermissionRequest, d: Decision): Promise<boolean> {
    try {
      await net.call.respond(this.server, this.id, req.id, d);
    } catch (err) {
      if (!(err instanceof NetError && err.status === 409)) {
        this.notice.value = (err as Error).message;
        return false;
      }
    }
    this.permissions.value = this.permissions.value.filter((p) => p.id !== req.id);
    return true;
  }

  /** Takes a queued message back. False when it was already sent (404) or the call failed. */
  async cancelQueued(qid: string): Promise<boolean> {
    try {
      await net.call.cancelQueued(this.server, this.id, qid);
      return true;
    } catch (err) {
      this.notice.value = err instanceof NetError && err.status === 404 ? tr('That message was already sent.') : (err as Error).message;
      return false;
    }
  }

  readonly restoring = signal(false);

  async restore(mode: 'original' | 'main' | 'directory', cwd: string, target?: string): Promise<void> {
    if (this.restoring.peek()) return;
    this.restoring.value = true;
    this.notice.value = null;
    try {
      const s = await net.call.restore(this.server, this.id, { mode, cwd, target });
      clearFolderMissing(this.server, this.id);
      upsertSummary(this.server, s);
    } catch (err) {
      this.notice.value = err instanceof NetError && err.status === 404
        ? tr('Session unavailable or binaryd needs an update.') : (err as Error).message;
    } finally {
      this.restoring.value = false;
    }
  }

  /**
   * Forks the session (POST /sessions/{id}/fork), sending the message to the
   * copy, and leaves the original to whoever holds it. Returns the copy.
   */
  async fork(text = '', images: WireImage[] = []): Promise<Summary | null> {
    try {
      const s = await net.call.fork(this.server, this.id, { text: text || undefined, images: images.length ? images : undefined });
      upsertSummary(this.server, s);
      return s;
    } catch (err) {
      const st = err instanceof NetError ? err.status : 0;
      this.notice.value = st === 404 || st === 405 ? tr("This server can't fork sessions yet (it needs a newer binaryd).") : (err as Error).message;
      return null;
    }
  }

  /** Whether "Continue in a fork" is offered (SessionController.canFork). Reads signals. */
  canFork(): boolean {
    const s = this.summary.value;
    if (this.forking.value || !s) return false;
    return canForkSession(servers.value.find((x) => x.view.id === this.server)?.info, s, isViewOnly(this.server, s));
  }

  /** Continue in a fork: an empty copy, then `select` shows it. */
  async openFork(select: (session: string) => void): Promise<void> {
    if (!this.canFork()) return;
    this.forking.value = true;
    try {
      const copy = await this.fork('');
      if (copy && !this.closed) select(copy.id);
    } finally {
      this.forking.value = false;
    }
  }

  /** Ends the turn another program runs here and makes this client the holder, so sending no longer queues. */
  async takeover(): Promise<void> {
    try {
      const r = await net.call.takeover(this.server, this.id);
      if (r.session) this.setSummary(r.session);
      this.notice.value = this.summary.peek()?.agent ? tr('Ready to continue here.') : tr('Took over this session from the other program.');
    } catch (err) {
      const st = err instanceof NetError ? err.status : 0;
      this.notice.value = st === 404 || st === 405 ? tr("This server can't take over sessions yet (it needs a newer binaryd).") : (err as Error).message;
    }
  }

  /** PATCH /sessions/{id}: mode, model, effort or title. Warnings (a live process that couldn't take it) show as the notice. */
  async update(u: SettingsUpdate): Promise<void> {
    try {
      const r = await net.call.update(this.server, this.id, u);
      if (r.session) this.setSummary(r.session);
      if (r.warnings?.length) this.notice.value = r.warnings.join('\n');
      else if (u.fastMode !== undefined && r.session?.fastMode !== u.fastMode) {
        // During a hot upgrade a busy session can still belong to the old runtime.
        this.notice.value = tr('Fast mode was not applied. Try again after the current process finishes.');
      }
    } catch (err) {
      this.notice.value = (err as Error).message;
    }
  }

  /** The slash commands Claude Code offers in this session. */
  commands(): Promise<SlashCommand[] | null> {
    return net.call.commands(this.server, { session: this.id });
  }

  mcpServers(): Promise<McpResponse> {
    return net.call.mcpServers(this.server, this.id);
  }

  reconnectMcp(name: string): Promise<void> {
    return net.call.reconnectMcp(this.server, this.id, name);
  }

  private async act(f: () => Promise<unknown>): Promise<void> {
    try {
      await f();
    } catch (err) {
      this.notice.value = err instanceof NetError ? err.message : String(err);
    }
  }
}
