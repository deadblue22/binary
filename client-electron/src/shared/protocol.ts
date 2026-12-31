// Messages between the network process (src/net) and a renderer, over the
// MessagePort the main process hands to both. The renderer never sees a
// server token: it names servers by id and asks the network process to act.
//
// Transcript payloads (snapshot / delta / entries / pages) travel as JSON
// text (`entriesJson`): the renderer's main thread hands the string to the
// transcript worker unparsed, so large histories are never parsed or
// structured-cloned on the UI thread.

import type {
  Decision, ForkRequest, GlobalEvent, Layout, LayoutUpdate, McpResponse, PartialBlock, PermissionRequest, SearchResult, SendResult, ServerInfo, SettingsUpdate, SlashCommand,
  SubagentInfo, Summary, TakeoverResult, TaskOutput, UpdateResult, WireImage,
  AgentId, AgentInfo, CreateSessionRequest, DirListing, GitInfo,
} from './wire.ts';
import type { GitHubReference } from './github-refs.ts';

/** Initial transcript window shared by foreground and background subscriptions. */
// Antigravity's swarm tools consume two entries per compact line. Retain
// a full disk tail on return so a tall window needn't wait for a remote page.
export const initialTail = (id: string) => id.startsWith('agy-') ? 200 : 60;

/** A configured server as renderers see it (no token). */
export interface ServerView {
  id: string;
  name: string;
  url: string;
  /** Found from the local binaryd's server.json ("This Mac"). */
  local: boolean;
}

/** A server as the main and network processes keep it. */
export interface ServerConfig extends ServerView {
  token: string;
}

export type ConnStatus = { kind: 'connecting' } | { kind: 'online' } | { kind: 'offline'; message: string };

/**
 * A session stream event, with transcript entries kept as JSON text. The
 * network process tracks gen / lastSeq and applies the generation checks
 * (src/net/transcript-state.ts), so what arrives here is what to show.
 */
export type StreamEvent =
  /** The saved copy (memory, else disk), shown until the server answers. */
  | { type: 'cached'; hasMore: boolean; entriesJson: string; count: number }
  /** Replaces every row. */
  | { type: 'snapshot'; gen: string; hasMore: boolean; session: Summary; partial: PartialBlock | null; permissions: PermissionRequest[]; entriesJson: string; count: number }
  /**
   * The server's answer to a saved copy's anchors. `append`: the rows shown
   * stay and these follow; `replace`: show these rows instead.
   */
  | { type: 'delta'; gen: string; anchor: string; mode: 'append' | 'replace'; hasMore: boolean; session: Summary; partial: PartialBlock | null; permissions: PermissionRequest[]; entriesJson: string; count: number }
  | { type: 'entries'; gen: string; entriesJson: string; count: number }
  | { type: 'partial'; partial: PartialBlock | null }
  | { type: 'session'; session: Summary }
  | { type: 'permission'; permission: PermissionRequest }
  | { type: 'permissions'; permissions: PermissionRequest[] }
  | { type: 'permission_resolved'; id: string }
  | { type: 'notice'; level: string; text: string }
  /** More GitHub references are known (a page of the reference history was scanned): ask `githubReferences` again. */
  | { type: 'references' }
  /**
   * The stream connected (its first event arrived) or dropped and is
   * retrying. `apiError`: the server answered (an HTTP error, or it closed the
   * stream), as opposed to a failed link. `notFound`: 404, the stream ended.
   */
  | { type: 'link'; connected: boolean; error?: string; apiError?: boolean; notFound?: boolean };

/** An older page of a session's transcript (NetCalls.olderPage). */
export interface OlderPage {
  hasMore: boolean;
  entriesJson: string;
  count: number;
  gen?: string;
  /** Of another generation than the rows shown: nothing to add. */
  ignored?: true;
}

/**
 * A subagent's conversation (NetCalls.subagentEntries): the entries as JSON
 * text for the transcript worker, and what the page reads without parsing
 * them (the row count and last uuid decide whether rows are replaced; the
 * inspector shows the model and the first and last times).
 */
export interface SubagentEntries {
  entriesJson: string;
  count: number;
  lastUuid: string | null;
  /** The last model that isn't `<synthetic>`. */
  model?: string;
  firstTime?: string;
  lastTime?: string;
}

/** How a folder probe went (NetCalls.checkFolder). */
export type FolderCheck = 'exists' | 'missing' | 'unknown';

