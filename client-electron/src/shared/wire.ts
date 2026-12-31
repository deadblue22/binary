// binaryd's JSON wire format, as clients receive it (docs/DESIGN.md 3.5).
//
// These mirror the server's own TypeScript types (server/src/manager.ts
// Summary, normalize.ts Entry/Block, session.ts PermissionRequest/PartialBlock
// /Decision, store.ts Layout) with the server's localizable `Msg` (string or
// Text) already rendered to a string, which is what JSON carries. They are
// written out here instead of imported so this package builds without the
// server's dependencies; `npm run check:wire` (tsconfig.wire.json,
// test/wire-compat.ts) type-checks them against the server's sources so the
// two cannot drift apart unnoticed.

export type AgentId = 'claude' | 'codex' | 'agy';

export type SessionState = 'idle' | 'starting' | 'running' | 'waiting' | 'error' | 'external';

export type Holder = 'desktop' | 'tmux' | 'terminal' | 'ide' | 'other';

export interface BackgroundTask {
  id: string;
  /** shell, subagent, monitor, workflow… */
  type: string;
  description: string;
  agentType?: string;
  /** Housekeeping (watchers and the like), not activity. */
  ambient?: boolean;
  startedAt: string;
  endsAt?: string;
}

export interface QueuedSummary {
  id: string;
  text: string;
  images: number;
  at: string;
}

export interface ContextUsage {
  percent: number;
  tokens: number;
  max: number;
  at: string;
}

export interface AgentModel {
  supportsFastMode?: boolean;
  value: string;
  displayName: string;
  description?: string;
  supportedEffortLevels?: string[];
  defaultEffort?: string;
  isDefault?: boolean;
}

export interface AgentInfo {
  id: AgentId;
  status: 'ready' | 'checking' | 'disabled' | 'missing' | 'login' | 'error';
  version?: string;
  models: AgentModel[];
  effortLevels: string[];
  permissionModes: string[];
  canFork: boolean;
  upgrade?: AgentUpgrade;
}

/** An agent's update state (server agent-upgrade.ts AgentUpgradeState); progress arrives in `agents` events. */
export interface AgentUpgrade {
  sdkVersion?: string;
  sdkBase?: string;
  autoUpdate?: boolean;
  supported: boolean;
  reason?: string;
  status: 'idle' | 'checking' | 'upgrading' | 'done' | 'error';
  latestVersion?: string;
  updateAvailable?: boolean;
  checkedAt?: string;
  startedAt?: string;
  finishedAt?: string;
  fromVersion?: string;
  toVersion?: string;
  output?: string;
  error?: string;
}

/** GET /sessions, `sessions` / `session` events. */
export interface Summary {
  agent?: AgentId;
  agentSource?: string;
  requiresHandoff?: boolean;
  agentOptions?: Partial<AgentInfo>;
  id: string;
  title: string;
  cwd: string;
  project: string;
  gitBranch?: string;
  createdAt: string;
  updatedAt: string;
  /** A SessionState; kept as string because older servers send others. */
  state: string;
  live: boolean;
  activity?: string;
  lastSummary?: string;
  preview?: string;
  model?: string;
  effort?: string;
  fastMode?: boolean;
  appliedEffort?: string;
  context?: ContextUsage;
  tasks?: BackgroundTask[];
  closesAt?: string;
  permissionMode: string;
  lastModel?: string;
  pending: number;
  costUsd?: number;
  messages: number;
  managed: boolean;
  error?: string;
  tag?: string;
  parentId?: string;
  subagentCount?: number;
  swarm?: {
    running: number; waiting: number; idle: number; stopped: number;
    boardSeq?: number; waitSince?: number; lastReadSeq?: number; updatedAt?: number;
  };
  worktree?: string;
  sshHost?: string;
  external?: { busy: boolean; background?: boolean; holder: Holder };
  queued?: QueuedSummary[];
  cwdExists?: boolean;
  mainDir?: string;
  seenAt?: string;
}

export type BlockType = 'text' | 'thinking' | 'tool_use' | 'tool_result' | 'image';

export interface Block {
  type: BlockType;
  text?: string;
  id?: string;
  name?: string;
  input?: unknown;
  toolUseId?: string;
  isError?: boolean;
  truncated?: boolean;
  /** For images: key for /sessions/{id}/images/{key}. */
  image?: string;
}

export type EntryKind = 'user' | 'assistant' | 'system' | 'result';

