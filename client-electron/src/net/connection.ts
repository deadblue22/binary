// A live connection to one binaryd: server info plus the global event stream
// (session list, layout, models), reconnecting with backoff.

import { ApiClient, ApiError, Backoff } from './api.ts';
import type { ConnStatus, ServerConfig } from '../shared/protocol.ts';
import type { GlobalEvent, ServerInfo } from '../shared/wire.ts';

export interface ConnectionHooks {
  status(status: ConnStatus, info?: ServerInfo): void;
  event(ev: GlobalEvent): void;
}

export class ServerConnection {
  readonly config: ServerConfig;
  readonly api: ApiClient | undefined;
  status: ConnStatus = { kind: 'connecting' };
  info: ServerInfo | undefined;
  private ctl: AbortController | undefined;
  private wake: (() => void) | undefined;

  private readonly hooks: ConnectionHooks;

  constructor(config: ServerConfig, hooks: ConnectionHooks, lang = 'en', fetchImpl?: typeof fetch) {
    this.config = config;
    this.hooks = hooks;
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
    this.ctl?.abort();
    this.ctl = undefined;
    this.wake?.();
  }

  /** Drops the current attempt and connects again now. */
  reconnect(): void {
    this.stop();
    this.setStatus({ kind: 'connecting' });
    this.start();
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
        backoff.reset();
        await api.stream('/events', {}, signal, (m) => {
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
        this.setStatus({ kind: 'offline', message: err instanceof ApiError || err instanceof Error ? err.message : String(err) });
      }
      if (signal.aborted) return;
      await new Promise<void>((r) => {
        const t = setTimeout(r, backoff.next());
        this.wake = () => {
          clearTimeout(t);
          r();
        };
      });
      this.wake = undefined;
    }
  }
}
