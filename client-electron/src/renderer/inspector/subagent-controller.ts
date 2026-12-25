// A subagent's read-only conversation (Stores/SubagentController.swift).
// Subagents have no event stream of their own, so it polls
// `GET /sessions/{id}/subagents/{agent}/entries`: every 3 s while the parent
// session is busy, otherwise every 15 s, and not while the page is hidden.
// Rows are replaced only when the count or the last uuid changed. Images and
// file links belong to the parent session.

import { computed, signal, type ReadonlySignal } from '@preact/signals';
import { imageUrl } from '../../shared/protocol.ts';
import { tr } from '../../shared/i18n.ts';
import type { SubagentInfo, Summary } from '../../shared/wire.ts';
import { NetError } from '../state/net-client.ts';
import { listVersion, net, summaryOf } from '../state/servers.ts';
import { subagentsOf, supportsSubagents } from '../state/subagents.ts';
import { EntriesSource } from '../transcript/source.ts';
import type { Transcript } from '../transcript/transcript.ts';
import { isBusy, status } from '../ui/status.ts';
import { agentTitle, rowsChanged } from './model.ts';
import { Poller, subagentDelay } from './poll.ts';

/** What the inspector shows about the loaded conversation. */
export interface SubagentFacts {
  count: number;
  model?: string;
  firstTime?: string;
  lastTime?: string;
}

export class SubagentController {
  readonly server: string;
  /** The parent session. */
  readonly session: string;
  readonly agent: string;
  readonly loaded = signal(false);
  readonly refreshing = signal(false);
  readonly notice = signal<string | null>(null);
  readonly facts = signal<SubagentFacts | null>(null);
  readonly parent: ReadonlySignal<Summary | undefined>;
  readonly info: ReadonlySignal<SubagentInfo | undefined>;
  readonly title: ReadonlySignal<string>;
  /** The parent runs a turn: polls every 3 s. */
  readonly parentBusy: ReadonlySignal<boolean>;
  readonly source: EntriesSource;
  private shown: { count: number; lastUuid: string | null } | null = null;
  private readonly poller: Poller;
  private closed = false;

  constructor(ref: { server: string; session: string; agent: string }, transcript: Transcript, ctx: { home?: string } = {}) {
    this.server = ref.server;
    this.session = ref.session;
    this.agent = ref.agent;
    this.parent = computed(() => {
      void listVersion.value;
      return summaryOf(ref.server, ref.session);
    });
    this.info = computed(() => subagentsOf(ref.server, ref.session)?.find((a) => a.id === ref.agent));
    this.title = computed(() => agentTitle(this.info.value ?? { title: '' }));
    this.parentBusy = computed(() => {
      const p = this.parent.value;
      return !!p && isBusy(status(p));
    });
    this.source = new EntriesSource(transcript, '[]', { agy: ref.session.startsWith('agy-'), cwd: this.parent.peek()?.cwd, home: ctx.home });
    transcript.imageUrl = (key) => imageUrl(ref.server, ref.session, key);
    this.poller = new Poller(() => this.refresh(), () => subagentDelay(this.parentBusy.peek()));
  }

  start(): void {
    this.poller.start();
  }

  close(): void {
    this.closed = true;
    this.poller.stop();
    this.source.close();
  }

  /** Reads the conversation again now (the Refresh button, ⌘R); the polling wait starts over. */
  reload(): Promise<void> {
    return this.poller.now();
  }

  private async refresh(): Promise<void> {
    if (this.closed) return;
    this.refreshing.value = true;
    try {
      const r = await net.call.subagentEntries(this.server, this.session, this.agent);
      if (this.closed) return;
      this.notice.value = null;
      if (rowsChanged(this.shown, r)) {
        this.shown = { count: r.count, lastUuid: r.lastUuid };
        this.source.replace(r.entriesJson);
        this.facts.value = { count: r.count, model: r.model, firstTime: r.firstTime, lastTime: r.lastTime };
      }
    } catch (err) {
      if (this.closed) return;
      const st = err instanceof NetError ? err.status : undefined;
      this.notice.value = st === 404
        ? (supportsSubagents(this.server) ? tr('Subagent not found') : tr("This server can't show subagents (needs a newer binaryd)"))
        : (err as Error).message;
    } finally {
      if (!this.closed) {
        this.refreshing.value = false;
        this.loaded.value = true;
      }
    }
  }
}