export interface Entry {
  seq: number;
  uuid: string;
  kind: EntryKind;
  time?: string;
  model?: string;
  messageId?: string;
  blocks?: Block[];
  subtype?: string;
  event?: string;
  outputTaskId?: string;
  text?: string;
  isError?: boolean;
  costUsd?: number;
  durationMs?: number;
  numTurns?: number;
}

/** The block being streamed (`partial` events carry the whole block so far). */
export interface PartialBlock {
  messageId: string;
  index: number;
  type: 'text' | 'thinking' | 'tool_use';
  name?: string;
  text?: string;
  size: number;
}

export interface PermissionRequest {
  id: string;
  toolName: string;
  displayName?: string;
  title?: string;
  description?: string;
  input: unknown;
  suggestions?: unknown[];
  blockedPath?: string;
  decisionReason?: string;
  toolUseId?: string;
  createdAt: string;
}

export interface Decision {
  behavior: 'allow' | 'deny';
  message?: string;
  updatedInput?: Record<string, unknown>;
  remember?: boolean;
  interrupt?: boolean;
}

export interface Layout {
  pinned: string[];
  archived: string[];
  groupOrder: string[];
  projects: Record<string, unknown>[];
  at: { pinned: number; archived: number; groupOrder: number; projects: number };
}

/** PUT /layout body (server/src/manager.ts LayoutUpdate); `projects` is renderer/new-session's. */
export interface LayoutUpdate {
  pinned?: string[];
  archived?: string[];
  groupOrder?: string[];
  projects?: SharedProject[];
  at?: Partial<{ pinned: number; archived: number; groupOrder: number; projects: number }>;
}

/** GET /search results (server/src/search.ts). */
export interface SearchSnippet {
  /** The entry the text is in: the transcript row to show. */
  uuid: string;
  role: 'user' | 'assistant';
  time?: string;
  /** Text around the first match, whitespace flattened. */
  text: string;
}

export interface SearchResult {
  id: string;
  hits: number;
  latest?: string;
  snippets: SearchSnippet[];
}

/** GET /sessions/{id}/subagents (server/src/manager.ts SubagentInfo). */
export interface SubagentInfo {
  swarmState?: 'running' | 'waiting' | 'idle' | 'stopped';
  id: string;
  title: string;
  prompt?: string;
  entries: number;
  startedAt?: string;
  updatedAt?: string;
  running?: boolean;
}

/** An agent account's plan usage (server session.ts PlanUsage): 5-hour, weekly and per-model windows. */
export interface PlanUsage {
  available: boolean;
  windows: { kind: string; percent: number; resetsAt?: string }[];
  at: string;
  /** The subscription (pro, max, ...); absent when signed in with an API key. */
  plan?: string;
}

/** GET /sessions/{id}/tasks/{task}/output: the last 64 KiB of a background task's output, starting on a UTF-8 boundary. */
export interface TaskOutput {
  text: string;
  truncated: boolean;
}

/** GET /info (fields this client reads; the server sends more). */
export interface ServerInfo {
  fastMode?: boolean;
  agents?: AgentInfo[];
  /** Claude's plan usage as the server last read it. */
  usage?: PlanUsage;
  /** Other agents' plan usage, by agent id. */
  agentUsage?: Record<string, PlanUsage>;
  name: string;
  hostname: string;
  os: string;
  arch: string;
  version: string;
  claudeVersion: string;
  home: string;
  models: AgentModel[];
  effortLevels: string[];
  permissionModes: string[];
  defaultPermissionMode: string;
  /** The server reads GitHub issues and pull requests for clients (`GET /github/issue`). */
  githubIssueDetails?: boolean;
}

export interface EntriesPage {
  entries: Entry[];
  hasMore: boolean;
  gen: string;
}

/** An image or document (PDF, plain text, Word) sent with a message, as base64 (server ImageInput). */
export interface WireImage {
  mediaType: string;
  data: string;
  /** A document's file name. */
  name?: string;
}

/** POST /sessions/{id}/messages: 202, with `queued` when the server holds it. */
export interface SendResult {
  ok: boolean;
  queued?: string;
}

/** PATCH /sessions/{id} (server session.ts SettingsUpdate): only the fields given change; "" means Default. */
export interface SettingsUpdate {
  model?: string;
  effort?: string;
  fastMode?: boolean;
  permissionMode?: string;
  title?: string;
  /** Group name; "" removes the session from its group. */
  tag?: string;
}

/** PATCH /sessions/{id}: the updated session, and warnings (a live process that could not take a change). */
export interface UpdateResult {
  session: Summary;
  warnings?: string[];
}

