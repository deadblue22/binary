// Session registry: lists stored sessions through the Agent SDK, tracks which
// ones are running elsewhere through Claude Code's session records, owns the runtime
// Session objects and fans out list changes.

import { Notices, type Notice } from './notify.js';
import { loadPush, type Push } from './push.js';
import { AgentRegistry, asAgent, backend, type Agent, type AgentInfo } from './agents.js';
import { AgentSession, checkFiles } from './agent-session.js';
import { managedSdk, type SdkUpdates } from './sdk-update.js';
import { AgentUpgrader } from './agent-upgrade.js';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import {
  forkSession,
  getSessionMessages,
  getSessionInfo,
  getSubagentMessages,
  listSubagents,
  renameSession,
  tagSession,
  type EffortLevel,
  type HookCallback,
  type Options,
  type PermissionMode,
  type SDKSessionInfo,
} from '@anthropic-ai/claude-agent-sdk';
import { lastMessageAt } from './activity.js';
import { findTranscript, transcriptPath } from './history.js';
import { readAgyTaskOutput, readTaskOutput, runningTasks } from './bgtasks.js';
import { resumeNote, saveInterrupted, takeInterrupted, type Interrupted } from './restart.js';
import { activeAgents, claudeVersion, withClaudeProbe, type ActiveAgent } from './claude.js';
import { CommandProbe, toCommands, type Command } from './commands.js';

/** An MCP server of a session, as clients get it. */
export interface McpServer {
  name: string;
  status: string;
  error?: string;
  scope?: string;
  tools: number;
}
import type { Config } from './config.js';
import { DesktopLinks } from './desktop.js';
import { holderOf, processTable, type Holder } from './holders.js';
import { restoreWorktree, createWorktree, switchBranch, worktreeName } from './git.js';
import { SessionLister } from './lister.js';
import { SessionSearch, type SearchResult } from './search.js';
import { SESSION_TOOL_SERVER, SESSION_TOOLS, sessionTools, type SessionToolHost } from './tools.js';
import { DEFAULT_LANG, encode, LocalizedError, T, type Lang, type Msg, type Text } from './i18n.js';
import { event, Subscriber, type Event, type Sink } from './log.js';
import { preview, titleFromPrompt, toEntries, type Entry, type RawMessage } from './normalize.js';
import { isUnder, mainCheckout, tempRoots } from './recent.js';
import { checkImages, NotLiveError, readPlanUsage, Session, type ImageInput, type BackgroundTask, type PlanUsage, type SessionHost, type SettingsUpdate } from './session.js';
import { LAYOUT_FIELDS, type Layout, type LayoutStamps, type Store } from './store.js';

export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
export const PERMISSION_MODES = ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions'];

/** Shown until a Claude Code process reports the real list. */
const FALLBACK_MODELS = [
  { value: 'default', displayName: 'Default', description: T('defaultModel') },
  { value: 'opus', displayName: 'Opus', description: '' },
  { value: 'sonnet', displayName: 'Sonnet', description: '' },
  { value: 'haiku', displayName: 'Haiku', description: '' },
];

/** Who a takeover took a session from. */
export interface TakeoverResult {
  former?: { holder: Holder; pid: number; interrupted: boolean };
}

/** PUT /layout: any of the fields, each with the time it was changed. */
export interface LayoutUpdate {
  pinned?: string[];
  archived?: string[];
  groupOrder?: string[];
  projects?: unknown;
  at?: Partial<LayoutStamps>;
}

export interface CreateRequest {
  agent?: Agent;
  cwd: string;
  prompt?: string;
  model?: string;
  effort?: string;
  fastMode?: boolean;
  permissionMode?: string;
  title?: string;
  tag?: string;
  parentId?: string;
  /** Branch to work on: the base of a new worktree, or checked out in place. */
  branch?: string;
  /** Start in a new git worktree (true: name it after the title or prompt). */
  worktree?: boolean | string;
  /** Extra environment variables for this session's claude process. */
  env?: Record<string, string>;
  /** Images to send with the first message (base64). */
  images?: unknown;
}

export interface Summary {
  agent?: Agent;
  agentSource?: string;
  requiresHandoff?: boolean;
  agentOptions?: Partial<AgentInfo>;
  id: string;
  title: Msg;
  cwd: string;
  project: string;
  gitBranch?: string;
  createdAt: string;
  updatedAt: string;
  state: string;
  live: boolean;
  activity?: Msg;
  lastSummary?: string;
  preview?: string;
  model?: string;
  effort?: string;
  fastMode?: boolean;
  /** The effort Claude Code actually applied last turn (what "default" resolves to). */
  appliedEffort?: string;
  /** How full the context window was after the latest turn Binary ran. */
  context?: { percent: number; tokens: number; max: number; at: string };
  /** Background work of the live process. */
  tasks?: BackgroundTask[];
  /** When an idle live process will be closed (idle timeout), if nothing happens before. */
  closesAt?: string;
  permissionMode: string;
  lastModel?: string;
  pending: number;
  costUsd?: number;
  messages: number;
  managed: boolean;
  error?: Msg;
  tag?: string;
  parentId?: string;
  subagentCount?: number;
  swarm?: AgentSession['swarm'];
  /** Worktree Binary created for this session. */
  worktree?: string;
  /** SSH host the desktop app runs this session on; it can only be viewed here. */
  sshHost?: string;
  /**
   * Held by a claude process outside binaryd, and which program holds it.
   * busy: a turn is in progress there (messages sent now wait for it);
   * background: its turn has ended and only background tasks keep it busy.
   */
  external?: { busy: boolean; background?: boolean; holder: Holder };
  /** Messages waiting for that turn to end, oldest first. */
  queued?: { id: string; text: string; images: number; at: string }[];
  /** Whether the working directory exists on this machine (absent: cwd unknown). */
  cwdExists?: boolean;
  /** The main repository when cwd is inside a git worktree, so clients group worktrees with it. */
  mainDir?: string;
  /** How far the user has looked at it on any client: unseen while updatedAt is later. */
  seenAt?: string;
}

export interface SubagentInfo {
  swarmState?: 'running' | 'waiting' | 'idle' | 'stopped';
  id: string;
  title: string;
  prompt?: string;
  entries: number;
  startedAt?: string;
  /** Time of its latest entry. */
  updatedAt?: string;
  /** Still working: its session has a claude process and it hasn't finished. */
  running?: boolean;
}

/** An error with an HTTP status and a localizable message. */
export class HttpError extends LocalizedError {
  constructor(
    readonly status: number,
    text: ReturnType<typeof T>,
  ) {
    super(text);
  }
}

export interface ManagerOptions {
  /** Executable for --version. */
  claudeBin: string;
  claudeVersion: string;
  /** Passed to the SDK when the user configured their own claude. */
  claudePath?: string;
  /** True when using the Claude binary bundled with the Agent SDK. */
  claudeBundled?: boolean;
  runtimeId?: string;
  /** Override upgrade subprocess timeout (ms) for tests. */
  upgradeTimeoutMs?: number;
  env: Record<string, string>;
  /** Claude desktop app session records, for parent links (undefined: off). */
  desktopDir?: string;
  /** Folders whose contents are scratch, left out of recent folders (default: the OS temp locations). */
  tempDirs?: string[];
  log?: (msg: string) => void;
}

const EPOCH = new Date(0).toISOString();

/** How long a finished-looking turn must stay unwritten before it counts as ended. */
const TURN_SETTLE_MS = 30_000;

const HOLDER_TEXT = {
  desktop: 'holderDesktop',
  tmux: 'holderTmux',
  terminal: 'holderTerminal',
  ide: 'holderIde',
  other: 'holderOther',
} as const satisfies Record<Holder, string>;

/** Environment variables a client may set for a session. */
function checkEnv(env: unknown): Record<string, string> | undefined {
  if (env == null) return undefined;
  if (typeof env !== 'object' || Array.isArray(env)) throw new HttpError(400, T('envInvalid', { name: '' }));
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env as Record<string, unknown>)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) || typeof v !== 'string') throw new HttpError(400, T('envInvalid', { name: k }));
    out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

export function expandPath(p: string): string {
  const t = (p ?? '').trim();
  if (!t) throw new HttpError(400, T('pathEmpty'));
  const expanded = t === '~' || t.startsWith('~/') ? join(homedir(), t.slice(1)) : t;
  if (!isAbsolute(expanded)) throw new HttpError(400, T('pathNotAbsolute', { path: t }));
  return resolve(expanded);
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** How much of a transcript to read while looking for its first prompt. */
const PROMPT_CHUNK = 64 * 1024;
const PROMPT_SCAN_MAX = 4 * 1024 * 1024;

/** The text of a user message that is a real prompt (not meta or a tool result). */
function promptText(m: RawMessage): string {
  if (m.type !== 'user' || m.isMeta || m.isCompactSummary || m.isSidechain) return '';
  const content = m.message?.content;
  if (typeof content === 'string') return content.trim() ? content : '';
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const b of content as { type?: string; text?: string }[]) {
    if (b?.type === 'tool_result') return '';
    if (b?.type === 'text' && typeof b.text === 'string') parts.push(b.text);
  }
  const text = parts.join('');
  return text.trim() ? text : '';
}

/**
 * The first prompt in a transcript, as written. The SDK's `firstPrompt` has
 * its newlines replaced with spaces and is cut at 200 characters, so a
 * "Title:" line can no longer be told apart from the body: read the file.
 */
function firstPromptOf(id: string, cwd: string): string {
  const file = findTranscript(id, cwd);
  if (!file) return '';
  let fd: number | undefined;
  try {
    fd = openSync(file, 'r');
    const decoder = new StringDecoder('utf8');
    let rest = '';
    for (let read = 0; read < PROMPT_SCAN_MAX; ) {
      const buf = Buffer.alloc(PROMPT_CHUNK);
      const n = readSync(fd, buf, 0, buf.length, read);
      if (!n) {
        rest += decoder.end();
        break;
      }
      read += n;
      rest += decoder.write(buf.subarray(0, n));
      const lines = rest.split('\n');
      rest = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        let msg: RawMessage;
        try {
          msg = JSON.parse(line) as RawMessage;
        } catch {
          continue;
        }
        const text = promptText(msg);
        if (text) return text;
      }
    }
  } catch {
    return '';
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return '';
}

/** What Claude Code notes about a subagent in its `agent-<id>.meta.json`. */
interface SubagentMeta {
  /** The name it was launched with (the Agent tool's `description`). */
  description?: string;
  /** Set when it completes (newer Claude Code). */
  finished?: boolean;
  stoppedByUser?: boolean;
}

/**
 * The meta files Claude Code writes beside subagent transcripts, by agent id.
 * The session's folder is found by id: it is named after the directory the
 * session started in, which may not be its cwd now.
 */
