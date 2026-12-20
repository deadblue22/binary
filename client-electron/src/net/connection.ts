// A live connection to one binaryd (the Swift client's ServerConnection.start):
// GET /info, then a plan-usage poll every 300 s, then the global event stream
// (session list, layout, models). A failure shows `offline(message)`; retries
// wait 1, 2, 4, 8, then 15 s without showing `connecting` again, and the wait
// starts over once the event stream has brought an event. (The Swift client
// starts it over when /info answers; a server or proxy that answers /info but
// drops /events at once would then be asked twice a second, forever.)

import { ApiClient, ApiError, Backoff, sleep } from './api.ts';
import type { ConnStatus, ServerConfig } from '../shared/protocol.ts';
import type { GlobalEvent, ServerInfo } from '../shared/wire.ts';

export interface ConnectionHooks {
  status(status: ConnStatus, info?: ServerInfo): void;
  event(ev: GlobalEvent): void;
}

export const USAGE_POLL_MS = 300_000;

export class ServerConnection {
  readonly config: ServerConfig;
  readonly api: ApiClient | undefined;
  status: ConnStatus = { kind: 'connecting' };
  info: ServerInfo | undefined;
  private ctl: AbortController | undefined;
  private usageCtl: AbortController | undefined;
  private refreshingUsage = false;

  private readonly hooks: ConnectionHooks;

  /** How a retry waits (tests make it instant and record the delays). */
  private readonly wait: (ms: number, signal: AbortSignal) => Promise<void>;

  constructor(config: ServerConfig, hooks: ConnectionHooks, lang = 'en', fetchImpl?: typeof fetch, wait = sleep) {
    this.config = config;
    this.hooks = hooks;
    this.wait = wait;
    try {
      this.api = new ApiClient(config.url, config.token, { lang, fetch: fetchImpl });
    } catch {
      this.api = undefined;
      this.status = { kind: 'offline', message: 'Invalid URL' };
    }
  }

  start(): void {
    if (!this.api || this.ctl) return;
    const ctl = new AbortController();
    this.ctl = ctl;
    void this.run(this.api, ctl.signal);
  }

  stop(): void {
    this.usageCtl?.abort();
    this.usageCtl = undefined;
    this.ctl?.abort();
    this.ctl = undefined;
  }

  /** Drops the current attempt and connects again now (the server header's Reconnect, a language switch). */
  reconnect(): void {
    if (!this.api) return;
    this.stop();
    this.setStatus({ kind: 'connecting' });
    this.start();
  }

  setLanguage(lang: string): void {
    this.api?.setLanguage(lang);
  }

  private setStatus(s: ConnStatus, info?: ServerInfo): void {
    this.status = s;
    this.hooks.status(s, info);
  }

  private async run(api: ApiClient, signal: AbortSignal): Promise<void> {
    const backoff = new Backoff(15);
    while (!signal.aborted) {
      try {
        const info = await api.get<ServerInfo>('/info');
        if (signal.aborted) return;
        this.info = info;
        this.setStatus({ kind: 'online' }, info);
        this.startUsagePoll(api);
        let fresh = true;
        await api.stream('/events', {}, signal, (m) => {
          if (fresh) {
            fresh = false;
            backoff.reset();
          }
          let ev: GlobalEvent;
          try {
            ev = JSON.parse(m.data) as GlobalEvent;
          } catch {
            return;
          }
          if (ev.type === 'models' && this.info) this.info.models = ev.models;
          if (ev.type === 'agents' && this.info) this.info.agents = ev.agents;
          this.hooks.event(ev);
        });
      } catch (err) {
        if (signal.aborted) return;
        this.setStatus({ kind: 'offline', message: err instanceof Error ? err.message : String(err) });
      }
      if (signal.aborted) return;
      await this.wait(backoff.next(), signal);
    }
  }

  private startUsagePoll(api: ApiClient): void {
    this.usageCtl?.abort();
    const ctl = new AbortController();
    this.usageCtl = ctl;
    void (async () => {
      // Plan usage moves slowly; the server caches it for a few minutes too.
      while (!ctl.signal.aborted) {
        await this.refreshUsage(false, api);
        await sleep(USAGE_POLL_MS, ctl.signal);
      }
    })();
  }

  /** GET /usage (`refresh=1&probe=1` when forced); the result goes out as `usage` / `agentUsage` events. */
  async refreshUsage(force = false, api = this.api): Promise<void> {
    if (!api || this.refreshingUsage) return;
    if (force) this.refreshingUsage = true;
    try {
      const r = await api.get<{ usage?: unknown; agentUsage?: Record<string, unknown> }>('/usage', force ? { refresh: '1', probe: '1' } : {});
      if (r.usage != null) this.hooks.event({ type: 'usage', usage: r.usage });
      for (const [agent, usage] of Object.entries(r.agentUsage ?? {})) this.hooks.event({ type: 'agentUsage', agent, usage });
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
    } finally {
      if (force) this.refreshingUsage = false;
    }
  }
}