/** Network process -> renderer. */
export type NetToRenderer =
  | { t: 'servers'; servers: ServerView[] }
  | { t: 'status'; server: string; status: ConnStatus; info?: ServerInfo }
  | { t: 'global'; server: string; ev: GlobalEvent }
  | { t: 'stream'; sub: number; ev: StreamEvent }
  | { t: 'reply'; id: number; ok: true; value: unknown }
  | { t: 'reply'; id: number; ok: false; error: string; status?: number };

/** Calls a renderer can make; each returns a promise of the given type. */
export interface NetCalls {
  /** Opens a session's event stream; events arrive as `stream` messages for the returned sub. */
  openSession(server: string, session: string, tail: number): number;
  closeSession(sub: number): void;
  /** Entries before `before` (a seq), oldest first. */
  entriesPage(server: string, session: string, before: number, limit: number): { gen: string; hasMore: boolean; entriesJson: string; count: number };
  /**
   * The page before the oldest entry the stream `sub` has loaded (before=seq,
   * or beforeUuid while those came from a saved copy of another generation).
   */
  olderPage(sub: number, limit: number): OlderPage;
  /** POST /sessions/{id}/messages `{text, images?, steer}`. */
  send(server: string, session: string, text: string, opts?: { images?: WireImage[]; steer?: boolean }): SendResult;
  interrupt(server: string, session: string): void;
  stop(server: string, session: string): void;
  /** POST /sessions/{id}/permissions/{reqId} with a PermissionDecision (`updatedInput` for questions, `remember` for Always Allow). */
  respond(server: string, session: string, request: string, decision: Decision): void;
  /** DELETE /sessions/{id}/queue/{qid}: takes back a queued message (404: it was already sent). */
  cancelQueued(server: string, session: string, queued: string): void;
  restore(server: string, session: string, req: { mode: 'original' | 'main' | 'directory'; cwd: string; target?: string }): Summary;
  /** POST /sessions/{id}/fork `{title?, text?, images?}`: the copy's summary (404 / 405 from older servers). */
  fork(server: string, session: string, req: ForkRequest): Summary;
  /** POST /sessions/{id}/takeover: ends the turn another program runs and makes this server the holder. */
  takeover(server: string, session: string): TakeoverResult;
  /** PATCH /sessions/{id} `{model?, effort?, permissionMode?, title?, tag?}`. */
  update(server: string, session: string, u: SettingsUpdate): UpdateResult;
  /** GET /commands?session= (or ?cwd= for a session not created yet): slash commands, or null when the server has none to give. */
  commands(server: string, where: { session?: string; cwd?: string }): SlashCommand[] | null;
  /** GET /sessions/{id}/mcp: the running process's MCP servers. */
  mcpServers(server: string, session: string): McpResponse;
  /** POST /sessions/{id}/mcp/{name}/reconnect. */
  reconnectMcp(server: string, session: string, name: string): void;
  reconnect(server: string): void;
  readNotifications(server: string, ids: string[]): void;
  /** POST /sessions/{id}/seen: the user has seen the session as it is now. Returns the server's summary. */
  markSeen(server: string, session: string): Summary;
  /** GET /fs/dirs?path=: whether the server says a session's folder is gone. */
  checkFolder(server: string, path: string): FolderCheck;
  /** GET /usage now (`refresh=1&probe=1` when forced); results arrive as `usage` / `agentUsage` global events. */
  refreshUsage(server: string, force: boolean): void;
  /** The UI language ('en' or 'zh') for Accept-Language; every connection and session stream reconnects with it. */
  setLanguage(lang: string): void;
  /** Bytes the local cache takes on disk (Settings). */
  cacheSize(): number;
  /** Drops the local cache, in memory and on disk (Settings: Clear Cache). */
  clearCache(): void;
  /** PUT /layout: the server's layout after the change. */
  putLayout(server: string, update: LayoutUpdate): Layout;
  /** GET /search?q=&limit=: messages that match, by session; [] on an older server or any error. */
  search(server: string, query: string, limit: number): SearchResult[];
  /** GET /sessions/{id}/subagents (fails with status 404 or 405 on servers without it). */
  subagents(server: string, session: string): SubagentInfo[];
  /** GET /sessions/{id}/subagents/{agent}/entries: a subagent's whole conversation, as JSON text with what the page shows about it. */
  subagentEntries(server: string, session: string, agent: string): SubagentEntries;
  /** POST /sessions/{id}/tasks/{task}/stop: stops one background task of a live session (404 when it is gone). */
  stopTask(server: string, session: string, task: string): void;
  /** GET /sessions/{id}/tasks/{task}/output: the task's output so far (the last 64 KiB). */
  taskOutput(server: string, session: string, task: string): TaskOutput;