function subagentMetas(id: string, cwd: string): Map<string, SubagentMeta> {
  const projects = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects');
  let dir = join(transcriptPath(id, cwd).slice(0, -'.jsonl'.length), 'subagents');
  if (!cwd || !existsSync(dir)) {
    let found = '';
    try {
      for (const p of readdirSync(projects)) {
        const d = join(projects, p, id, 'subagents');
        if (existsSync(d)) {
          found = d;
          break;
        }
      }
    } catch {
      // no projects folder
    }
    dir = found;
  }
  const out = new Map<string, SubagentMeta>();
  if (!dir) return out;
  let files: string[] = [];
  try {
    files = readdirSync(dir);
  } catch {
    return out;
  }
  for (const f of files) {
    const m = /^agent-(.+)\.meta\.json$/.exec(f);
    if (!m) continue;
    try {
      const raw = JSON.parse(readFileSync(join(dir, f), 'utf8')) as Record<string, unknown>;
      const meta: SubagentMeta = {};
      if (typeof raw.description === 'string' && raw.description.trim()) meta.description = raw.description.trim();
      if (raw.finished === true) meta.finished = true;
      if (raw.stoppedByUser === true) meta.stoppedByUser = true;
      out.set(m[1]!, meta);
    } catch {
      // unreadable or half-written
    }
  }
  return out;
}

/**
 * How long a subagent with no `finished` mark may go without writing and still
 * count as running: older Claude Code never marks one finished.
 */
const SUBAGENT_QUIET_MS = 30 * 60_000;

export class Manager implements SessionHost, SessionToolHost {
  private sessions = new Map<string, Session>();
  private infos = new Map<string, SDKSessionInfo>();
  private agents = new Map<string, ActiveAgent>();
  /** Which program holds each external claude process, by pid. */
  private holders = new Map<number, Holder>();
  /** For sessions busy elsewhere: whether the transcript shows the turn has ended. */
  /** Last real message per session, read off the transcript when its stamp changes. */
  private messageAt = new Map<string, { stamp: string; at: number }>();
  private turns = new Map<string, { stamp: string; ended: boolean; modified: number; tasks?: BackgroundTask[] }>();
  private lastTurnEnded = new Map<string, boolean>();
  private checkingTurns = new Set<string>();
  private draining = false;
  /** Shutting down: new messages are held for the next binaryd. */
  closing = false;
  private hurry = false;
  /** The account's plan usage (5-hour, weekly windows), as last read. */
  private usage?: PlanUsage;
  private usageReading?: Promise<PlanUsage | undefined>;
  /** Plan usage of the other agents' accounts (Codex, Antigravity), by agent. */
  private agentUsage: { codex?: PlanUsage; agy?: PlanUsage } = {};
  private codexReading?: Promise<PlanUsage | undefined>;
  private agyReading?: Promise<PlanUsage | undefined>;
  private subagentCounts = new Map<string, number>();
  private pendingTitles = new Map<string, string>();
  private pendingTags = new Map<string, string>();
  /** Sessions a client took over from the program running them (see takeover). */
  private takenOver = new Set<string>();
  private global = new Set<Subscriber>();
  private multi = new Set<Subscriber>();
  readonly registry: AgentRegistry;
  readonly sdk?: SdkUpdates;
  readonly upgrader: AgentUpgrader;
  claudeVersion: string;
  private refreshAgentsList = false;
  private dirty = new Set<string>();
  private timers: NodeJS.Timeout[] = [];
  private listing = false;
  private polling = false;
  private agentsOk = true;
  private desktop: DesktopLinks;
  private dirChecks = new Map<string, { exists: boolean; at: number }>();
  private lister = new SessionLister();
  private searcher = new SessionSearch();
  private probe: CommandProbe;
  /** Slash commands only a terminal can run, as sessions' init messages name them. */
  private terminalCommands = new Set<string>();
  private tempDirs: string[];
  readonly push?: Push;
  readonly logFn: (msg: string) => void;

  constructor(
    readonly cfg: Config,
    readonly store: Store,
    readonly opts: ManagerOptions,
  ) {
    this.logFn = opts.log ?? ((m) => console.log(`${new Date().toISOString()} ${m}`));
    this.push = loadPush(cfg, this.logFn);
    this.claudeVersion = opts.claudeVersion;
    this.registry = new AgentRegistry(cfg, opts.env, () => {
      this.refreshAgentsList = true;
      this.broadcastGlobal(event('agents', { agents: this.agentInfo() }), true);
    }, id => this.markDirty(id));
    if (opts.runtimeId && opts.claudeBundled) {
      this.sdk = managedSdk(cfg, opts.runtimeId, () => {
        this.broadcastGlobal(event('agents', { agents: this.agentInfo() }), true);
      });
    }
    this.upgrader = new AgentUpgrader(opts.env, {
      resolveContext: (a) => ({
        cfg: this.cfg,
        claudeBin: this.opts.claudeBin,
        claudePath: this.opts.claudePath,
        claudeBundled: this.opts.claudeBundled,
        status: a === 'claude' ? (this.registry.enabled('claude') ? 'ready' : 'disabled') : this.registry.info[a].status,
      }),
      currentVersion: (a) => (a === 'claude' ? this.claudeVersion : this.registry.info[a].version),
      probeVersion: async (a, bin) => {
        if (a === 'claude') {
          const v = await claudeVersion(bin, this.opts.env);
          if (v) this.claudeVersion = v;
          return this.claudeVersion;
        }
        await this.registry.refresh(a, true);
        return this.registry.info[a].version;
      },
      onChange: () => {
        this.broadcastGlobal(event('agents', { agents: this.agentInfo() }), true);
      },
      log: (m) => this.log(m),
      timeoutMs: opts.upgradeTimeoutMs,
    });
    this.desktop = new DesktopLinks(opts.desktopDir);
    this.tempDirs = opts.tempDirs ?? tempRoots();
    this.probe = new CommandProbe((cwd) => this.probeOptions(cwd), this.logFn);
  }

  agentInfo(): AgentInfo[] {
    return [
      {
        id: 'claude',
        status: this.registry.enabled('claude') ? 'ready' : 'disabled',
        version: this.claudeVersion,
        models: this.models() as AgentInfo['models'],
        effortLevels: EFFORT_LEVELS,
        permissionModes: this.permissionModes(),
        canFork: true,
        upgrade: this.sdk?.info ?? this.upgrader.stateFor('claude', this.claudeVersion),
      },
      { ...this.registry.info.codex, upgrade: this.upgrader.stateFor('codex', this.registry.info.codex.version) },
      { ...this.registry.info.agy, upgrade: this.upgrader.stateFor('agy', this.registry.info.agy.version) },
    ];
  }

  private agentSessions(a: Agent) {
    return [...this.sessions.values()].filter(s => (backend(s.id) ?? 'claude') === a);
  }

  private readonly remote = new Map<string, Summary>();

  // Approvals, queued follow-ups and non-ambient background work must
  // stay with their original SDK / RPC connection, even between turns.
  private busy(s: Session): boolean {
    return !!(s.queued.length || s.busyTasks || s.awaitingTaskTurn || s.pendingCount || ['running', 'starting', 'waiting'].includes(s.state) ||
      (s instanceof AgentSession && (s.swarm?.running || s.swarm?.waiting)));
  }

  runtimeBusy(): string[] {
    return [...this.sessions.values()].filter(s => this.busy(s)).map(s => s.id);
  }

  installingAgent(): boolean {
    return this.agentInfo().some(a => this.upgrader.isUpgrading(a.id));
  }

  async closeIdle(ids?: string[]): Promise<void> {
    const busy = new Set(this.runtimeBusy());
    await Promise.all([...this.sessions.values()]
      .filter(s => (!ids || ids.includes(s.id)) && !busy.has(s.id) && (s.live || s instanceof AgentSession))
      .map(s => s.stop()));
  }

  // A read-only warmup indexes transcripts without writing tags or titles.
  // Revisit those entries after the authoritative store has been loaded.
  finishWarmup(): void {
    for (const info of this.infos.values()) {
      if (this.remote.has(info.sessionId)) continue;
      this.captureTitle(info);
      void this.applyStoredTag(info);
    }
  }

  setRemote(summaries: Summary[]): void {
    const removed = new Set(this.remote.keys());
    for (const sum of summaries) {
      removed.delete(sum.id);
      if (JSON.stringify(this.remote.get(sum.id)) === JSON.stringify(sum)) continue;
      this.remote.set(sum.id, sum);
      this.markDirty(sum.id);
    }
    for (const id of removed) {
      this.remote.delete(id);
      // The previous owner's process can still be in the last agent poll.
      // It has already stopped, so don't advertise it as an external holder.
      this.agents.delete(id);
      this.markDirty(id);
    }
  }

  private busySessions(a: Agent) {
    return this.agentSessions(a).filter(s => this.busy(s));
  }

  async configureAgent(value: string, enabled: boolean) {
    const a = asAgent(value);
    if (typeof enabled !== 'boolean') throw new HttpError(400, T('unknownAgent'));
    if (this.upgrader.isUpgrading(a) || (a === 'claude' && this.sdk?.busy)) throw new HttpError(409, T('agentUpgrading', { agent: a }));
    const sessions = this.agentSessions(a);
    if (!enabled && (this.busySessions(a).length || [...this.remote.keys()].some(id => (backend(id) ?? 'claude') === a))) {
      throw new HttpError(409, T('agentBusy'));
    }
    this.registry.configure(a, enabled);
    if (!enabled) await Promise.all(sessions.map(s => s.stop()));
    return this.agentInfo();
  }

  async checkAgentUpdate(value?: string, force = false): Promise<AgentInfo[]> {
    const check = (a: Agent) => a === 'claude' && this.sdk ? this.sdk.run('check', force) : this.upgrader.checkUpdate(a, force);
    if (value !== undefined) {
      await check(asAgent(value));
    } else {
      const agents = (['claude', 'codex', 'agy'] as Agent[]).filter(a => this.registry.enabled(a));
      await Promise.all(agents.map(check));
    }
    return this.agentInfo();
  }

  async upgradeAgent(value: string): Promise<AgentInfo[]> {
    const a = asAgent(value);
    if (a === 'claude' && this.sdk) {
      if (this.sdk.busy) throw new HttpError(409, T('upgradeInProgress'));
      void this.sdk.run('install');
      return this.agentInfo();
    }
    if (this.upgrader.isUpgrading(a)) throw new HttpError(409, T('upgradeInProgress'));
    const resolved = this.upgrader.resolve(a);
    if (!resolved.supported) throw new HttpError(400, resolved.reason ?? T('upgradeUnsupported'));
    // Each live session owns its CLI process. Only the catalog is reconnected
    // by probeVersion after installation. Never stop sessions to update a CLI.
    void this.upgrader.startUpgrade(a);
    return this.agentInfo();
  }

  cancelAgentUpgrade(value: string): AgentInfo[] {
    const a = asAgent(value);
    if (a === 'claude' && this.sdk) this.sdk.cancel();
    else this.upgrader.cancel(a);
    return this.agentInfo();
  }

  log(msg: string): void {
    this.logFn(msg);
  }

  get defaultMode(): string {
    return this.cfg.data.defaultPermissionMode || 'auto';
  }

