// The network process's state: one ServerConnection per configured server,
// the session streams renderers have open, the local cache, and the calls
// renderers make. It is transport-agnostic (a client is anything with
// post), so tests drive it directly and the utility process (net/main.ts)
// wires it to ports.

import { ApiError, statusText } from './api.ts';
import { LocalCache } from './cache.ts';
import { ServerConnection } from './connection.ts';
import { BackgroundSessions } from './background.ts';
import { SessionStream } from './session-stream.ts';
import { initialTail } from '../shared/protocol.ts';
import type { ConnStatus, FolderCheck, NetCalls, NetToRenderer, RendererToNet, ServerConfig, ServerView, StreamEvent, SubagentEntries } from '../shared/protocol.ts';
import type { Entry, TaskOutput } from '../shared/wire.ts';
import type { Decision, EntriesPage, ForkRequest, GlobalEvent, Layout, McpResponse, SearchResult, SendResult, ServerInfo, SettingsUpdate, SlashCommand, SubagentInfo, Summary, TakeoverResult, UpdateResult, WireImage } from '../shared/wire.ts';
import type { AgentInfo, CreateSessionRequest, DirListing, GitInfo } from '../shared/wire.ts';

export interface NetClient {
  post(msg: NetToRenderer): void;
}

interface ClientState {
  client: NetClient;
  subs: Set<number>;
}

interface ServerCache {
  /** The session list: the server's, else the saved one until the server sends its own. */
  sessions: Map<string, Summary> | undefined;
  /** The list came from the server (not the saved copy). */
  live: boolean;
  /** The latest event of every other kind (agentUsage per agent). */
  other: Map<string, GlobalEvent>;
}

export type ImageResult = { ok: true; data: Uint8Array; type: string } | { ok: false; status: number };
export type FileResult = { ok: true; data: Uint8Array; type: string } | { ok: false; status: number; error: string };

/** The largest file the preview shows (the server's limit: it answers 413 above it). */
export const MAX_PREVIEW_FILE = 50 << 20;

export class NetCore {
  private servers: ServerConfig[] = [];
  private conns = new Map<string, ServerConnection>();
  private clients = new Set<ClientState>();
  private streams = new Map<number, { stream: SessionStream; owner: ClientState; server: string }>();
  private nextSub = 1;
  private background = new Map<string, BackgroundSessions>();
  /** The latest global state per server, replayed to clients that connect later. */
  private state = new Map<string, ServerCache>();
  /** Images the server said it does not have (404), for the life of the process. */
  private missingImages = new Set<string>();
  private lang = 'en';
  readonly cache: LocalCache | undefined;

  private readonly fetchImpl?: typeof fetch;

  private readonly log: (line: string) => void;

  constructor(fetchImpl?: typeof fetch, opts: { cacheDir?: string; cache?: LocalCache; log?: (line: string) => void } = {}) {
    this.fetchImpl = fetchImpl;
    this.log = opts.log ?? (() => {});
    this.cache = opts.cache ?? (opts.cacheDir ? new LocalCache(opts.cacheDir) : undefined);
  }

