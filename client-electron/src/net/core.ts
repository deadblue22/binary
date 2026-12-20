// The network process's state: one ServerConnection per configured server,
// the session streams renderers have open, and the calls they make. It is
// transport-agnostic (a client is anything with post/close), so tests drive
// it directly and the utility process (net/main.ts) wires it to ports.

import { ApiError } from './api.ts';
import { ServerConnection } from './connection.ts';
import { SessionStream } from './session-stream.ts';
import type { ConnStatus, NetCalls, NetToRenderer, RendererToNet, ServerConfig, ServerView } from '../shared/protocol.ts';
import type { Decision, EntriesPage, GlobalEvent, SendResult, ServerInfo, Summary } from '../shared/wire.ts';

export interface NetClient {
  post(msg: NetToRenderer): void;
}

interface ClientState {
  client: NetClient;
  subs: Set<number>;
}

export class NetCore {
  private servers: ServerConfig[] = [];
  private conns = new Map<string, ServerConnection>();
  private clients = new Set<ClientState>();
  private streams = new Map<number, { stream: SessionStream; owner: ClientState }>();
  private nextSub = 1;
  /** The latest global state per server, replayed to clients that connect later. */
  private cache = new Map<string, { sessions: Map<string, Summary> | undefined; other: Map<string, GlobalEvent> }>();
  private lang = 'en';

  private readonly fetchImpl?: typeof fetch;

  constructor(fetchImpl?: typeof fetch) {
    this.fetchImpl = fetchImpl;
  }

  configure(servers: ServerConfig[], lang = 'en'): void {
    this.lang = lang;
    const keep = new Map(servers.map((s) => [s.id, s]));
    for (const [id, c] of this.conns) {
      const next = keep.get(id);
      if (!next || next.url !== c.config.url || next.token !== c.config.token) {
        c.stop();
        this.conns.delete(id);
        this.cache.delete(id);
      }
    }
    this.servers = servers;
    for (const s of servers) {
      if (this.conns.has(s.id)) {
        this.conns.get(s.id)!.config.name = s.name;
        continue;
      }
      const conn = new ServerConnection(s, {
        status: (st, info) => this.onStatus(s.id, st, info),
        event: (ev) => this.onGlobal(s.id, ev),
      }, this.lang, this.fetchImpl);
      this.conns.set(s.id, conn);
      conn.start();
    }
    this.broadcast({ t: 'servers', servers: this.views() });
    for (const s of servers) {
      const c = this.conns.get(s.id)!;
      this.broadcast({ t: 'status', server: s.id, status: c.status, info: c.info });
    }
  }

  views(): ServerView[] {
    return this.servers.map(({ id, name, url, local }) => ({ id, name, url, local }));
  }

  /** A renderer connected: it gets the servers and their current state. */
  attach(client: NetClient): (msg: RendererToNet) => void {
    const st: ClientState = { client, subs: new Set() };
    this.clients.add(st);
    client.post({ t: 'servers', servers: this.views() });
    for (const s of this.servers) {
      const c = this.conns.get(s.id);
      if (!c) continue;
      client.post({ t: 'status', server: s.id, status: c.status, info: c.info });
      for (const ev of this.replay(s.id)) client.post({ t: 'global', server: s.id, ev });
    }
    return (msg) => this.onMessage(st, msg);
  }

  /** A renderer went away: its streams close. */
  detach(client: NetClient): void {
    for (const st of this.clients) {
      if (st.client !== client) continue;
      for (const sub of st.subs) this.closeSub(sub);
      this.clients.delete(st);
    }
  }

  shutdown(): void {
    for (const { stream } of this.streams.values()) stream.stop();
    this.streams.clear();
    for (const c of this.conns.values()) c.stop();
    this.conns.clear();
  }

  private broadcast(msg: NetToRenderer): void {
    for (const st of this.clients) st.client.post(msg);
  }

  private onStatus(server: string, status: ConnStatus, info?: ServerInfo): void {
    this.broadcast({ t: 'status', server, status, info });
  }

  private onGlobal(server: string, ev: GlobalEvent): void {
    // Keep what a late renderer needs to start: the session list (updated
    // in place, by id) and the latest event of every other kind.
    let cache = this.cache.get(server);
    if (!cache) this.cache.set(server, (cache = { sessions: undefined, other: new Map() }));
    if (ev.type === 'sessions') cache.sessions = new Map(ev.sessions.map((s) => [s.id, s]));
    else if (ev.type === 'session') cache.sessions?.set(ev.session.id, ev.session);
    else if (ev.type === 'removed') cache.sessions?.delete(ev.id);
    else cache.other.set(ev.type, ev);
    this.broadcast({ t: 'global', server, ev });
  }

  private replay(server: string): GlobalEvent[] {
    const cache = this.cache.get(server);
    if (!cache) return [];
    const out: GlobalEvent[] = [...cache.other.values()];
    if (cache.sessions) out.unshift({ type: 'sessions', sessions: [...cache.sessions.values()] });
    return out;
  }

  private api(server: string) {
    const c = this.conns.get(server);
    if (!c) throw new ApiError('Unknown server');
    if (!c.api) throw new ApiError('Invalid server address');
    return c.api;
  }

  private closeSub(sub: number): void {
    const s = this.streams.get(sub);
    if (!s) return;
    s.stream.stop();
    s.owner.subs.delete(sub);
    this.streams.delete(sub);
  }

  private calls(st: ClientState): { [K in keyof NetCalls]: (...args: Parameters<NetCalls[K]>) => Promise<ReturnType<NetCalls[K]>> | ReturnType<NetCalls[K]> } {
    const sid = (s: string) => encodeURIComponent(s);
    return {
      openSession: (server, session, tail) => {
        const api = this.api(server);
        const sub = this.nextSub++;
        const stream = new SessionStream(api, session, tail, (ev) => st.client.post({ t: 'stream', sub, ev }));
        this.streams.set(sub, { stream, owner: st });
        st.subs.add(sub);
        stream.start();
        return sub;
      },
      closeSession: (sub) => this.closeSub(sub),
      entriesPage: async (server, session, before, limit) => {
        const page = await this.api(server).get<EntriesPage>(`/sessions/${sid(session)}/entries`, { before, limit });
        return { gen: page.gen, hasMore: page.hasMore, entriesJson: JSON.stringify(page.entries), count: page.entries.length };
      },
      send: (server, session, text) => this.api(server).post<SendResult>(`/sessions/${sid(session)}/messages`, { text }),
      interrupt: async (server, session) => {
        await this.api(server).post(`/sessions/${sid(session)}/interrupt`);
      },
      stop: async (server, session) => {
        await this.api(server).post(`/sessions/${sid(session)}/stop`);
      },
      respond: async (server, session, request, decision: Decision) => {
        await this.api(server).post(`/sessions/${sid(session)}/permissions/${sid(request)}`, decision);
      },
      reconnect: (server) => {
        this.conns.get(server)?.reconnect();
      },
    };
  }

  private onMessage(st: ClientState, msg: RendererToNet): void {
    if (msg.t !== 'call') return;
    const fn = (this.calls(st) as Record<string, (...a: unknown[]) => unknown>)[msg.method];
    Promise.resolve()
      .then(() => {
        if (!fn) throw new ApiError(`Unknown method ${msg.method}`);
        return fn(...msg.args);
      })
      .then(
        (value) => st.client.post({ t: 'reply', id: msg.id, ok: true, value: value ?? null }),
        (err: unknown) => st.client.post({ t: 'reply', id: msg.id, ok: false, error: (err as Error).message ?? String(err), status: err instanceof ApiError ? err.status : undefined }),
      );
  }
}