  // ---- GitHub references (renderer/github/) ----
  /** The GitHub references of the stream's loaded rows and of the history scanned before them, and whether earlier history is still unscanned. */
  githubReferences(sub: number): { references: GitHubReference[]; needsHistory: boolean };
  /** Scans the earlier history for references (pages by `beforeUuid`); `references` stream events follow each page. Fails when a page does. */
  scanReferenceHistory(sub: number): void;
  /** GET /github/issue?repository=&number=&kind= (servers whose info has githubIssueDetails): the issue's JSON as the server sends it. */
  githubIssue(server: string, repository: string, number: string, kind: 'PR' | 'Issue'): unknown;

  // ---- new session, projects, directories, agents (renderer/new-session/) ----
  /** POST /sessions: 201 with the new session's summary (400 / 409 with the server's message). */
  createSession(server: string, req: CreateSessionRequest): Summary;
  /** GET /fs/dirs?path=(&hidden=1): a folder's subfolders on the server. */
  listDirs(server: string, path: string, hidden: boolean): DirListing;
  /** GET /fs/recent: folders sessions ran in lately (up to 40). */
  recentDirs(server: string): string[];
  /** GET /fs/git?path=: the folder's repository, or null when the server can't say. */
  gitInfo(server: string, path: string): GitInfo | null;
  /** POST /fs/mkdir `{path}`: the folder made (201). */
  mkdir(server: string, path: string): string;
  /** PUT /agents/{a} `{enabled}`, or POST /agents/{a}/refresh when `enabled` is null; 409 while busy. Every window gets the list as an `agents` event. */
  configureAgent(server: string, agent: AgentId, enabled: boolean | null): AgentInfo[];
  configureClaudeSdk(server: string, action: boolean | 'rollback'): AgentInfo[];
  /** POST /agents/check-updates (force on manual checks). */
  checkAgentUpdates(server: string, force?: boolean): AgentInfo[];
  /** POST /agents/{a}/upgrade (202): installs the agent's update on the server; progress follows as `agents` events. */
  upgradeAgent(server: string, agent: AgentId): AgentInfo[];
  /** POST /agents/{a}/upgrade/cancel. */
  cancelAgentUpgrade(server: string, agent: AgentId): AgentInfo[];
}

export type NetMethod = keyof NetCalls;

/** Renderer -> network process. */
export type RendererToNet =
  | { t: 'hello' }
  | { t: 'call'; id: number; method: NetMethod; args: unknown[] };

/** Main -> network process (over the utility process's parent port). */
export type MainToNet =
  | { t: 'config'; servers: ServerConfig[]; lang: string }
  /** A renderer's port arrives with this message. */
  | { t: 'port' }
  /** An image for the page (the app://app/image/… protocol): answered with an `image` reply. */
  | { t: 'image'; id: number; server: string; session: string; key: string }
  /** The app quits: write what the cache holds back, then answer `flushed`. */
  | { t: 'flush'; id: number }
  /** A file for the file preview (the binary-file:// protocol): GET /sessions/{id}/file?path=, answered with a `file` reply. */
  | { t: 'file'; id: number; server: string; session: string; path: string };

/** Network process -> main. */
export type NetToMain =
  | { t: 'image'; id: number; ok: true; data: Uint8Array; type: string }
  | { t: 'image'; id: number; ok: false; status: number }
  | { t: 'flushed'; id: number }
  | { t: 'file'; id: number; ok: true; data: Uint8Array; type: string }
  /** `status` 0: no answer from the server; `error`: the server's message (or the network error). */
  | { t: 'file'; id: number; ok: false; status: number; error: string };

/** The server runs on this machine (ServerConnection.isLocal): its host is 127.0.0.1, localhost or ::1. Finder and default-app actions need it. */
export function isLocalUrl(url: string): boolean {
  try {
    const h = new URL(url).hostname.replace(/^\[|\]$/g, '');
    return h === '127.0.0.1' || h === 'localhost' || h === '::1';
  } catch {
    return false;
  }
}

/** The page's URL for an image in a user message: served by the main process from the network process's image cache. */
export function imageUrl(server: string, session: string, key: string): string {
  return `app://app/image/${encodeURIComponent(server)}/${encodeURIComponent(session)}/${encodeURIComponent(key)}`;
}