  configure(servers: ServerConfig[], lang = this.lang): void {
    if (lang !== this.lang) this.setLanguage(lang);
    const keep = new Map(servers.map((s) => [s.id, s]));
    for (const [id, c] of this.conns) {
      const next = keep.get(id);
      if (!next || next.url !== c.config.url || next.token !== c.config.token) {
        this.background.get(id)?.stop();
        this.background.delete(id);
        for (const [sub, entry] of this.streams) if (entry.server === id) this.closeSub(sub);
        c.stop();
        this.conns.delete(id);
        this.state.delete(id);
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
      if (conn.api) this.background.set(s.id, new BackgroundSessions(
        id => [...this.streams.values()].some(v => v.server === s.id && v.stream.session === id),
        id => this.createStream(s.id, id, initialTail(id)),
      ));
      this.loadSavedList(s.id, conn);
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
    if (this.clients.size === 1) {
      for (const [server, pool] of this.background) {
        const state = this.state.get(server);
        if (state?.live && state.sessions) pool.update({ type: 'sessions', sessions: [...state.sessions.values()] });
      }
    }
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
      if (!this.clients.size) for (const pool of this.background.values()) pool.stop();
    }
  }

  /** Writes every open transcript and every waiting write to disk now (the app quits). */
  flush(): void {
    for (const { stream } of this.streams.values()) stream.persist();
    this.cache?.flushAll();
  }

  shutdown(): void {
    for (const pool of this.background.values()) pool.stop();
    this.background.clear();
    this.flush();
    for (const { stream } of this.streams.values()) stream.stop(false);
    this.streams.clear();
    for (const c of this.conns.values()) c.stop();
    this.conns.clear();
    this.cache?.dispose();
  }

  setLanguage(lang: string): void {
    this.lang = lang;
    for (const c of this.conns.values()) {
      c.setLanguage(lang);
      c.reconnect();
    }
    // The server words activity and notices in the language a stream was opened with.
    for (const { stream } of this.streams.values()) stream.restart();
    for (const pool of this.background.values()) pool.restart();
  }

  /** An image from a user message: memory, then disk, then the server. A 404 is remembered for the life of the process. */
  async image(server: string, session: string, key: string): Promise<ImageResult> {
    const k = `${server}/${session}/${key}`;
    const cached = await this.cache?.image(server, session, key);
    if (cached) return { ok: true, data: cached, type: sniffImage(cached) };
    if (this.missingImages.has(k)) return { ok: false, status: 404 };
    let api;
    try {
      api = this.api(server);
    } catch {
      return { ok: false, status: 404 };
    }
    try {
      const r = await api.bytes(`/sessions/${encodeURIComponent(session)}/images/${encodeURIComponent(key)}`);
      this.cache?.storeImage(server, session, key, r.data);
      return { ok: true, data: r.data, type: r.type };
    } catch (err) {
      const status = err instanceof ApiError ? err.status : 0;
      if (status === 404) this.missingImages.add(k);
      return { ok: false, status: status || 502 };
    }
  }

  /**
   * A file a message links to, for the file preview: GET /sessions/{id}/file?path=
   * (absolute, ~/…, or relative to the session's folder; the server answers
   * 404, or 413 over 50 MB). Text comes as UTF-8, as the server sends it.
   */
  async file(server: string, session: string, path: string): Promise<FileResult> {
    let api;
    try {
      api = this.api(server);
    } catch (err) {
      return { ok: false, status: 0, error: (err as Error).message };
    }
    try {
      const r = await api.bytes(`/sessions/${encodeURIComponent(session)}/file`, { path });
      if (r.data.byteLength > MAX_PREVIEW_FILE) return { ok: false, status: 413, error: statusText(413) };
      const type = r.type.startsWith('text/') ? r.type + '; charset=utf-8' : r.type;
      return { ok: true, data: r.data, type };
    } catch (err) {
      return { ok: false, status: err instanceof ApiError ? err.status : 0, error: (err as Error).message };
    }
  }

  private broadcast(msg: NetToRenderer): void {
    for (const st of this.clients) st.client.post(msg);
  }

  private onStatus(server: string, status: ConnStatus, info?: ServerInfo): void {
    this.logStatus(server, status, info);
    this.broadcast({ t: 'status', server, status, info });
  }

  /** The last status line written per server: a retry that fails the same way writes nothing. */
  private logged = new Map<string, string>();

  /** A connection going online or offline, for the app's log (the main process reads this process's output). */
  private logStatus(server: string, status: ConnStatus, info?: ServerInfo): void {
    const line = status.kind === 'offline' ? `offline: ${status.message}` : status.kind === 'online' ? `online${info?.version ? ` (binaryd ${info.version})` : ''}` : '';
    if (!line || this.logged.get(server) === line) return;
    this.logged.set(server, line);
    const c = this.conns.get(server);
    let host = '';
    try {
      host = c ? new URL(c.config.url).host : '';
    } catch {}
    this.log(`server "${c?.config.name || host}" (${host}) ${line}`);
  }

  private serverState(server: string): ServerCache {
    let s = this.state.get(server);
    if (!s) this.state.set(server, (s = { sessions: undefined, live: false, other: new Map() }));
    return s;
  }

  /** The list as last seen, so the sidebar fills in before the server answers. */
  private loadSavedList(server: string, conn: ServerConnection): void {
    if (!this.cache) return;
    void this.cache.sessions(server).then((list) => {
      if (!list || this.conns.get(server) !== conn) return;
      const st = this.serverState(server);
      if (st.live) return;
      const map = new Map(list.map((s) => [s.id, s]));
      // Summaries a session stream brought meanwhile are newer.
      for (const [id, s] of st.sessions ?? []) map.set(id, s);
      st.sessions = map;
      this.broadcast({ t: 'global', server, ev: { type: 'sessions', sessions: [...map.values()] } });
    });
  }

  private saveList(server: string): void {
    const st = this.state.get(server);
    if (!st?.sessions || !this.cache) return;
    const map = st.sessions;
    this.cache.storeSessions(server, () => [...map.values()]);
  }

  private onGlobal(server: string, ev: GlobalEvent): void {
    // Keep what a late renderer needs to start: the session list (updated
    // in place, by id) and the latest event of every other kind.
    const st = this.serverState(server);
    if (ev.type === 'sessions') {
      st.sessions = new Map(ev.sessions.map((s) => [s.id, s]));
      st.live = true;
      this.saveList(server);
    } else if (ev.type === 'session') {
      (st.sessions ??= new Map()).set(ev.session.id, ev.session);
      this.saveList(server);
    } else if (ev.type === 'removed') {
      st.sessions?.delete(ev.id);
      this.saveList(server);
    } else if (ev.type !== 'agentNotification') st.other.set(ev.type === 'agentUsage' ? `agentUsage:${ev.agent}` : ev.type, ev);
    this.broadcast({ t: 'global', server, ev });
    if (this.clients.size) this.background.get(server)?.update(ev);
  }

  /** A summary from a session stream: the kept (and saved) list gets it too. */
  private onStreamSummary(server: string, s: Summary): void {
    if (!this.conns.has(server)) return;
    (this.serverState(server).sessions ??= new Map()).set(s.id, s);
    this.saveList(server);
  }

  /** An agents list from a call's answer: every window gets it, as the server's own `agents` event. */
  private agentsChanged(server: string, agents: AgentInfo[] | undefined): AgentInfo[] {
    if (!agents) return [];
    const c = this.conns.get(server);
    if (c?.info) c.info.agents = agents;
    this.onGlobal(server, { type: 'agents', agents });
    return agents;
  }

  private replay(server: string): GlobalEvent[] {
    const st = this.state.get(server);
    if (!st) return [];
    const out: GlobalEvent[] = [...st.other.values()];
    if (st.sessions) out.unshift({ type: 'sessions', sessions: [...st.sessions.values()] });
    return out;
  }

  private api(server: string) {
    const c = this.conns.get(server);
    if (!c) throw new ApiError('Unknown server');
    if (!c.api) throw new ApiError('Invalid server address');
    return c.api;
  }

  private createStream(server: string, session: string, tail: number, emit?: (ev: StreamEvent) => void): SessionStream {
    return new SessionStream(this.api(server), session, tail, emit, {
      cache: this.cache, server, onSummary: s => this.onStreamSummary(server, s),
    });
  }

  private closeSub(sub: number, switching = false): void {
    const s = this.streams.get(sub);
    if (!s) return;
    s.owner.subs.delete(sub);
    this.streams.delete(sub);
    const pool = this.background.get(s.server);
    const summary = this.state.get(s.server)?.sessions?.get(s.stream.session);
    if (switching && pool && summary?.state && summary.state !== 'external' && !summary.requiresHandoff) pool.park(s.stream);
    else s.stream.stop();
  }

  private calls(st: ClientState): { [K in keyof NetCalls]: (...args: Parameters<NetCalls[K]>) => Promise<ReturnType<NetCalls[K]>> | ReturnType<NetCalls[K]> } {
    const sid = (s: string) => encodeURIComponent(s);
    return {
      openSession: (server, session, tail) => {
        const sub = this.nextSub++;
        const emit = (ev: StreamEvent) => st.client.post({ t: 'stream', sub, ev });
        const pool = this.background.get(server);
        const warm = pool?.take(session);
        const stream = warm ?? this.createStream(server, session, tail, emit);
        this.streams.set(sub, { stream, owner: st, server });
        st.subs.add(sub);
        // The in-memory copy is posted before the reply: the renderer keeps
        // events that arrive before it knows the sub.
        if (warm) {
          warm.foreground(emit, tail, this.state.get(server)?.sessions?.get(session));
          pool?.fill();
        } else stream.start();
        return sub;
      },
      closeSession: (sub) => {
        if (st.subs.has(sub)) this.closeSub(sub, true);
      },
      olderPage: async (sub, limit) => {
        const s = this.streams.get(sub);
        if (!s || s.owner !== st) throw new ApiError('Session closed');
        return s.stream.older(limit);
      },
      entriesPage: async (server, session, before, limit) => {
        const page = await this.api(server).get<EntriesPage>(`/sessions/${sid(session)}/entries`, { before, limit });
        return { gen: page.gen, hasMore: page.hasMore, entriesJson: JSON.stringify(page.entries), count: page.entries.length };
      },
      send: (server, session, text, opts = {}) => {
        const body: { text: string; images?: WireImage[]; steer: boolean } = { text, steer: !!opts.steer };
        if (opts.images?.length) body.images = opts.images;
        return this.api(server).post<SendResult>(`/sessions/${sid(session)}/messages`, body);
      },
      interrupt: async (server, session) => {
        await this.api(server).post(`/sessions/${sid(session)}/interrupt`);
      },
      stop: async (server, session) => {
        await this.api(server).post(`/sessions/${sid(session)}/stop`);
      },
      respond: async (server, session, request, decision: Decision) => {
        await this.api(server).post(`/sessions/${sid(session)}/permissions/${sid(request)}`, decision);
      },
      cancelQueued: async (server, session, queued) => {
        await this.api(server).request('DELETE', `/sessions/${sid(session)}/queue/${sid(queued)}`);
      },
      restore: async (server, session, req) => {
        const s = await this.api(server).request<Summary>('POST', `/sessions/${sid(session)}/restore`, { body: req, timeoutMs: 260_000 });
        this.onStreamSummary(server, s);
        return s;
      },
      fork: async (server, session, req: ForkRequest) => {
        const body: ForkRequest = {};
        if (req.title) body.title = req.title;
        if (req.text) body.text = req.text;
        if (req.images?.length) body.images = req.images;
        const s = await this.api(server).post<Summary>(`/sessions/${sid(session)}/fork`, body);
        this.onStreamSummary(server, s);
        return s;
      },
      takeover: async (server, session) => {
        const r = await this.api(server).post<TakeoverResult>(`/sessions/${sid(session)}/takeover`);
        if (r.session) this.onStreamSummary(server, r.session);
        return r;
      },
      update: async (server, session, u: SettingsUpdate) => {
        const r = await this.api(server).request<UpdateResult>('PATCH', `/sessions/${sid(session)}`, { body: u });
        if (r.session) this.onStreamSummary(server, r.session);
        return r;
      },
      commands: async (server, where) => {
        const q: Record<string, string> = {};
        if (where.session) q.session = where.session;
        else if (where.cwd) q.cwd = where.cwd;
        try {
          return (await this.api(server).get<{ commands: SlashCommand[] }>('/commands', q)).commands ?? null;
        } catch {
          // As the Swift client: no list (an older server, an error) is not an error to show.
          return null;
        }
      },
      mcpServers: (server, session) => this.api(server).get<McpResponse>(`/sessions/${sid(session)}/mcp`),
      reconnectMcp: async (server, session, name) => {
        // The server decodes path parameters, so a name with a slash or a space still arrives whole.
        await this.api(server).post(`/sessions/${sid(session)}/mcp/${sid(name)}/reconnect`);
      },
      reconnect: (server) => {
        this.conns.get(server)?.reconnect();
      },
      readNotifications: async (server, ids) => {
        await this.api(server).post('/notifications/read', { ids });
      },
      markSeen: async (server, session) => {
        const s = await this.api(server).post<Summary>(`/sessions/${sid(session)}/seen`);
        // Only the mark: the rest of this answer may be older than the stream's.
        const map = this.state.get(server)?.sessions;
        const cur = map?.get(session);
        if (cur && cur.seenAt !== s.seenAt) {
          map!.set(session, { ...cur, seenAt: s.seenAt });
          this.saveList(server);
        }
        return s;
      },
      checkFolder: async (server, path): Promise<FolderCheck> => {
        try {
          await this.api(server).get('/fs/dirs', { path });
          return 'exists';
        } catch (err) {
          // Only the server saying the folder is gone counts; a 404 for the
          // endpoint itself (older or other servers) does not.
          if (err instanceof ApiError && (err.status === 400 || err.status === 404)) {
            const m = err.message;
            if (m.includes('ENOENT') || /not exist|no such file/i.test(m)) return 'missing';
          }
          return 'unknown';
        }
      },
      refreshUsage: async (server, force) => {
        await this.conns.get(server)?.refreshUsage(force);
      },
      setLanguage: (lang) => this.setLanguage(lang),
      cacheSize: async () => (this.cache ? this.cache.size() : 0),
      clearCache: async () => {
        await this.cache?.clear();
      },
      putLayout: async (server, update) => {
        const r = await this.api(server).request<{ layout: Layout }>('PUT', '/layout', { body: update });
        return r.layout;
      },
      search: async (server, query, limit): Promise<SearchResult[]> => {
        try {
          return (await this.api(server).get<{ results: SearchResult[] }>('/search', { q: query, limit })).results ?? [];
        } catch {
          // An older server (404) or any failure: no content matches from it.
          return [];
        }
      },
      githubReferences: (sub) => {
        const s = this.streams.get(sub);
        if (!s || s.owner !== st) throw new ApiError('Session closed');
        return { references: s.stream.state.references(), needsHistory: s.stream.state.needsHistory() };
      },
      scanReferenceHistory: async (sub) => {
        const s = this.streams.get(sub);
        if (!s || s.owner !== st) throw new ApiError('Session closed');
        await s.stream.scanReferences();
      },
      githubIssue: async (server, repository, number, kind) =>
        this.api(server).get<unknown>('/github/issue', { repository, number, kind }),
      subagents: async (server, session): Promise<SubagentInfo[]> => {
        return (await this.api(server).get<{ subagents: SubagentInfo[] }>(`/sessions/${sid(session)}/subagents`)).subagents ?? [];
      },
      subagentEntries: async (server, session, agent) => {
        const r = await this.api(server).get<{ entries?: Entry[] }>(`/sessions/${sid(session)}/subagents/${sid(agent)}/entries`);
        return subagentEntries(r.entries ?? []);
      },
      stopTask: async (server, session, task) => {
        await this.api(server).post(`/sessions/${sid(session)}/tasks/${sid(task)}/stop`);
      },
      taskOutput: async (server, session, task) => {
        const r = await this.api(server).get<Partial<TaskOutput>>(`/sessions/${sid(session)}/tasks/${sid(task)}/output`);
        return { text: typeof r.text === 'string' ? r.text : '', truncated: r.truncated === true };
      },
      createSession: async (server, req: CreateSessionRequest) => {
        const s = await this.api(server).post<Summary>('/sessions', req);
        this.onStreamSummary(server, s);
        return s;
      },
      listDirs: (server, path, hidden) => this.api(server).get<DirListing>('/fs/dirs', hidden ? { path, hidden: '1' } : { path }),
      recentDirs: async (server) => (await this.api(server).get<{ dirs?: string[] }>('/fs/recent')).dirs ?? [],
      gitInfo: async (server, path) => {
        try {
          return await this.api(server).get<GitInfo>('/fs/git', { path });
        } catch {
          // As the Swift client: no answer is no repository information, not an error to show.
          return null;
        }
      },
      mkdir: async (server, path) => (await this.api(server).post<{ path: string }>('/fs/mkdir', { path })).path,
      configureAgent: async (server, agent, enabled) => {
        const api = this.api(server);
        const path = `/agents/${sid(agent)}`;
        const r = enabled === null ? await api.post<{ agents: AgentInfo[] }>(path + '/refresh') : await api.request<{ agents: AgentInfo[] }>('PUT', path, { body: { enabled } });
        return this.agentsChanged(server, r.agents);
      },
      configureClaudeSdk: async (server, action) => {
        const body = action === 'rollback' ? { rollback: true } : { autoUpdate: action };
        const r = await this.api(server).request<{ agents: AgentInfo[] }>('PUT', '/agents/claude/sdk', { body });
        return this.agentsChanged(server, r.agents);
      },
      checkAgentUpdates: async (server, force = false) => this.agentsChanged(server, (await this.api(server).post<{ agents: AgentInfo[] }>(force ? '/agents/check-updates?force=1' : '/agents/check-updates')).agents),
      upgradeAgent: async (server, agent) => this.agentsChanged(server, (await this.api(server).post<{ agents: AgentInfo[] }>(`/agents/${sid(agent)}/upgrade`)).agents),
      cancelAgentUpgrade: async (server, agent) => this.agentsChanged(server, (await this.api(server).post<{ agents: AgentInfo[] }>(`/agents/${sid(agent)}/upgrade/cancel`)).agents),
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

/** A subagent's entries for the page: JSON text, plus the few facts it reads without parsing them. */
export function subagentEntries(entries: Entry[]): SubagentEntries {
  const out: SubagentEntries = { entriesJson: JSON.stringify(entries), count: entries.length, lastUuid: entries.length ? entries[entries.length - 1].uuid : null };
  for (let i = entries.length - 1; i >= 0; i--) {
    const m = entries[i].model;
    if (m && m !== '<synthetic>') {
      out.model = m;
      break;
    }
  }
  const first = entries.find((e) => e.time)?.time;
  const last = entries.findLast((e) => e.time)?.time;
  if (first) out.firstTime = first;
  if (last) out.lastTime = last;
  return out;
}

/** The media type of image bytes from the disk cache (which keeps no headers). */
export function sniffImage(b: Uint8Array): string {
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8) return 'image/jpeg';
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'image/gif';
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
  return 'application/octet-stream';
}