/** POST /sessions/{id}/takeover: the refreshed session, and who held it before (Claude sessions). */
export interface TakeoverResult {
  session: Summary;
  former?: { holder: Holder; pid: number; interrupted: boolean };
}

/** POST /sessions/{id}/fork: a copy, optionally sent a first message. Answers with the copy's summary. */
export interface ForkRequest {
  title?: string;
  text?: string;
  images?: WireImage[];
}

/** GET /commands: a slash command or skill Claude Code offers in the message box. */
export interface SlashCommand {
  name: string;
  description: string;
  argumentHint?: string;
  aliases?: string[];
  builtin?: boolean;
}

/** An MCP server of a session's running process. */
export interface McpServer {
  name: string;
  /** connected, failed, needs-auth, pending or disabled. */
  status: string;
  error?: string;
  scope?: string;
  tools: number;
}

/** GET /sessions/{id}/mcp: none while the session has no running process. */
export interface McpResponse {
  live: boolean;
  servers: McpServer[];
}

/** POST /sessions (server manager.ts CreateRequest): 201 with the new session's summary. */
export interface CreateSessionRequest {
  /** Omitted for Claude. */
  agent?: AgentId;
  cwd: string;
  prompt?: string;
  model?: string;
  effort?: string;
  fastMode?: boolean;
  permissionMode?: string;
  title?: string;
  tag?: string;
  parentId?: string;
  /** Branch to start from: the base of a new worktree, or checked out in the folder. */
  branch?: string;
  worktree?: boolean | string;
  env?: Record<string, string>;
  images?: WireImage[];
}

/** GET /fs/dirs?path=&hidden=1: a folder's subfolders on the server (at most 3000, case-insensitive order). */
export interface DirListing {
  path: string;
  /** "" at the root. */
  parent: string;
  home: string;
  isGit: boolean;
  entries: DirEntry[];
}

export interface DirEntry {
  name: string;
  path: string;
  isGit?: boolean;
}

/** GET /fs/git?path= (server git.ts GitInfo). */
export interface GitInfo {
  isRepo: boolean;
  root?: string;
  /** Absent when HEAD is detached. */
  current?: string;
  branches: string[];
  dirty?: boolean;
  worktrees?: { path: string; branch?: string }[];
}

/**
 * A project as servers keep it for every client (the Swift SharedProject):
 * a Project without its server, `lastUsed` in ms. Servers store these
 * objects as sent.
 */
export interface SharedProject {
  id: string;
  name: string;
  folder: string;
  branch?: string;
  worktree: boolean;
  env: { key: string; value: string }[];
  model: string;
  effort: string;
  permissionMode: string;
  preferredAgent?: string;
  agentDefaults?: Record<string, { model: string; effort: string; permissionMode: string }>;
  starred: boolean;
  lastUsed?: number;
}

// ---- events -----------------------------------------------------------------

/** GET /events */
export interface AgentNotification {
  id: string;
  session: string;
  title: string;
  message: string;
  priority?: 'normal' | 'high';
  at: number;
}

export type GlobalEvent =
  | { type: 'agentNotification' } & AgentNotification
  | { type: 'notificationInbox'; unread: AgentNotification[] }
  | { type: 'sessions'; sessions: Summary[] }
  | { type: 'session'; session: Summary }
  | { type: 'removed'; id: string }
  | { type: 'layout'; layout: Layout }
  | { type: 'models'; models: AgentModel[] }
  | { type: 'agents'; agents: AgentInfo[] }
  | { type: 'usage'; usage: unknown }
  | { type: 'agentUsage'; agent: string; usage: unknown };

/** GET /sessions/{id}/events */
export type SessionEvent =
  | { type: 'snapshot'; gen: string; entries: Entry[]; hasMore: boolean; session: Summary; partial: PartialBlock | null; permissions: PermissionRequest[] }
  | { type: 'delta'; gen: string; anchor: string; anchorSeq: number; entries: Entry[]; session: Summary; partial: PartialBlock | null; permissions: PermissionRequest[] }
  | { type: 'entries'; gen: string; entries: Entry[] }
  | { type: 'partial'; partial: PartialBlock | null }
  | { type: 'session'; session: Summary }
  | { type: 'permission'; permission: PermissionRequest }
  | { type: 'permissions'; permissions: PermissionRequest[] }
  | { type: 'permission_resolved'; id: string }
  | { type: 'notice'; level: string; text: string };