  permissionModes(): string[] {
    return this.cfg.data.allowBypassPermissions ? PERMISSION_MODES : PERMISSION_MODES.filter((m) => m !== 'bypassPermissions');
  }

  models(): unknown[] {
    return this.store.models() ?? FALLBACK_MODELS;
  }

  /**
   * Models as a starting process reports them. binaryd never starts claude
   * just to ask: with no session running, the last list read stays.
   */
  onStarted(s: Session, models: unknown[] | undefined): void {
    // Remember a successful Claude resume even if it ends before context usage arrives.
    const rec = this.store.get(s.id);
    if (!backend(s.id) && !rec?.created && rec?.agentSource !== 'Binary' && this.infos.has(s.id)) {
      this.store.update(s.id, r => { r.agentSource = 'Binary'; });
      this.markDirty(s.id);
    }
    if (!this.closing && models?.length && this.store.setModels(models)) {
      this.broadcastGlobal(event('models', { models }));
    }
  }

  onTerminalCommands(names: string[]): void {
    this.terminalCommands = new Set(names);
  }

  /**
   * Slash commands for a session (its live process's list), or for a folder:
   * the session's, else the one given (a session not created yet).
   */
  async commands(id: string | undefined, cwd: string | undefined): Promise<Command[]> {
    const s = id ? this.session(id) : undefined;
    if (id && !s) throw new HttpError(404, T('sessionNotFound'));
    if (s instanceof AgentSession) return s.agentCommands();
    const dir = (id && this.cwdFor(id)) || s?.cwd || (cwd && expandPath(cwd)) || homedir();
    const list = s?.slashCommands ?? (await this.probe.read(dir));
    const out = toCommands(list, this.terminalCommands);
    if (!s) return out;
    // A session's /mcp is Binary's own: the client lists its servers and
    // reconnects them (Claude Code's needs a terminal).
    return [...out.filter((c) => c.name !== 'mcp'), { name: 'mcp', description: T('mcpCommand'), builtin: true }];
  }

  /**
   * A session's MCP servers as its live process reports them, without
   * Binary's own session tools. No process: none, as they connect when the
   * session next runs.
   */
  async mcpServers(id: string): Promise<{ live: boolean; servers: McpServer[] }> {
    const s = this.session(id);
    if (!s) throw new HttpError(404, T('sessionNotFound'));
    if (s instanceof AgentSession || !s.live) return { live: false, servers: [] };
    const list = await s.mcpStatus();
    const servers = list
      .filter((m) => m.name !== SESSION_TOOL_SERVER)
      .map((m) => ({
        name: m.name,
        status: m.status,
        ...(m.error && { error: m.error }),
        ...(m.scope && { scope: m.scope }),
        tools: m.tools?.length ?? 0,
      }));
    return { live: true, servers };
  }

  async reconnectMcp(id: string, name: string): Promise<void> {
    const s = this.session(id);
    if (!s) throw new HttpError(404, T('sessionNotFound'));
    await s.reconnectMcp(name);
  }

  /** A process that only starts up and answers (no prompt, no model call). */
  private probeOptions(cwd: string): Options {
    return {
      cwd,
      env: this.opts.env,
      systemPrompt: { type: 'preset', preset: 'claude_code' },
      ...(this.opts.claudePath ? { pathToClaudeCodeExecutable: this.opts.claudePath } : {}),
    };
  }

  // ------------------------------------------------------------ loops

  async start(): Promise<void> {
    await Promise.all([this.refreshList(), this.refreshAgents()]);
    this.refreshDesktop();
    const every = (ms: number, fn: () => unknown) => {
      const t = setInterval(() => void fn(), ms);
      t.unref();
      this.timers.push(t);
    };
    every(4000, () => this.refreshList());
    every(3000, () => this.refreshAgents());
    every(10_000, () => this.refreshDesktop());
    every(200, () => this.flushDirty());
    every(1000, () => this.tick());
    every(30_000, () => this.reap());
    // The text index takes a few seconds to build: start it before the first search.
    const warm = setTimeout(() => this.searcher.warm(), 2_000);
    warm.unref();
    this.timers.push(warm);
  }

  /** Refreshes the stored-session list and marks what changed. */
  async refreshList(): Promise<void> {
    if (this.listing) return;
    this.listing = true;
    try {
      const infos = await this.lister.list();
      const next = new Map(infos.map((i) => [i.sessionId, i]));
      const changed: SDKSessionInfo[] = [];
      for (const info of next.values()) {
        const old = this.infos.get(info.sessionId);
        if (
          !old ||
          old.lastModified !== info.lastModified ||
          old.fileSize !== info.fileSize ||
          old.summary !== info.summary ||
          old.tag !== info.tag
        ) {
          changed.push(info);
        }
      }
      const removed = [...this.infos.keys()].filter((id) => !next.has(id));
      this.infos = next;
      for (const info of changed) {
        this.markDirty(info.sessionId);
        if (this.pendingTitles.get(info.sessionId) === info.customTitle) this.pendingTitles.delete(info.sessionId);
        if (this.pendingTags.get(info.sessionId) === (info.tag ?? '')) this.pendingTags.delete(info.sessionId);
        const s = this.sessions.get(info.sessionId);
        if (s && !s.cwd && info.cwd) s.cwd = info.cwd;
        this.noteMessageTime(info);
        if (!this.store.active || this.remote.has(info.sessionId)) continue;
        this.captureTitle(info);
        await this.applyStoredTag(info);
      }
      for (const id of removed) this.markDirty(id);
      this.store.pruneSeen((id) => !!backend(id) || next.has(id) || this.store.get(id) !== undefined);
      // Counting subagents reads one directory per session; don't hold the list on it.
      if (changed.length) this.countQueue.push(...changed);
      void this.drainCounts();
    } catch (err) {
      this.log(`listSessions failed: ${(err as Error).message}`);
    } finally {
      this.listing = false;
    }
  }

  private noteMessageTime(info: SDKSessionInfo): void {
    const stamp = `${info.lastModified}:${info.fileSize ?? ''}`;
    if (this.messageAt.get(info.sessionId)?.stamp === stamp) return;
    const file = findTranscript(info.sessionId, info.cwd ?? '');
    this.messageAt.set(info.sessionId, { stamp, at: file ? lastMessageAt(file) : 0 });
  }

  /**
   * Keeps the title once: a parsed one from the first prompt, or a rename made
   * in another program. Without this every list re-derived the title from
   * info.summary, so an updated summary renamed the session under the user.
   */
  private captureTitle(info: SDKSessionInfo): void {
    const id = info.sessionId;
    const stored = this.store.get(id)?.title?.trim();
    const custom = info.customTitle?.trim();
    if (custom) {
      // A rename in the desktop app is the newest name: mirror it, or the
      // title stored from the first prompt would hide it forever.
      if (!this.pendingTitles.has(id) && custom !== stored) {
        this.store.update(id, (r) => (r.title = custom));
        this.markDirty(id);
      }
      return;
    }
    if (stored || this.pendingTitles.has(id) || !info.firstPrompt) return;
    // The transcript first: firstPrompt has its newlines flattened already.
    const title = titleFromPrompt(firstPromptOf(id, info.cwd ?? '') || info.firstPrompt);
    if (!title) return;
    this.store.update(id, (r) => {
      if (!r.title?.trim()) r.title = title;
    });
    this.markDirty(id);
  }

  /** A tag chosen before the transcript existed is written once it does. */
  private async applyStoredTag(info: SDKSessionInfo): Promise<void> {
    const rec = this.store.get(info.sessionId);
    if (rec?.tag === undefined) return;
    try {
      await tagSession(info.sessionId, rec.tag || null);
      this.store.update(info.sessionId, (r) => delete r.tag);
    } catch (err) {
      this.log(`tagSession ${info.sessionId}: ${(err as Error).message}`);
    }
  }

  private countQueue: SDKSessionInfo[] = [];
  private counting = false;

  private async drainCounts(): Promise<void> {
    if (this.counting) return;
    this.counting = true;
    try {
      while (this.countQueue.length) await this.refreshSubagentCounts(this.countQueue.splice(0, 64));
    } finally {
      this.counting = false;
    }
  }

  private async refreshSubagentCounts(infos: SDKSessionInfo[]): Promise<void> {
    const queue = [...infos];
    const worker = async () => {
      for (let info = queue.shift(); info; info = queue.shift()) {
        try {
          const ids = await listSubagents(info.sessionId);
          if ((this.subagentCounts.get(info.sessionId) ?? 0) !== ids.length) {
            this.subagentCounts.set(info.sessionId, ids.length);
            this.markDirty(info.sessionId);
          }
        } catch {
          // no subagents directory
        }
      }
    };
    await Promise.all(Array.from({ length: 8 }, worker));
  }

  /** Which sessions Claude Code reports as running on this machine. */
  async refreshAgents(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      const list = await activeAgents(this.opts.env);
      const next = new Map(list.map((a) => [a.sessionId, a]));
      if (list.some((a) => !this.holders.has(a.pid))) {
        const table = await processTable();
        for (const a of list) if (!this.holders.has(a.pid)) this.holders.set(a.pid, holderOf(a.pid, table));
      }
      const pids = new Set(list.map((a) => a.pid));
      for (const pid of this.holders.keys()) if (!pids.has(pid)) this.holders.delete(pid);
      for (const id of new Set([...next.keys(), ...this.agents.keys()])) {
        const a = this.agents.get(id);
        const b = next.get(id);
        if (a?.status !== b?.status || a?.pid !== b?.pid) this.markDirty(id);
      }
      this.agents = next;
      this.agentsOk = true;
      // A taken-over holder keeps no say once its turn is over.
      for (const id of [...this.takenOver]) if (next.get(id)?.status !== 'busy') this.takenOver.delete(id);
      for (const id of this.turns.keys()) if (next.get(id)?.status !== 'busy') this.turns.delete(id);
      for (const a of list) if (a.status === 'busy') void this.checkTurn(a.sessionId);
      void this.drainQueues();
    } catch (err) {
      if (this.agentsOk) this.log(`reading running claude sessions failed: ${(err as Error).message}`);
      this.agentsOk = false;
    } finally {
      this.polling = false;
    }
  }

  /**
   * `claude agents` calls a session busy while anything runs in it, including
   * a background shell (a dev server, a watcher) long after the turn ended.
   * The transcript tells the two apart: a turn has ended when its last message
   * is a reply with no tool call pending, and nothing was written for a while.
   */
  private async checkTurn(id: string): Promise<void> {
    if (this.checkingTurns.has(id)) return;
    this.checkingTurns.add(id);
    try {
      const info = await getSessionInfo(id);
      if (!info) return;
      const stamp = `${info.lastModified}:${info.fileSize ?? ''}`;
      const known = this.turns.get(id);
      // Still being written: the turn can't count as ended yet, so skip the read.
      if (Date.now() - info.lastModified < TURN_SETTLE_MS) {
        if (known && known.stamp !== stamp) this.turns.delete(id);
      } else if (known?.stamp !== stamp) {
        const msgs = (await getSessionMessages(id)) as unknown as RawMessage[];
        const last = msgs.findLast((m) => (m.type === 'user' || m.type === 'assistant') && !m.parent_tool_use_id);
        const content = last?.message?.content;
        const ended = last?.type === 'assistant' && Array.isArray(content) && !content.some((b) => (b as { type?: string }).type === 'tool_use');
        // What keeps it busy once the turn is over: the process doesn't say, the transcript does.
        const tasks = ended ? this.externalTasks(id, info.cwd ?? '') : undefined;
        this.turns.set(id, { stamp, ended, modified: info.lastModified, ...(tasks?.length && { tasks }) });
        this.markDirty(id);
      }
      const ended = this.turnEnded(id);
      if (ended !== this.lastTurnEnded.get(id)) {
        this.lastTurnEnded.set(id, ended);
        this.markDirty(id);
        if (ended) void this.drainQueues();
      }
    } catch {
      // unreadable for now; keep the last answer
    } finally {
      this.checkingTurns.delete(id);
    }
  }

  private externalTasks(id: string, cwd: string): BackgroundTask[] {
    const file = findTranscript(id, cwd);
    if (!file) return [];
    try {
      return runningTasks(readFileSync(file, 'utf8'), this.agents.get(id)?.startedAt ?? 0);
    } catch {
      return [];
    }
  }

  private turnEnded(id: string): boolean {
    const t = this.turns.get(id);
    return !!t && t.ended && Date.now() - t.modified > TURN_SETTLE_MS;
  }

  /** Whether another program is in the middle of a turn on this session. */
  busyElsewhere(id: string): boolean {
    if (this.takenOver.has(id)) return false;
    const agent = this.agents.get(id);
    const s = this.sessions.get(id);
    const ours = s && (s.live || Date.now() - s.lastExit < 10_000);
    return !!agent && !ours && agent.status === 'busy' && !this.turnEnded(id);
  }

  /**
   * Takes a session from the program holding it: marks that holder as taken
   * over, ends the turn it runs (SIGINT, as Ctrl-C there would) and makes this
   * server the holder, so later sends start our own process instead of
   * queueing and an interrupt is no longer rejected.
   */
  takeover(id: string): TakeoverResult {
    const s = this.session(id);
    if (!s) throw new HttpError(404, T('sessionNotFound'));
    if (s instanceof AgentSession) {
      const why = this.cannotRun(id);
      if (why) throw new HttpError(409, why);
      s.owned = true;
      // Imported sessions need fresh confirmation after each daemon restart.
      if (this.store.get(id)?.created) this.store.update(id, r => { delete r.requiresHandoff; });
      this.markDirty(id);
      void this.drainQueues();
      return {};
    }
    const agent = this.agents.get(id);
    const ours = s.live || Date.now() - s.lastExit < 10_000;
    if (!agent || ours) return {};
    const why = this.cannotRun(id);
    if (why) throw new HttpError(409, why);
    const running = agent.status === 'busy' && !this.turnEnded(id);
    // Mark before signalling: a message sent while the other turn winds down
    // must start ours rather than queue behind it again.
    this.takenOver.add(id);
    this.turns.delete(id);
    const interrupted = running ? this.endExternalTurn(id, agent) : false;
    const holder = this.holders.get(agent.pid) ?? 'other';
    this.log(`session ${id}: taken over from ${holder} (pid ${agent.pid})${interrupted ? ', turn interrupted' : ''}`);
    this.markDirty(id);
    void this.drainQueues();
    return { former: { holder, pid: agent.pid, interrupted } };
  }

  /** Stops the current turn: ours, or the one a taken-over program still runs. */
  async interrupt(id: string): Promise<void> {
    const s = this.session(id);
    if (!s) throw new HttpError(404, T('sessionNotFound'));
    if (s.live) {
      await s.interrupt();
      return;
    }
    if (!this.takenOver.has(id)) throw new NotLiveError();
    // The takeover already ended that turn; signal again in case it ignored it.
    const agent = this.agents.get(id);
    if (agent && agent.status === 'busy' && !this.turnEnded(id)) this.endExternalTurn(id, agent);
  }

  /** Ends the turn another program runs: SIGINT is what Ctrl-C does there. */
  private endExternalTurn(id: string, agent: ActiveAgent): boolean {
    if (agent.pid <= 1) return false; // never signal init or a bogus pid
    try {
      process.kill(agent.pid, 'SIGINT');
      return true;
    } catch (err) {
      this.log(`session ${id}: interrupting pid ${agent.pid} failed: ${(err as Error).message}`);
      return false;
    }
  }

  /**
   * Holds a message until the other program's turn ends, or while binaryd
   * shuts down until the next one starts; see drainQueues.
   */
  enqueue(id: string, text: string, images: ImageInput[]): string {
    const s = this.session(id);
    if (!s) throw new HttpError(404, T('sessionNotFound'));
    const item = { id: randomUUID(), text, images, at: new Date().toISOString() };
    s.queued.push(item);
    this.log(`session ${id}: message queued until ${this.closing ? 'binaryd restarts' : "the other program's turn ends"}`);
    this.markDirty(id);
    return item.id;
  }

  async stopTask(id: string, taskId: string): Promise<void> {
    const s = this.sessions.get(id);
    if (!s || !(await s.stopTask(taskId))) throw new HttpError(404, T('taskNotFound'));
  }

  async taskOutput(id: string, taskId: string) {
    const s = this.session(id);
    if (!s) throw new HttpError(404, T('sessionNotFound'));
    if (!/^[\w-]+$/.test(taskId)) throw new HttpError(404, T('taskOutputUnavailable'));
    if (backend(id) === 'agy') {
      const output = await readAgyTaskOutput(this.registry.environment, s instanceof AgentSession ? s.native : id.slice(4), taskId);
      if (output) return output;
      throw new HttpError(404, T('taskOutputUnavailable'));
    }
    const cwd = s.cwd || this.cwdFor(id);
    const standard = `claude-${process.getuid?.() ?? 'user'}`;
    const custom = this.store.get(id)?.env?.CLAUDE_CODE_TMPDIR || this.opts.env.CLAUDE_CODE_TMPDIR;
    const roots = custom ? [custom, join(custom, standard), join('/tmp', standard)] : [join('/tmp', standard)];
    const slug = cwd.replace(/[^a-zA-Z0-9]/g, '-');
    for (const root of roots) {
      const output = await readTaskOutput(root, slug, id, taskId);
      if (output) return output;
    }
    // A resumed session may still be stored under its original project.
    const transcript = findTranscript(id, cwd);
    const project = transcript ? basename(dirname(transcript)) : '';
    if (project && project !== slug) {
      for (const root of roots) {
        const output = await readTaskOutput(root, project, id, taskId);
        if (output) return output;
      }
    }
    throw new HttpError(404, T('taskOutputUnavailable'));
  }

  cancelQueued(id: string, qid: string): void {
    const s = this.sessions.get(id);
    const i = s?.queued.findIndex((q) => q.id === qid) ?? -1;
    if (!s || i < 0) throw new HttpError(404, T('queuedNotFound'));
    s.queued.splice(i, 1);
    this.markDirty(id);
  }

  /** Sends queued messages whose session is no longer busy elsewhere, in order. */
  async drainQueues(): Promise<void> {
    if (this.draining || this.closing) return;
    this.draining = true;
    try {
      for (const s of this.sessions.values()) {
        if (!s.queued.length || this.busyElsewhere(s.id)) continue;
        if (s instanceof AgentSession) {
          if (s.busy || s.state === 'error' || !s.owned || !this.registry.enabled(s.agent)) continue;
          const item = s.queued.shift()!;
          this.markDirty(s.id);
          void s.send(item.text, item.images).catch(err => {
            s.queued.unshift(item);
            this.markDirty(s.id);
            this.log(String(err));
          });
          continue;
        }
        for (const item of s.queued.splice(0)) {
          this.markDirty(s.id);
          await s.send(item.text, item.images).catch((err) => this.log(`session ${s.id}: sending a queued message failed: ${(err as Error).message}`));
        }
      }
    } finally {
      this.draining = false;
    }
  }

  onTurnEnd(s: Session): void {
    if (s instanceof AgentSession) {
      if (s.queued.length) setImmediate(() => void this.drainQueues());
      if (s.agent === 'codex') {
        const u = this.agentUsage.codex;
        if (!u || Date.now() - Date.parse(u.at) > 120_000) void this.codexUsage();
      } else if (s.agent === 'agy') {
        const u = this.agentUsage.agy;
        if (!u || Date.now() - Date.parse(u.at) > 120_000) void this.agyUsage();
      }
      return;
    }
    if (s.context) this.store.update(s.id, (r) => (r.context = s.context));
    // Plan usage moves with every turn; re-read it now and then.
    if (!this.usage || Date.now() - Date.parse(this.usage.at) > 120_000) void this.planUsage(true);
  }

  /**
   * Last known plan usage. It is read again (through a live process) when a
   * turn ends, or when a client asks with refresh; a
   * client polling only gets the cached reading.
   */
  async planUsage(refresh = false, allowProbe = false): Promise<PlanUsage | undefined> {
    // Codex's limits come over a connection already open, so polling may read them.
    const cu = this.agentUsage.codex;
    if (!cu || Date.now() - Date.parse(cu.at) > 300_000) void this.codexUsage();
    const au = this.agentUsage.agy;
    if (!au || Date.now() - Date.parse(au.at) > 300_000) void this.agyUsage();
    if (!refresh) return this.usage;
    this.usageReading ??= this.readUsage(allowProbe).finally(() => (this.usageReading = undefined));
    return this.usageReading;
  }

  cachedUsage(): PlanUsage | undefined {
    return this.usage;
  }

  /** A draining Claude process may be the only one with a plan reading. */
  importUsage(u?: PlanUsage): void {
    if (!u?.available || !u.windows.length || !this.registry.enabled('claude')) return;
    if (this.usage && this.usage.at >= u.at) return;
    this.usage = u;
    this.broadcastGlobal(event('usage', { usage: u }));
  }

  /** Other agents' plan usage, when known; sent beside Claude's `usage`. */
  cachedAgentUsage(): { codex?: PlanUsage; agy?: PlanUsage } | undefined {
    return this.agentUsage.codex || this.agentUsage.agy ? this.agentUsage : undefined;
  }

  /** Reads Codex's limits again; a failed read keeps the last good one. */
  async codexUsage(): Promise<PlanUsage | undefined> {
    this.codexReading ??= this.registry.codexUsage().then((u) => {
      if (u && (u.available || !this.agentUsage.codex)) {
        this.agentUsage.codex = u;
        this.broadcastGlobal(event('agentUsage', { agent: 'codex', usage: u }));
      }
      return this.agentUsage.codex;
    }).finally(() => (this.codexReading = undefined));
    return this.codexReading;
  }

  /** Reads Antigravity's limits again; a failed read keeps the last good one. */
  async agyUsage(): Promise<PlanUsage | undefined> {
    this.agyReading ??= this.registry.agyUsage().then((u) => {
      if (u && (u.available || !this.agentUsage.agy)) {
        this.agentUsage.agy = u;
        this.broadcastGlobal(event('agentUsage', { agent: 'agy', usage: u }));
      }
      return this.agentUsage.agy;
    }).finally(() => (this.agyReading = undefined));
    return this.agyReading;
  }

  // ------------------------------------------------------------ layout

  /** Pinned, archived, group order and projects, as clients last set them. */
  layout(): Layout {
    return this.store.layout();
  }

  /**
   * Sets the given fields. Each carries the time the client changed it
   * (`at`, its clock, ms; now when left out): a field older than the one
   * stored is ignored, so a client that was offline can't undo newer changes.
   */
  updateLayout(req: LayoutUpdate): Layout {
    const l = this.store.layout();
    let changed = false;
    const stamp = (f: keyof LayoutStamps) => {
      const at = typeof req.at?.[f] === 'number' && Number.isFinite(req.at[f]) ? req.at[f] : Date.now();
      if (at < l.at[f]) return false;
      l.at[f] = at;
      return (changed = true);
    };
    for (const f of LAYOUT_FIELDS) {
      const v = req[f];
      if (v === undefined) continue;
      if (!Array.isArray(v) || v.length > 10_000 || v.some((x) => typeof x !== 'string' || x.length > 500)) {
        throw new HttpError(400, T('layoutInvalid', { field: f }));
      }
      if (stamp(f)) l[f] = [...new Set(v)];
    }
    if (req.projects !== undefined) {
      const v = req.projects;
      const valid = Array.isArray(v) && v.length <= 1000 && JSON.stringify(v).length <= 1_000_000
        && v.every((p) => p !== null && typeof p === 'object' && !Array.isArray(p) && typeof p.id === 'string' && p.id.length <= 100);
      if (!valid) throw new HttpError(400, T('layoutInvalid', { field: 'projects' }));
      if (stamp('projects')) l.projects = v as Record<string, unknown>[];
    }
    if (changed) {
      this.store.setLayout(l);
      this.broadcastGlobal(event('layout', { layout: l }));
    }
    return l;
  }

  // Polling never launches a process. Only an explicit user refresh can
  // request a temporary, non-persistent SDK connection without a prompt.
  private async readUsage(allowProbe: boolean): Promise<PlanUsage | undefined> {
    let u: PlanUsage | undefined;
    // A long-running process can report a plan but no limits; ask the next one then.
    const settled = (x?: PlanUsage) => !!x && (x.available ? x.windows.length > 0 : !x.plan);
    for (const s of this.sessions.values()) {
      if (s instanceof AgentSession || !s.live) continue;
      const next = await s.planUsage();
      if (next) u = next;
      if (settled(u)) break;
    }
    if (allowProbe && !settled(u) && !this.closing && this.registry.enabled('claude')) {
      const options = { ...this.probeOptions(homedir()), persistSession: false, strictMcpConfig: true };
      try {
        const result = await withClaudeProbe(options, async q => {
          await q.initializationResult();
          return readPlanUsage(q);
        }, 20_000);
        if (result) u = result;
      } catch {
        this.log('Could not refresh Claude plan usage');
      }
    }
    // Keep a good reading over a half answer, unless the plan changed: the old windows no longer apply.
    if (u && (settled(u) || !this.usage || u.plan !== this.usage.plan)) {
      this.usage = u;
      this.broadcastGlobal(event('usage', { usage: u }));
    }
    return this.usage ?? u;
  }

  /** Parent links from the desktop app's session records. */
  refreshDesktop(): void {
    try {
      for (const id of this.desktop.refresh()) this.markDirty(id);
    } catch (err) {
      this.log(`reading desktop session records failed: ${(err as Error).message}`);
    }
  }

  private tick(): void {
    for (const s of this.sessions.values()) {
      if (s.subs.size) {
        void s.poll();
      } else if (s.loaded && !s.live && Date.now() - s.lastView > 5 * 60_000) {
        s.unload();
      }
    }
  }

  private reap(): void {
    const minutes = this.cfg.data.idleTimeoutMinutes;
    if (!minutes || minutes <= 0) return;
    for (const s of this.sessions.values()) {
      // Background work (a dev server, a monitor, a subagent) keeps it open.
      if (s.live && s.state === 'idle' && !this.busy(s) && Date.now() - s.lastActive > minutes * 60_000) {
        this.log(`session ${s.id} idle for ${minutes}m, stopping agent`);
        void s.stop();
      }
    }
  }

  /**
   * Stops binaryd's claude processes. Turns already running get up to graceMs
   * to end (one waiting for approval won't); messages arriving meanwhile are
   * queued. Whatever is still cut off (a turn, background tasks, queued
   * messages) is recorded for resumeInterrupted in the next binaryd.
   */
  async shutdown(graceMs = 0): Promise<void> {
    this.closing = true;
    for (const t of this.timers) clearInterval(t);
    this.sdk?.stop();
    this.upgrader.shutdown();
    this.registry.close();
    this.lister.close();
    this.searcher.close();
    const turning = () => [...this.sessions.values()].filter((s) => s.live && (s.state === 'running' || s.state === 'starting'));
    const deadline = Date.now() + graceMs;
    if (graceMs > 0 && turning().length) this.log(`waiting up to ${Math.round(graceMs / 1000)}s for ${turning().length} running turn(s) to end`);
    while (!this.hurry && Date.now() < deadline && turning().length) await new Promise((r) => setTimeout(r, 200));
    const cut: Interrupted[] = [];
    for (const s of this.sessions.values()) {
      const turn = s.live && (s.state === 'running' || s.state === 'starting' || s.state === 'waiting');
      const tasks = s.live ? [...s.tasks.values()].filter((t) => !t.ambient) : [];
      if (turn || tasks.length || s.queued.length) cut.push({ id: s.id, turn, tasks, queued: s.queued });
    }
    try {
      if (this.store.active) saveInterrupted(this.cfg.dir, cut);
      if (cut.length) this.log(`recorded ${cut.length} session(s) to resume after restart`);
    } catch (err) {
      this.log(`could not record sessions to resume: ${(err as Error).message}`);
    }
    await Promise.all([...this.sessions.values()].filter((s) => s.live || s instanceof AgentSession).map((s) => s.stop()));
    for (const sub of this.global) sub.close();
    this.store.flush();
  }

  /** Stop waiting for running turns (a second signal). */
  hurryShutdown(): void {
    this.hurry = true;
  }

  /**
   * Picks up what the previous binaryd cut off: each such session gets a note
   * on what happened, then its queued messages, in order.
   */
  async resumeInterrupted(): Promise<void> {
    const prev = takeInterrupted(this.cfg.dir);
    if (!prev) return;
    for (const r of prev.sessions) {
      const s = this.session(r.id);
      if (!s) continue;
      const queued = Array.isArray(r.queued) ? r.queued : [];
      const tasks = Array.isArray(r.tasks) ? r.tasks : [];
      const items = queued.filter((q) => q && typeof q.text === 'string').map((q) => ({ ...q, images: Array.isArray(q.images) ? q.images : [] }));
      // A native turn may already have had side effects. Never synthesize a
      // new prompt on restart, and wait for explicit handoff after a cut.
      if (s instanceof AgentSession) {
        if (r.turn) {
          s.owned = false;
          this.store.update(s.id, record => { record.requiresHandoff = true; });
        }
        s.queued.push(...items);
        this.markDirty(s.id);
        continue;
      }
      if (r.turn || tasks.length) {
        items.unshift({ id: randomUUID(), text: resumeNote({ ...r, tasks }, prev.stoppedAt), images: [], at: new Date().toISOString() });
      }
      s.queued.push(...items);
      this.markDirty(s.id);
      this.log(`session ${s.id}: resuming after restart (${r.turn ? 'turn cut off' : 'no turn'}, ${tasks.length} task(s), ${queued.length} queued)`);
    }
    await this.drainQueues();
  }

  // ------------------------------------------------------------ sessions

  /** The runtime object for a known session (stored transcript or Binary record). */
  session(id: string): Session | undefined {
    let s = this.sessions.get(id);
    if (s) return s;
    const info = this.infos.get(id);
    const rec = this.store.get(id);
    const a = backend(id);
    if (!info && !rec && !this.registry.threads.has(id)) return undefined;
    s = a ? new AgentSession(id, this, a, this.registry, this.store) : new Session(id, this);
    s.cwd = this.cwdFor(id);
    this.sessions.set(id, s);
    return s;
  }

  /** Whether Claude Code has stored this session (anywhere: its cwd may have changed). */
  private async transcriptExists(id: string, cwd: string): Promise<boolean> {
    if (this.infos.has(id) || existsSync(transcriptPath(id, cwd))) return true;
    try {
      return (await getSessionInfo(id)) !== undefined;
    } catch {
      return false;
    }
  }

  async queryOptions(s: Session): Promise<Options> {
    const rec = this.store.get(s.id);
    const cwd = this.cwdFor(s.id) || s.cwd;
    const why = this.cannotRun(s.id, cwd);
    if (why) throw new LocalizedError(why);
    s.cwd = cwd;
    const exists = await this.transcriptExists(s.id, cwd);
    const mode = this.modeFor(s.id);
    return {
      cwd,
      ...(exists ? { resume: s.id } : { sessionId: s.id }),
      ...(rec?.model && rec.model !== 'default' ? { model: rec.model } : {}),
      ...(rec?.effort ? { effort: rec.effort as EffortLevel } : {}),
      ...(rec?.fastMode !== undefined && { settings: { fastMode: rec.fastMode && this.supportsFast('claude', rec.model) } }),
      permissionMode: mode as PermissionMode,
      allowDangerouslySkipPermissions: this.cfg.data.allowBypassPermissions,
      // Without this the SDK uses a minimal prompt; match the CLI instead.
      systemPrompt: { type: 'preset', preset: 'claude_code' },
      includePartialMessages: true,
      env: { ...this.opts.env, ...(rec?.env ?? {}) },
      ...(this.opts.claudePath ? { pathToClaudeCodeExecutable: this.opts.claudePath } : {}),
      ...(!exists && rec?.title ? { title: rec.title } : {}),
      // Binary session metadata, title updates and proactive notifications.
      mcpServers: { [SESSION_TOOL_SERVER]: sessionTools(s.id, this) },
      allowedTools: SESSION_TOOLS,
      // Claude in Chrome: off in SDK mode unless asked for. Its tools need no
      // allow rule; the extension's own site permissions govern them.
      ...(this.cfg.data.chrome !== false ? { extraArgs: { chrome: null } } : {}),
      // Hook inputs carry the effort Claude Code applies to the turn, after its
      // own defaults and model limits: the only place an SDK host can read it.
      hooks: { PreToolUse: [{ hooks: [this.effortHook(s)] }], Stop: [{ hooks: [this.effortHook(s)] }] },
      // Clients list background tasks with a stop button each, so an
      // interrupt only ends the turn and leaves them running.
      perTaskStopAffordance: true,
    };
  }

  private effortHook(s: Session): HookCallback {
    return async (input) => {
      const level = input.agent_id ? undefined : input.effort?.level; // subagents have their own
      if (level && level !== s.appliedEffort) {
        s.appliedEffort = level;
        this.store.update(s.id, (r) => (r.appliedEffort = level));
        this.markDirty(s.id);
      }
      return {};
    };
  }

  /** get_session: a session's metadata, with its text rendered. */
  sessionInfo(id: string): Record<string, unknown> | undefined {
    const sum = this.summary(id);
    if (!sum) return undefined;
    const { title, cwd, gitBranch, worktree, model, lastModel, effort, permissionMode, state, tag, parentId, createdAt, updatedAt } = sum;
    const info = { id, title, cwd, gitBranch, worktree, model: model || lastModel, effort, permissionMode, state, group: tag, parentSessionId: parentId, createdAt, updatedAt };
    return JSON.parse(encode(info, 'en')) as Record<string, unknown>;
  }

  readonly notices = new Notices();

  notifyUser(id: string, input: unknown): string {
    if (this.closing || !this.sessions.has(id) || this.remote.has(id)) throw Error('Inactive session');
    return this.notices.request(id, input, n => {
      this.emitNotice(n);
      this.push?.agent(n, this.store.active ? this.store.unread().length : undefined);
    });
  }

  emitNotice(n: Notice) {
    if (!this.store.addNotification(n)) return;
    this.broadcastGlobal(this.inboxEvent());
    if (Date.now() - n.at < 30_000) this.broadcastGlobal(event('agentNotification', n));
  }

  // A draining runtime sends the alert, but only the active inbox can
  // supply its badge. Coalesce the whole snapshot without repeating alerts.
  importNotices(notices: Notice[]) {
    const before = this.store.unread().length;
    this.notices.import(notices, n => this.emitNotice(n));
    if (this.store.unread().length !== before) this.syncBadge();
  }

  private syncBadge() {
    if (this.store.active) this.push?.badge(this.store.unread().length);
  }

  private inboxEvent(): Event {
    return event('notificationInbox', { unread: this.store.unread() });
  }

  readNotifications(ids: string[]) {
    if (this.store.readNotifications(new Set(ids))) {
      this.broadcastGlobal(this.inboxEvent());
      this.syncBadge();
    }
    return { ok: true };
  }

  /** set_session_title: the same rename a client does. */
  async setTitle(id: string, title: string): Promise<string> {
    const { session } = await this.update(id, { title });
    return typeof session.title === 'string' ? session.title : session.title.render('en');
  }

  /**
   * The folder a session runs in: Binary's own record; else the folder the
   * claude process holding it elsewhere was started in (the transcript's
   * first cwd can be another machine's, for a session moved here); else the
   * folder the desktop app starts it in (the session may have cd'd into a
   * worktree that is gone since, which is what Claude Code reports as its
   * cwd); else that.
   */
  cwdFor(id: string): string {
    const rec = this.store.get(id);
    if (rec?.cwd) return rec.cwd;
    if (backend(id)) return this.registry.threads.get(id)?.cwd || '';
    const held = this.agents.get(id)?.cwd;
    if (held && this.dirExists(held)) return held;
    const desk = this.desktop.cwdOf(id);
    if (desk && this.dirExists(desk)) return desk;
    return this.infos.get(id)?.cwd || '';
  }

  /**
   * The permission mode a session runs in when Binary starts it: one chosen in
   * Binary, unless the desktop app has changed its own since; otherwise the
   * desktop app's; otherwise the server default.
   */
  modeFor(id: string): string {
    const rec = this.store.get(id);
    const a = backend(id);
    if (a) return rec?.permissionMode || (a === 'codex' ? 'on-request' : 'default');
    const desk = this.desktop.modeOf(id);
    const deskOk = desk && PERMISSION_MODES.includes(desk) ? desk : undefined;
    let mode = rec?.permissionMode && (!deskOk || rec.desktopModeAtChoice === deskOk) ? rec.permissionMode : deskOk || rec?.permissionMode || this.defaultMode;
    if (mode === 'bypassPermissions' && !this.cfg.data.allowBypassPermissions) mode = 'default';
    return mode;
  }

  /** Why a session cannot run on this machine, if it cannot. */
  cannotRun(id: string, cwd = this.cwdFor(id) || this.sessions.get(id)?.cwd || ''): Text | undefined {
    const agent = backend(id) ?? 'claude';
    if (!this.registry.enabled(agent)) return T('agentUnavailable', { agent });
    const host = this.desktop.sshHostOf(id);
    if (host) return T('sshSession', { host });
    if (!cwd) return T('cwdUnknown');
    if (!isDir(cwd)) return T('cwdMissing', { path: cwd });
    this.dirChecks.set(cwd, { exists: true, at: Date.now() });
    return undefined;
  }

  private restoring = new Set<string>();

  async restore(id: string, req: { mode?: string; cwd?: string; target?: string }): Promise<Summary> {
    const sum = this.summary(id);
    if (!sum) throw new HttpError(404, T('sessionNotFound'));
    const cwd = sum.cwd;
    if (backend(id) || sum.sshHost || !cwd || cwd !== req?.cwd || existsSync(cwd) ||
        !['original', 'main', 'directory'].includes(req.mode ?? '')) {
      throw new HttpError(409, T('restoreUnavailable'));
    }
    if (this.remote.has(id) || this.sessions.get(id)?.live || this.restoring.has(cwd)) {
      throw new HttpError(409, T('agentBusy'));
    }
    this.restoring.add(cwd);
    try {
      let target = cwd;
      let branch: string | undefined;
      if (req.mode === 'directory') {
        if (typeof req.target !== 'string' || !isAbsolute(req.target) || !isDir(req.target)) {
          throw new HttpError(400, T('dirMissing', { path: String(req.target ?? '') }));
        }
        target = realpathSync(req.target);
      } else {
        try {
          branch = await restoreWorktree(cwd, sum.gitBranch, req.mode === 'main');
        } catch (err) {
          throw new HttpError(409, T('gitFailed', { detail: (err as Error).message }));
        }
      }
      this.store.update(id, r => {
        r.cwd = target;
        r.worktree = branch ? target : undefined;
        r.branch = branch;
        r.restored = true;
      });
      const session = this.sessions.get(id);
      if (session) session.cwd = target;
      this.dirChecks.delete(target);
      this.mainDirs.delete(target);
      this.markDirty(id);
      return this.summary(id)!;
    } finally {
      this.restoring.delete(cwd);
    }
  }

  /** Cached isDir for summaries, which are built for every session often. */
  private mainDirs = new Map<string, { main: string; at: number }>();

  private mainDirOf(cwd: string): string {
    const hit = this.mainDirs.get(cwd);
    if (hit && Date.now() - hit.at < 60_000) return hit.main;
    const main = mainCheckout(cwd);
    this.mainDirs.set(cwd, { main, at: Date.now() });
    return main;
  }

  private dirExists(dir: string): boolean {
    const hit = this.dirChecks.get(dir);
    if (hit && Date.now() - hit.at < 30_000) return hit.exists;
    const exists = isDir(dir);
    this.dirChecks.set(dir, { exists, at: Date.now() });
    return exists;
  }

  // ------------------------------------------------------------ summaries

  markDirty(id: string): void {
    this.dirty.add(id);
  }

  private flushDirty(): void {
    const refresh = this.refreshAgentsList || this.dirty.size > 50;
    if (refresh && this.multi.size) this.broadcastGlobal(event('sessions', { sessions: this.summaries() }), true);
    this.refreshAgentsList = false;
    if (!this.dirty.size) return;
    const ids = [...this.dirty];
    this.dirty.clear();
    for (const id of ids) {
      if (refresh && backend(id) && !this.sessions.get(id)?.subs.size) continue;
      const sum = this.summary(id);
      const ev = sum ? event('session', { session: sum }) : event('removed', { id });
      if (!backend(id)) this.broadcastGlobal(ev);
      else if (!refresh) this.broadcastGlobal(ev, true);
      if (sum) this.sessions.get(id)?.broadcast(ev);
    }
  }

  summaryJSON(s: Session): unknown {
    return this.summary(s.id);
  }

  summary(id: string): Summary | undefined {
    const remote = this.remote.get(id);
    if (remote) return remote;
    const info = this.infos.get(id);
    const rec = this.store.get(id);
    const s = this.sessions.get(id);
    const a = backend(id);
    const thread = this.registry.threads.get(id);
    if (!info && !rec && !thread) return undefined;

    const cwd = this.cwdFor(id) || s?.cwd || '';
    const created = thread?.createdAt ?? info?.createdAt ?? (rec?.createdAt ? Date.parse(rec.createdAt) : 0);
    const lastMsg = this.messageAt.get(id)?.at;
    let updated = Math.max(lastMsg || info?.lastModified || 0, created || 0, s?.listedActive ?? 0);
    // Once kept in the store the title is fixed; a changing info.summary (an
    // updated Claude Code summary, or a turn taken in another client) can't
    // rename the session. Until the list gets a chance to parse it, the
    // prompt's own first line is the best answer.
    const title =
      rec?.title?.trim() ||
      this.pendingTitles.get(id) ||
      (info?.firstPrompt ? titleFromPrompt(info.firstPrompt) : '') ||
      info?.summary?.trim() ||
      T('newSession');
    const tag = this.pendingTags.get(id) ?? rec?.tag ?? info?.tag;

    const sum: Summary = {
      id,
      title,
      cwd,
      project: cwd ? basename(cwd) : '',
      createdAt: created ? new Date(created).toISOString() : EPOCH,
      updatedAt: EPOCH,
      state: 'idle',
      live: false,
      permissionMode: this.modeFor(id),
      pending: 0,
      messages: 0,
      managed: rec !== undefined,
    };
    // Capturing an imported Claude title also creates a store record.
    // Only Binary creation, a successful resume or a previous Binary turn
    // establishes local ownership. A transcript alone implies no live PID.
    if (!a && info && !rec?.created && !rec?.context && rec?.agentSource !== 'Binary') {
      sum.agentSource = 'External';
    }
    if (a) {
      sum.agent = a;
      sum.agentSource = rec?.agentSource || thread?.source || a;
      if (thread?.title && !rec?.title) sum.title = thread.title;
      if (thread?.model && rec?.model === undefined) sum.model = thread.model;
      if (thread?.effort && rec?.effort === undefined) sum.effort = thread.effort;
      if (thread?.branch) sum.gitBranch = thread.branch;
      sum.requiresHandoff = !(s instanceof AgentSession ? s.owned : rec?.created && !rec.requiresHandoff);
      if (s instanceof AgentSession) sum.agentOptions = s.options;
      updated = Math.max(updated, thread?.updatedAt || 0, rec?.updatedAt ? Date.parse(rec.updatedAt) : 0);
    }
    if (rec?.restored) sum.gitBranch = rec.branch;
    else if (info?.gitBranch || rec?.branch) sum.gitBranch = info?.gitBranch || rec?.branch;
    if (rec?.worktree) sum.worktree = rec.worktree;
    const sshHost = this.desktop.sshHostOf(id);
    if (sshHost) sum.sshHost = sshHost;
    if (cwd) sum.cwdExists = this.dirExists(cwd);
    if (cwd && sum.cwdExists) {
      const main = this.mainDirOf(cwd);
      if (main !== cwd) sum.mainDir = main;
    }
    if (rec?.model) sum.model = rec.model;
    if (rec?.effort) sum.effort = rec.effort;
    if (rec?.fastMode !== undefined) sum.fastMode = rec.fastMode;
    const context = s?.context ?? rec?.context;
    if (context) sum.context = context;
    const applied = s?.appliedEffort ?? rec?.appliedEffort;
    if (applied) sum.appliedEffort = applied;
    if (tag) sum.tag = tag;
    const parentId = rec?.parentId || this.desktop.parentOf(id);
    if (parentId && (this.infos.has(parentId) || this.store.get(parentId) || this.registry.threads.has(parentId))) sum.parentId = parentId;
    const subagents = a ? this.registry.subagents.get(id) : this.subagentCounts.get(id);
    if (subagents) sum.subagentCount = subagents;

    if (s) {
      sum.state = s.state;
      sum.live = s.live;
      if (s.live && s.liveMode) sum.permissionMode = s.liveMode;
      if (s.activity) sum.activity = s.activity;
      if (s.lastSummary) sum.lastSummary = s.lastSummary;
      if (s.preview) sum.preview = s.preview;
      if (s.lastModel) sum.lastModel = s.lastModel;
      if (s.costUsd) sum.costUsd = s.costUsd;
      if (s.errMsg) sum.error = s.errMsg;
      if (s.live && s.tasks.size) sum.tasks = [...s.tasks.values()];
      if (s.live && s instanceof AgentSession && s.swarm) sum.swarm = s.swarm;
      const minutes = this.cfg.data.idleTimeoutMinutes;
      if (s.live && s.state === 'idle' && s.busyTasks === 0 && minutes > 0 && s.lastActive) {
        sum.closesAt = new Date(s.lastActive + minutes * 60_000).toISOString();
      }
      sum.pending = s.pendingCount;
      sum.messages = s.messageCount;
    }
    // Handoff controls write access. An imported thread alone says nothing
    // about whether another process has an active turn.
    if (!sum.preview && info?.firstPrompt) sum.preview = preview(info.firstPrompt, 140);

    // Held by a claude process in the desktop app, a terminal, tmux or an IDE, not ours.
    // Such processes often stay open for days doing nothing: only a busy one is activity.
    const agent = this.agents.get(id);
    const ours = s && (s.live || Date.now() - s.lastExit < 10_000);
    if (agent && !ours && (sum.state === 'idle' || sum.state === 'error')) {
      const background = agent.status === 'busy' && this.turnEnded(id);
      const busy = agent.status === 'busy' && !background && !this.takenOver.has(id);
      const holder = this.holders.get(agent.pid) ?? 'other';
      sum.state = 'external';
      sum.external = { busy, ...(background && { background }), holder };
      const now = new Date().toISOString();
      const tasks = background ? (this.turns.get(id)?.tasks ?? []).filter((t) => !t.endsAt || t.endsAt > now) : [];
      const holderText = T(HOLDER_TEXT[holder]);
      if (tasks.length) {
        sum.tasks = tasks;
        const task = tasks.at(-1)!.description || tasks.at(-1)!.type;
        sum.activity = tasks.length === 1
          ? T('externalBackgroundTask', { holder: holderText, task })
          : T('externalBackgroundTasks', { holder: holderText, task, count: tasks.length });
      } else {
        sum.activity = T(busy ? 'externalBusy' : background ? 'externalBackground' : 'externalOpen', { holder: holderText });
      }
      if (busy && agent.startedAt) updated = Math.max(updated, agent.startedAt);
    }
    if (s?.queued.length) sum.queued = s.queued.map((q) => ({ id: q.id, text: preview(q.text, 200), images: q.images.length, at: q.at }));
    sum.updatedAt = updated ? new Date(updated).toISOString() : sum.createdAt;
    sum.seenAt = this.store.seenAt(id);
    return sum;
  }

  /** Sessions whose messages contain every word of q, latest match first. */
  async search(q: string, limit: number): Promise<SearchResult[]> {
    const found = await this.searcher.search(q, limit);
    return found.filter((r) => this.infos.has(r.id) || this.sessions.has(r.id));
  }

  summaries(multi = true): Summary[] {
    const ids = new Set([...this.remote.keys(), ...this.infos.keys(), ...this.store.all().map((r) => r.id)]);
    if (multi) for (const id of this.registry.threads.keys()) ids.add(id);
    const out: Summary[] = [];
    for (const id of ids) {
      if (!multi && backend(id)) continue;
      const s = this.summary(id);
      if (s) out.push(s);
    }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  subscribeGlobal(sink: Sink, lang: Lang = DEFAULT_LANG, multi = false): Subscriber {
    const sub: Subscriber = new Subscriber(sink, () => { this.global.delete(sub); this.multi.delete(sub); }, lang);
    sub.send(event('sessions', { sessions: this.summaries(multi) }));
    if (multi) {
      this.registry.start();
      sub.send(event('agents', { agents: this.agentInfo() }));
      if (!sub.closed) this.multi.add(sub);
    }
    sub.send(event('layout', { layout: this.store.layout() }));
    sub.send(this.inboxEvent());
    sub.send(event('models', { models: this.models() }));
    if (!sub.closed) this.global.add(sub);
    return sub;
  }

  private broadcastGlobal(ev: Event, multiOnly = false): void {
    for (const sub of [...(multiOnly ? this.multi : this.global)]) sub.send(ev);
  }

  // ------------------------------------------------------------ mutations

  private validate(effort?: string, mode?: string, a: Agent = 'claude', s?: AgentSession, model?: string): void {
    if (a !== 'claude') {
      const desc = this.registry.info[a];
      const target = model ?? (s ? this.store.get(s.id)?.model || s.lastModel : undefined);
      const levels = desc.models.find(m => m.value === target)?.supportedEffortLevels ?? s?.options?.effortLevels ?? desc.effortLevels;
      const modes = s?.options?.permissionModes ?? desc.permissionModes;
      if (effort && !levels.includes(effort)) throw new HttpError(400, T('unknownEffort', { value: effort }));
      if (mode && !modes.includes(mode)) throw new HttpError(400, T('modeNotAllowed', { value: mode }));
      return;
    }
    if (effort && !EFFORT_LEVELS.includes(effort)) throw new HttpError(400, T('unknownEffort', { value: effort }));
    if (mode && !this.permissionModes().includes(mode)) throw new HttpError(400, T('modeNotAllowed', { value: mode }));
  }

  private supportsFast(agent: Agent, model?: string): boolean {
    const models = agent === 'claude' ? this.models() as AgentInfo['models'] : this.registry.info[agent].models;
    const choice = model && model !== 'default' ? models.find(m => m.value === model)
      : models.find(m => m.isDefault || m.value === 'default');
    return agent !== 'agy' && choice?.supportsFastMode === true;
  }

  private checkFast(agent: Agent, model: string | undefined, fast: boolean | undefined): void {
    if (fast === undefined) return;
    if (typeof fast !== 'boolean' || (fast && !this.supportsFast(agent, model))) throw new HttpError(400, T('fastUnsupported'));
  }

  async create(req: CreateRequest): Promise<Summary> {
    const given = expandPath(req.cwd);
    if (!isDir(given)) throw new HttpError(400, T('dirMissing', { path: given }));
    // Claude Code records (and names project folders after) the resolved path.
    let cwd = realpathSync(given);
    const a = asAgent(req.agent);
    if (!this.registry.enabled(a)) throw new HttpError(409, T('agentUnavailable', { agent: a }));
    if (a !== 'claude') await this.registry.ready(a);
    this.validate(req.effort, req.permissionMode, a, undefined, req.model);
    this.checkFast(a, req.model, req.fastMode);
    if (req.parentId && (backend(req.parentId) ?? 'claude') !== a) throw new HttpError(400, T('unknownAgent'));
    if (req.parentId && !this.summary(req.parentId)) throw new HttpError(400, T('parentNotFound', { id: req.parentId }));
    const images = checkImages(req.images);
    const env = checkEnv(req.env);
    if (a !== 'claude') checkFiles(a, images);

    // Git setup last, once everything else is known to be valid.
    let branch = req.branch?.trim() || undefined;
    let worktree: string | undefined;
    if (req.worktree) {
      const name = typeof req.worktree === 'string' && req.worktree.trim() ? req.worktree.trim() : worktreeName(req.title || req.prompt || basename(cwd));
      const wt = await createWorktree(cwd, name, branch, a);
      cwd = wt.cwd;
      branch = wt.branch;
      worktree = wt.path;
      this.log(`created worktree ${wt.path} (${wt.branch})`);
    } else if (branch) {
      await switchBranch(cwd, branch);
    }

    const created = a === 'claude' ? undefined : await AgentSession.create(this.registry, a, cwd, env, req);
    const id = created?.id ?? randomUUID();
    this.store.update(id, (r) => {
      r.cwd = cwd;
      r.created = true;
      if (created) {
        r.agentSource = 'Binary';
        r.title = titleFromPrompt(req.prompt || '');
        if (a === 'agy' && !req.title?.trim()) r.agyAutoTitle = true;
      }
      if (req.title?.trim()) r.title = req.title.trim();
      if (req.model) r.model = req.model;
      if (req.effort) r.effort = req.effort;
      if (req.fastMode !== undefined) r.fastMode = req.fastMode;
      if (req.permissionMode) r.permissionMode = req.permissionMode;
      if (req.tag) r.tag = req.tag;
      if (req.parentId) r.parentId = req.parentId;
      if (env) r.env = env;
      if (branch) r.branch = branch;
      if (worktree) r.worktree = worktree;
    });
    const s = this.session(id)!;
    if (created && s instanceof AgentSession) s.bind(created.rpc, created.result);
    s.loaded = true; // nothing stored yet
    if (req.prompt?.trim() || images.length) {
      if (!created) {
        s.state = 'starting';
        s.activity = T('starting');
      }
      s.send(req.prompt ?? '', images).catch((err) => this.log(`session ${id}: ${(err as Error).message}`));
    }
    this.markDirty(id);
    return this.summary(id)!;
  }

  /**
   * Continues a session in a copy (SDK forkSession: new id, same history), so
   * a session another program holds open is left to it. The copy runs in the
   * same folder with the same settings and group, nested under the original.
   */
  async fork(id: string, req: { title?: string; text?: string; images?: unknown }): Promise<Summary> {
    const s = this.session(id);
    if (!s) throw new HttpError(404, T('sessionNotFound'));
    const why = this.cannotRun(id);
    if (why) throw new HttpError(409, why);
    const images = checkImages(req.images);
    const src = this.store.get(id);
    const info = this.infos.get(id);
    if (s instanceof AgentSession) {
      if (s.busy || this.remote.has(id)) throw new HttpError(409, T('agentBusy'));
      await this.registry.ready(s.agent);
      if (!this.registry.info[s.agent].canFork) throw new HttpError(409, T('agentUnavailable', { agent: s.agent }));
      checkFiles(s.agent, images);
      const { id: newId, rpc } = await AgentSession.create(this.registry, s.agent, s.cwd, src?.env, src ?? {}, s.native);
      rpc.close();
      const summary = this.summary(id)!;
      this.store.update(newId, r => {
        r.created = true;
        r.agentSource = 'Binary';
        r.cwd = s.cwd;
        r.title = req.title?.trim() || (typeof summary.title === 'string' ? summary.title : '');
        if (s.agent === 'agy' && !req.title?.trim()) r.agyAutoTitle = true;
        r.parentId = id;
        r.model = summary.model;
        r.effort = summary.effort;
        r.permissionMode = summary.permissionMode;
        r.env = src?.env;
        r.tag = src?.tag;
      });
      this.markDirty(newId);
      const copy = this.session(newId)!;
      if (req.text?.trim() || images.length) await copy.send(req.text ?? '', images);
      return this.summary(newId)!;
    }
    let forked: string;
    try {
      forked = (await forkSession(id, req.title?.trim() ? { title: req.title.trim() } : {})).sessionId;
    } catch (err) {
      throw new HttpError(502, T('forkFailed', { detail: (err as Error).message }));
    }
    const tag = this.pendingTags.get(id) ?? src?.tag ?? info?.tag;
    this.store.update(forked, (r) => {
      r.cwd = this.cwdFor(id) || s.cwd;
      r.created = true;
      r.parentId = id;
      if (src?.model) r.model = src.model;
      if (src?.effort) r.effort = src.effort;
      if (src?.permissionMode) r.permissionMode = src.permissionMode;
      if (src?.env) r.env = src.env;
      if (src?.branch) r.branch = src.branch;
      if (src?.worktree) r.worktree = src.worktree;
      if (tag) r.tag = tag; // written to the copy's transcript on the next list refresh
    });
    await this.refreshList();
    this.log(`forked ${id} into ${forked}`);
    const copy = this.session(forked)!;
    await copy.ensureLoaded(); // the copied history, before anything new
    if (req.text?.trim() || images.length) {
      copy.send(req.text ?? '', images).catch((err) => this.log(`session ${forked}: ${(err as Error).message}`));
    }
    this.markDirty(forked);
    return this.summary(forked)!;
  }

  async update(id: string, u: SettingsUpdate): Promise<{ session: Summary; warnings: Msg[] }> {
    const s = this.session(id);
    if (!s) throw new HttpError(404, T('sessionNotFound'));
    const agent = s instanceof AgentSession ? s.agent : 'claude';
    const rec = this.store.get(id);
    if (u.fastMode !== undefined) {
      const model = u.model ?? rec?.model ?? (s instanceof AgentSession ? this.summary(id)?.model ?? s.lastModel : undefined);
      this.checkFast(agent, model, u.fastMode);
    } else if (u.model !== undefined && rec?.fastMode && !this.supportsFast(agent, u.model)) {
      u = { ...u, fastMode: false };
    }
    if (s instanceof AgentSession) {
      const configure = u.fastMode !== undefined || u.model !== undefined || u.effort !== undefined || u.permissionMode !== undefined;
      if (u.permissionMode !== undefined && s.busy && (u.permissionMode === 'turbo' || this.modeFor(id) === 'turbo' ||
          u.permissionMode === 'full-access' || this.modeFor(id) === 'full-access')) throw new HttpError(409, T('agentBusy'));
      if (configure && !s.owned) throw new HttpError(409, T('handoffRequired'));
      this.validate(u.effort, u.permissionMode, s.agent, s, u.model);
      if (u.title?.trim() && s.owned) await s.rename(u.title.trim());
      this.store.update(id, r => {
        if (!r.cwd) r.cwd = s.cwd;
        if (u.title?.trim()) {
          r.title = u.title.trim();
          delete r.agyAutoTitle;
        }
        if (u.tag !== undefined) r.tag = u.tag.trim() || undefined;
        if (u.model !== undefined) {
          r.model = u.model;
          const levels = this.registry.info[s.agent].models.find(m => m.value === u.model)?.supportedEffortLevels;
          if (r.effort && levels && !levels.includes(r.effort)) r.effort = '';
        }
        if (u.effort !== undefined) r.effort = u.effort;
        if (u.fastMode !== undefined) r.fastMode = u.fastMode;
        if (u.permissionMode !== undefined) r.permissionMode = u.permissionMode || undefined;
      });
      this.markDirty(id);
      return { session: this.summary(id)!, warnings: [] };
    }
    this.validate(u.effort, u.permissionMode);
    const info = this.infos.get(id);
    this.store.update(id, (r) => {
      if (!r.cwd) r.cwd = this.cwdFor(id) || undefined;
      if (u.model !== undefined) r.model = u.model || undefined;
      if (u.fastMode !== undefined) r.fastMode = u.fastMode;
      if (u.effort !== undefined) {
        r.effort = u.effort || undefined;
        delete r.appliedEffort; // known again after the next turn
      }
      if (u.permissionMode !== undefined) {
        r.permissionMode = u.permissionMode || undefined;
        r.desktopModeAtChoice = this.desktop.modeOf(id);
      }
    });
    if (u.effort !== undefined) s.appliedEffort = undefined;
    const warnings = await s.applyUpdate(u, this.defaultMode);
    const cwd = s.cwd || info?.cwd || '';
    const stored = cwd ? await this.transcriptExists(id, cwd) : false;
    if (u.title !== undefined && u.title.trim()) {
      const title = u.title.trim();
      if (stored) {
        await renameSession(id, title);
        await s.noteOwnWrite();
        this.pendingTitles.set(id, title);
      }
      // A runtime handoff can happen before the next transcript scan.
      this.store.update(id, (r) => (r.title = title));
    }
    if (u.tag !== undefined) {
      const tag = u.tag.trim();
      if (stored) {
        await tagSession(id, tag || null);
        await s.noteOwnWrite();
        this.pendingTags.set(id, tag);
        this.store.update(id, (r) => delete r.tag);
      } else {
        this.store.update(id, (r) => (r.tag = tag));
      }
    }
    this.markDirty(id);
    return { session: this.summary(id)!, warnings };
  }

  /** The user has looked at the session as it is now, on some client. */
  markSeen(id: string): Summary {
    const sum = this.summary(id);
    if (!sum) throw new HttpError(404, T('sessionNotFound'));
    if (!this.store.markSeen(id, sum.updatedAt)) return sum;
    this.markDirty(id);
    return { ...sum, seenAt: sum.updatedAt };
  }

  // ------------------------------------------------------------ subagents

  async subagents(id: string): Promise<SubagentInfo[]> {
    const s = this.session(id);
    if (!s) throw new HttpError(404, T('sessionNotFound'));
    if (s instanceof AgentSession) return s.subagents();
    const ids = await listSubagents(id).catch(() => [] as string[]);
    const metas = ids.length ? subagentMetas(id, this.cwdFor(id) || s.cwd) : new Map<string, SubagentMeta>();
    // Only a claude process on the session (ours or another program's) runs its subagents.
    const alive = s.live || this.agents.has(id);
    const out: SubagentInfo[] = [];
    for (const agentId of ids) {
      const msgs = (await getSubagentMessages(id, agentId).catch(() => [])) as unknown as RawMessage[];
      const entries = toEntries(msgs, { subagent: true });
      const firstText = entries.find((e) => e.kind === 'user' && typeof e.blocks?.[0]?.text === 'string')?.blocks?.[0]?.text;
      const prompt = typeof firstText === 'string' ? firstText : '';
      const last = entries.findLast((e) => e.time)?.time;
      const meta = metas.get(agentId);
      const running =
        alive &&
        !meta?.finished &&
        !meta?.stoppedByUser &&
        (s.tasks.has(agentId) || (!!last && Date.now() - Date.parse(last) < SUBAGENT_QUIET_MS));
      out.push({
        id: agentId,
        title: meta?.description || preview(prompt || agentId, 80),
        // Lets clients match a Task/Agent tool call to its subagent exactly.
        ...(prompt && { prompt: prompt.slice(0, 4000) }),
        entries: entries.length,
        ...(entries[0]?.time && { startedAt: entries[0].time }),
        ...(last && { updatedAt: last }),
        ...(running && { running }),
      });
    }
    return out.sort((a, b) => (a.startedAt ?? '').localeCompare(b.startedAt ?? ''));
  }

  async subagentEntries(id: string, agentId: string): Promise<Entry[]> {
    const s = this.session(id);
    if (!s) throw new HttpError(404, T('sessionNotFound'));
    if (s instanceof AgentSession) {
      const entries = await s.subagentEntries(agentId);
      if (!entries) throw new HttpError(404, T('sessionNotFound'));
      return entries;
    }
    const msgs = (await getSubagentMessages(id, agentId)) as unknown as RawMessage[];
    return toEntries(msgs, { subagent: true }).map((e, i) => ({ ...e, seq: i + 1 }));
  }

  // ------------------------------------------------------------ misc

  /**
   * Folders of recent sessions that still exist, newest first: a worktree
   * counts as its main repository, and scratch folders are left out.
   * Archived sessions don't count: archiving is how sessions are cleared
   * away, so a folder whose sessions are all archived drops out too.
   */
  recentDirs(limit: number): string[] {
    const archived = new Set(this.store.layout().archived);
    const items: { cwd: string; at: number }[] = [];
    for (const r of this.store.all()) {
      if (r.created && r.cwd && !archived.has(r.id)) items.push({ cwd: r.cwd, at: Date.parse(r.createdAt) });
    }
    for (const i of this.infos.values()) {
      if (i.cwd && !archived.has(i.sessionId)) items.push({ cwd: i.cwd, at: i.lastModified });
    }
    for (const [id, t] of this.registry.threads) {
      if (t.cwd && !archived.has(id)) items.push({ cwd: t.cwd, at: t.updatedAt });
    }
    items.sort((a, b) => b.at - a.at);
    const seen = new Set<string>();
    const out: string[] = [];
    for (const { cwd } of items) {
      if (seen.has(cwd)) continue;
      seen.add(cwd);
      // Mapped lazily: only as many folders as the list needs are looked at.
      // A repository is checked once however many worktrees map to it, which
      // matters for folders that are slow to stat (autofs /home on macOS).
      const dir = mainCheckout(cwd);
      if (dir !== cwd) {
        if (seen.has(dir)) continue;
        seen.add(dir);
      }
      if (isUnder(dir, this.tempDirs) || !isDir(dir)) continue;
      out.push(dir);
      if (out.length >= limit) break;
    }
    return out;
  }
}
