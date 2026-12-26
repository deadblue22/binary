import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { AgentRPC, type Payload, type RemoteAgent } from './agent-rpc.js';
import { AgentRegistry, codexPolicy, nativeID, type AgentInfo } from './agents.js';
import type { Command } from './commands.js';
import { Session, NotLiveError, type BackgroundTask, type SessionHost, type ImageInput } from './session.js';
import { Log } from './log.js';
import { LocalizedError, T, errorText } from './i18n.js';
import { preview, type Block, type Entry } from './normalize.js';
import type { Store } from './store.js';
import { agentPathName, agyChild, agyRunningTasks, agySubagents, agySwarm, agyTranscript, boardSequence, codexSubagents, type NativeSubagent } from './native-subagents.js';

/** What clients get per subagent, as for Claude Code sessions. */
export interface SubagentSummary {
  id: string;
  title: string;
  prompt?: string;
  entries: number;
  startedAt?: string;
  updatedAt?: string;
  running?: boolean;
  swarmState?: NativeSubagent['swarmState'];
}

export interface SwarmSummary {
  running: number;
  waiting: number;
  idle: number;
  stopped: number;
  boardSeq?: number;
  waitSince?: number;
  lastReadSeq?: number;
  updatedAt?: number;
}

/** A Codex subagent not heard from in this long has stopped, whatever its last activity said. */
const SUBAGENT_QUIET_MS = 30 * 60_000;
const iso = (ms?: number) => (ms ? new Date(ms).toISOString() : undefined);

const now = () => new Date().toISOString();
const textOf = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v) ?? '').slice(0, 32000);
const block = (text: string): Block => ({ type: 'text', text });
function message(uuid: string, kind: Entry['kind'], blocks: Block[], time = now()): Entry {
  return { uuid, kind, blocks, time, seq: 0 };
}

export function checkFiles(agent: RemoteAgent, files: ImageInput[]) {
  if (agent === 'codex' && files.some(f => f.mediaType === 'application/pdf')) throw new LocalizedError(T('unsupportedAttachment'));
}

function parts(agent: RemoteAgent, prompt: string, files: ImageInput[]) {
  checkFiles(agent, files);
  const content: Payload[] = prompt ? [{ type: 'text', text: prompt }] : [];
  for (const f of files) {
    if (f.mediaType === 'text/plain') content.push({ type: 'text', text: `${f.name || 'document'}\n${Buffer.from(f.data, 'base64').toString('utf8')}` });
    else if (agent === 'codex') content.push({ type: 'image', url: `data:${f.mediaType};base64,${f.data}` });
    else if (f.mediaType === 'application/pdf') content.push({ type: 'resource', resource: {
      uri: 'file:///' + encodeURIComponent(f.name || 'document.pdf'), mimeType: f.mediaType, blob: f.data,
    } });
    else content.push({ type: 'image', mimeType: f.mediaType, data: f.data });
  }
  return content;
}

// A session has its own process, cwd, environment and approval namespace. The
// registry uses a separate, read-only connection for account-wide discovery.
export class AgentSession extends Session {
  readonly native: string;
  owned: boolean;
  private rpc?: AgentRPC;
  private attached = false;
  private opening?: Promise<void>;
  private reading?: Promise<void>;
  private pageCursor?: string;
  private paging?: Promise<void>;
  private turn?: string;
  private startedAt = 0;
  private acpPrompts = 0;
  private replay?: Entry[];
  private requests = new Map<string | number, AbortController>();
  private settings?: string;
  private stampAt = 0;
  private fragments = '';
  private fragmentKind?: 'text' | 'thinking';
  private fragmentId?: string;
  private counter = 0;
  private tools = new Map<string, Payload>();
  private toolStarted = new Map<string, string>();
  private rpcStartedAt = 0;
  private taskTimer?: NodeJS.Timeout;
  swarm?: SwarmSummary;
  private acpCommands: Command[] = [];
  /** Codex subagents seen in this thread's items: their path and latest activity. */
  private spawned = new Map<string, { path: string; kind: string; at: number }>();
  /** Codex subagent thread status, reported on this connection while it runs them. */
  private childActive = new Map<string, boolean>();
  private childCache = new Map<string, { stamp: number; entries: Entry[] }>();
  options?: Partial<AgentInfo>;

  constructor(id: string, host: SessionHost, readonly agent: RemoteAgent, private registry: AgentRegistry, private store: Store) {
    super(id, host);
    this.native = id.slice(agent.length + 1);
    this.owned = !!store.get(id)?.created && !store.get(id)?.requiresHandoff;
  }

  get busy() { return this.state === 'starting' || this.state === 'running' || this.state === 'waiting'; }
  override get live() { return this.busy || (this.attached && this.owned); }

  /** Slash commands reported by ACP `available_commands_update`. */
  agentCommands(): Command[] { return this.acpCommands; }

  static async create(registry: AgentRegistry, a: RemoteAgent, cwd: string, env: Record<string,string> | undefined,
      settings: { model?: string; permissionMode?: string }, from?: string) {
    registry.checkMode(a, settings.permissionMode);
    const rpc = registry.connect(a, cwd, env, a === 'agy' && settings.permissionMode === 'turbo');
    try {
      await rpc.initialize();
      const notifications = await rpc.notificationConfig();
      const result = a === 'codex'
        ? await rpc.call(from ? 'thread/fork' : 'thread/start', {
            ...notifications, cwd, model: settings.model || undefined, ...codexPolicy(settings.permissionMode),
            ...(from ? { threadId: from, excludeTurns: true } : {}),
          })
        : await rpc.call(from ? 'session/fork' : 'session/new', { cwd, ...notifications, sessionId: from });
      return { id: nativeID(a, result.thread?.id ?? result.sessionId), rpc, result };
    } catch (e) { rpc.close(); throw e; }
  }

  bind(rpc: AgentRPC, result?: Payload) {
    this.rpc = rpc;
    this.rpcStartedAt = Date.now();
    this.lastActive = Date.now();
    rpc.onNotify = input => {
      if (this.rpc !== rpc || !this.owned || !this.busy) throw Error('Inactive session');
      return this.host.notifyUser(this.id, input);
    };
    rpc.onRequest = (m, p, id) => this.approve(m, p, id);
    rpc.onEvent = (m, p) => this.receive(m, p);
    rpc.onClose = err => {
      if (this.rpc !== rpc) return;
      this.rpc = undefined;
      this.attached = false;
      this.settings = undefined;
      this.liveMode = '';
      this.childActive.clear();
      this.clearAgyTasks();
      if (this.busy) this.finish(err);
      this.host.markDirty(this.id);
    };
    if (result) this.didAttach(result);
  }

  private didAttach(result: Payload) {
    this.attached = true;
    if (this.agent === 'agy') {
      this.setOptions(result.configOptions ?? []);
      const tier = result._meta?.antigravity?.tier?.name;
      if (typeof tier === 'string' && tier) this.registry.setAgyTier(tier);
      this.reconcileAgyTasks();
    }
    if (result.model) this.lastModel = result.model;
    if (result.reasoningEffort) this.appliedEffort = result.reasoningEffort;
    if (this.agent === 'agy' && this.owned && this.lastModel && !this.store.get(this.id)?.initialModel) {
      this.store.update(this.id, r => { r.initialModel = this.lastModel; r.initialEffort = this.appliedEffort; });
    }
    this.host.markDirty(this.id);
  }

  private setOptions(options: Payload[]) {
    this.options = this.registry.acpOptions(options);
    const current = (key: string) => options.find(o => o.id === key)?.currentValue;
    this.lastModel = current('model') || this.lastModel;
    this.appliedEffort = current('thought_level');
    this.host.markDirty(this.id);
  }

  private async connect(turbo = false) {
    if (this.opening) await this.opening;
    if (!this.rpc) {
      // Reading a saved Codex thread does not require a surviving checkout.
      const dir = this.agent === 'codex' && !existsSync(this.cwd) && !this.busy ? homedir() : this.cwd;
      const rpc = this.registry.connect(this.agent, dir, this.store.get(this.id)?.env, turbo);
      this.bind(rpc);
      this.opening = rpc.initialize().then(() => {}).catch(err => { rpc.close(); throw err; }).finally(() => this.opening = undefined);
      await this.opening;
    }
    if (!this.rpc) throw new NotLiveError();
    return this.rpc;
  }

  private async attach() {
    const opts = this.store.get(this.id);
    this.registry.checkMode(this.agent, opts?.permissionMode);
    // Turbo is an ACP process flag. Change processes only between turns.
    const turbo = this.agent === 'agy' && opts?.permissionMode === 'turbo';
    if (this.rpc && this.rpc.turbo !== turbo) {
      const previous = this.rpc;
      this.rpc = undefined;
      this.attached = false;
      this.settings = undefined;
      previous.close();
    }
    const rpc = await this.connect(turbo);
    if (!this.attached) {
      const result = this.agent === 'codex'
        ? await rpc.call('thread/resume', { ...await rpc.notificationConfig(), threadId: this.native, cwd: this.cwd, excludeTurns: true, ...codexPolicy(opts?.permissionMode) })
        : await rpc.call('session/resume', { sessionId: this.native, cwd: this.cwd, ...await rpc.notificationConfig() });
      this.didAttach(result);
    }
    return rpc;
  }

  private async codexPage(cursor?: string) {
    const rpc = await this.connect();
    const result = await rpc.call('thread/turns/list', { threadId: this.native, itemsView: 'full', limit: 24, cursor })
      .finally(() => { if (cursor && !this.attached && !this.busy) rpc.close(); });
    const entries: Entry[] = [];
    for (const turn of (result.data ?? []).reverse()) {
      for (const item of turn.items ?? []) {
        entries.push(...this.codexItem(item, turn.id, turn.startedAt ? new Date(turn.startedAt * 1000).toISOString() : undefined));
      }
    }
    this.pageCursor = result.nextCursor && result.nextCursor !== cursor ? result.nextCursor : undefined;
    return entries;
  }

  override async entriesPage(before: number, limit: number, uuid?: string) {
    await this.ensureLoaded();
    while (this.pageCursor) {
      const anchor = uuid ? this.log.get(uuid)?.seq : before;
      if (anchor && this.log.before(anchor, limit).entries.length >= limit) break;
      if (!this.paging) this.paging = this.codexPage(this.pageCursor)
        .then(rows => { this.log.prepend(rows); this.deriveFromLog(); }).finally(() => this.paging = undefined);
      await this.paging;
    }
    const page = await super.entriesPage(before, limit, uuid);
    return { ...page, hasMore: !!this.pageCursor || page.hasMore };
  }

  // Native histories may omit live items or assign different IDs on replay.
  // An old generation must be replaced atomically, never spliced by text.
  protected override delta() { return undefined; }
  protected override snapshot(n = 300) {
    const ev = super.snapshot(n);
    if (this.pageCursor) ev.payload.hasMore = true;
    return ev;
  }

  override async ensureLoaded() {
    if (this.loaded) return;
    if (!this.reading) this.reading = this.readHistory().finally(() => this.reading = undefined);
    await this.reading;
  }

  private async readHistory() {
    const rpc = await this.connect();
    const log = new Log(1_000_000_000);
    try {
      if (this.agent === 'codex') {
        for (const e of await this.codexPage()) log.append(e);
      } else {
        this.replay = [];
        this.counter = 0;
        this.tools.clear();
        this.toolStarted.clear();
        const config = this.owned ? await rpc.notificationConfig() : { mcpServers: [] };
        const result = await rpc.call('session/load', { sessionId: this.native, cwd: this.cwd, ...config }, 120_000);
        this.flushFragment();
        for (const e of this.replay) log.append(e);
        this.didAttach(result);
      }
      this.log = log;
      this.deriveFromLog();
      this.loaded = true;
      this.stampAt = this.registry.threads.get(this.id)?.updatedAt ?? 0;
      if (this.subs.size) this.broadcast(this.snapshot());
    } finally {
      this.replay = undefined;
      if (!this.owned || (!this.attached && !this.busy)) rpc.close();
    }
  }

  override async poll() {
    if (this.busy || this.owned || !this.loaded || this.paging) return;
    if ((this.registry.threads.get(this.id)?.updatedAt ?? 0) <= this.stampAt) return;
    this.loaded = false;
    try { await this.ensureLoaded(); } catch (e) { this.loaded = true; this.host.log(String(e)); }
  }

  private nextId() { return `${this.native}-${++this.counter}`; }
  private record(entry: Entry) {
    if (this.replay) {
      // ACP replay lacks a timestamp. Showing the read time would be misleading.
      delete entry.time;
      this.replay.push(entry);
      return;
    }
    this.append([entry]);
    const last = entry.blocks?.find(b => b.type === 'text')?.text;
    if (typeof last === 'string') this.preview = preview(last, 140);
    this.lastActive = Date.now();
  }

  private content(parts: Payload[], id: string): Block[] {
    return parts.map((p, i) => {
      const match = typeof p.url === 'string' && /^data:(image\/[\w+.-]+);base64,(.+)$/.exec(p.url);
      if (p.type === 'image' && (match || p.data)) {
        const key = `${id}-${i}`;
        this.collectImage(key, match ? match[1] : p.mimeType, match ? match[2] : p.data);
        return { type: 'image', image: key };
      }
      return block(p.text ?? p.resource?.uri ?? p.path ?? p.name ?? `[${p.type}]`);
    });
  }

  /** `nested` converts a subagent's own items, whose spawns aren't this session's. */
  private codexItem(i: Payload, turn: string, time?: string, nested = false): Entry[] {
    const id = `${turn}-${i.id}`;
    const at = i.startedAtMs ? new Date(i.startedAtMs).toISOString() : time;
    switch (i.type) {
      case 'subAgentActivity': {
        if (typeof i.agentThreadId !== 'string') return [];
        const child = i.agentThreadId;
        const when = i.completedAtMs || i.startedAtMs || (at ? Date.parse(at) : 0);
        const known = this.spawned.get(child);
        if (!nested && (i.kind === 'started' || known) && (!known || when >= known.at)) {
          this.spawned.set(child, { path: i.agentPath || known?.path || '', kind: i.kind, at: when });
        }
        if (i.kind !== 'started') return [];
        // Shaped like Claude Code's Agent call so clients can open the subagent from it.
        const input = { description: agentPathName(i.agentPath || child), agent_id: child, ...(i.model && { model: i.model }) };
        return [message(id, 'assistant', [{ type: 'tool_use', id, name: 'Agent', input }], at),
          message(id + '-out', 'user', [{ type: 'tool_result', toolUseId: id, text: i.agentPath || child }], at)];
      }
      case 'userMessage': return [message(id, 'user', this.content(i.content ?? [], id), at)];
      case 'agentMessage': case 'plan': return [message(id, 'assistant', [block(i.text ?? '')], at)];
      case 'reasoning': return i.summary?.length ? [message(id, 'assistant', [{ type: 'thinking', text: i.summary.join('\n') }], at)] : [];
      case 'commandExecution': case 'fileChange': case 'mcpToolCall': case 'dynamicToolCall': case 'webSearch': case 'collabAgentToolCall': {
        const name = i.type === 'commandExecution' ? 'Bash' : i.tool || i.type;
        const input = i.command ? { command: i.command } : i.arguments ?? { changes: i.changes, query: i.query, tool: i.tool };
        const start = message(id, 'assistant', [{ type: 'tool_use', id, name, input }], at);
        const output = i.aggregatedOutput ?? i.error ?? i.result ?? i.changes ?? i.status ?? '';
        return [start, message(id + '-out', 'user', [{
          type: 'tool_result', toolUseId: id, text: textOf(output), isError: ['failed','declined'].includes(i.status),
        }], at)];
      }
      default: return [];
    }
  }

  private fragment(kind: 'text'|'thinking', text: string, id?: string) {
    if (this.fragmentKind && (kind !== this.fragmentKind || id !== this.fragmentId)) this.flushFragment();
    this.fragmentId = id;
    this.fragmentKind = kind;
    this.fragments += text;
    if (!this.replay) {
      this.partial = { type: kind, index: 0, size: this.fragments.length, messageId: id ?? this.native };
      this.partialText = this.fragments;
      this.schedulePartial();
    }
  }

  private flushFragment(save = true) {
    if (save && this.fragmentKind && this.fragments) {
      this.record(message(this.nextId(), 'assistant', [{ type: this.fragmentKind, text: this.fragments }]));
    }
    this.clearPartial();
    this.fragments = '';
    this.fragmentKind = this.fragmentId = undefined;
  }

  private acp(u: Payload) {
    switch (u.sessionUpdate) {
      case 'config_option_update': this.setOptions(u.configOptions ?? []); break;
      case 'usage_update': this.usageUpdate(u.used, u.size); break;
      case 'available_commands_update': {
        const list = Array.isArray(u.availableCommands) ? u.availableCommands : [];
        this.acpCommands = list
          .filter((c: Payload) => typeof c?.name === 'string' && c.name)
          .map((c: Payload) => ({
            name: c.name.replace(/^\//, ''),
            description: typeof c.description === 'string' ? c.description : '',
            ...(typeof c.input?.hint === 'string' && c.input.hint && { argumentHint: c.input.hint }),
          }));
        break;
      }
      case 'session_info_update': {
        const title = typeof u.title === 'string' ? u.title.trim() : '';
        if (title) {
          let dirty = false;
          const thread = this.registry.threads.get(this.id);
          if (thread && thread.title !== title) { thread.title = title; dirty = true; }
          if (!this.replay) {
            const rec = this.store.get(this.id);
            if (rec && (!rec.title || rec.agyAutoTitle) && rec.title !== title) {
              this.store.update(this.id, r => {
                r.title = title;
                r.agyAutoTitle = true;
              });
              dirty = true;
            }
          }
          if (dirty) this.host.markDirty(this.id);
        }
        break;
      }
      case 'current_mode_update': {
        const mode = typeof u.currentModeId === 'string' ? u.currentModeId : '';
        if (mode && !this.rpc?.turbo && mode !== this.liveMode) {
          this.liveMode = mode;
          this.host.markDirty(this.id);
        }
        break;
      }
      case 'user_message_chunk': {
        this.flushFragment();
        const id = this.nextId();
        this.record(message(id, 'user', this.content([u.content], id)));
        break;
      }
      case 'agent_message_chunk': case 'agent_thought_chunk':
        if (u.content?.type === 'text') this.fragment(u.sessionUpdate === 'agent_thought_chunk' ? 'thinking' : 'text', u.content.text, u.messageId);
        break;
      case 'tool_call': case 'tool_call_update': {
        this.flushFragment();
        const id = u.toolCallId;
        const last = this.tools.get(id);
        const t = { ...last, ...u };
        this.tools.set(id, t);
        if (!last) {
          this.toolStarted.set(id, now());
          this.record(message(id, 'assistant', [this.acpToolUse(id, t)]));
        }
        if (['completed','failed','cancelled'].includes(t.status)) {
          const out = t.rawOutput ?? t.content?.map((v: Payload) => v.content?.text || v).join('\n') ?? t.status;
          this.record(message(id + '-out', 'user', [{ type: 'tool_result', toolUseId: id, text: textOf(out), isError: t.status !== 'completed' }]));
          this.tools.delete(id);
          this.toolStarted.delete(id);
          if (t.name === 'invoke_subagent' && !this.replay) this.registry.countSubagents('agy');
        }
        if (!this.replay) this.reconcileAgyTasks();
        break;
      }
    }
  }

  private acpTask(id: string, t: Payload): BackgroundTask | undefined {
    const name = typeof t.name === 'string' ? t.name : '';
    const kind = typeof t.kind === 'string' ? t.kind : '';
    const input = (t.rawInput && typeof t.rawInput === 'object' ? t.rawInput : {}) as Payload;
    const startedAt = this.toolStarted.get(id) ?? now();
    if (name === 'run_command' || kind === 'execute') {
      const desc = input.toolSummary || input.CommandLine || input.command || t.title || 'Shell';
      return { id, type: 'shell', description: preview(String(desc), 140), startedAt };
    }
    if (name === 'invoke_subagent') {
      const agentType = typeof input.TypeName === 'string' && input.TypeName ? input.TypeName : undefined;
      const desc = input.Role || agentType || input.Prompt || t.title || 'Subagent';
      return { id, type: 'subagent', description: preview(String(desc), 140), ...(agentType && { agentType }), startedAt };
    }
    if (name === 'schedule') {
      const desc = input.Prompt || input.CronExpression || t.title || 'Monitor';
      return { id, type: 'monitor', description: preview(String(desc), 140), startedAt };
    }
    if (name === 'run_workflow') {
      const desc = input.Description || input.ScriptPath || t.title || 'Workflow';
      return { id, type: 'workflow', description: preview(String(desc), 140), startedAt };
    }
    return undefined;
  }

  private clearAgyTasks() {
    if (this.taskTimer) { clearInterval(this.taskTimer); this.taskTimer = undefined; }
    this.tools.clear();
    this.toolStarted.clear();
    if (this.tasks.size || this.swarm) {
      this.swarm = undefined;
      this.tasks.clear();
      this.host.markDirty(this.id);
    }
  }

  private reconcileAgyTasks(poll = false) {
    if (this.agent !== 'agy') return;
    if (!this.live || !this.rpc) { this.clearAgyTasks(); return; }
    const next = new Map<string, BackgroundTask>();
    const since = this.rpcStartedAt ? this.rpcStartedAt - 1000 : 0;
    const env = this.registry.environment;
    const swarm = agySwarm(env, this.native);
    let summary: SwarmSummary | undefined;
    try {
      const children = agySubagents(env, this.native, swarm, true);
      if (swarm) {
        const c = swarm.coordinator;
        summary = { running: 0, waiting: 0, idle: 0, stopped: 0, boardSeq: boardSequence(swarm.dir),
          waitSince: typeof c.wait_since === 'number' ? c.wait_since : undefined,
          lastReadSeq: typeof c.last_read_seq === 'number' ? c.last_read_seq : undefined };
        for (const child of children) {
          if (!child.swarmState) continue;
          summary[child.swarmState]++;
          if (child.updatedAt) summary.updatedAt = Math.max(summary.updatedAt ?? 0, child.updatedAt);
        }
      }
      // Parked workers can wake independently. Avoid rescanning the entire
      // parent transcript on each idle poll just to detect that transition.
      const workersOnly = poll && !this.busy && !this.tasks.size;
      for (const t of agyRunningTasks(env, this.native, since, children, workersOnly)) next.set(t.id, t);
    } catch { /* disk read failed */ }
    for (const [id, t] of this.tools) {
      const task = this.acpTask(id, t);
      if (task && !next.has(task.id)) next.set(task.id, task);
    }
    const changed = JSON.stringify(this.swarm) !== JSON.stringify(summary) || next.size !== this.tasks.size ||
      [...next.entries()].some(([k, v]) => {
        const prev = this.tasks.get(k);
        return !prev || prev.type !== v.type || prev.description !== v.description || prev.agentType !== v.agentType;
      });
    if (changed) {
      this.swarm = summary;
      this.tasks = next;
      this.host.markDirty(this.id);
    }
    if (this.busy || this.tasks.size > 0 || this.swarm) {
      if (!this.taskTimer) {
        this.taskTimer = setInterval(() => this.reconcileAgyTasks(true), 2000);
        this.taskTimer.unref();
      }
    } else if (this.taskTimer) {
      clearInterval(this.taskTimer);
      this.taskTimer = undefined;
    }
  }

  private acpToolUse(id: string, t: Payload): Block {
    const input = t.rawInput || { description: t.title };
    if (t.name === 'ask_question' && Array.isArray(input.questions)) {
      return {
        type: 'tool_use',
        id,
        name: 'AskUserQuestion',
        input: {
          questions: input.questions.map((q: Payload) => ({
            question: q.question ?? '',
            multiSelect: Boolean(q.is_multi_select ?? q.multiSelect),
            options: Array.isArray(q.options)
              ? q.options.map((o: unknown) => typeof o === 'string' ? { label: o } : o)
              : [],
          })),
        },
      };
    }
    if (t.name !== 'invoke_subagent') return { type: 'tool_use', id, name: t.name || t.kind || 'Tool', input };
    // Shaped like Claude Code's Agent call so clients can open the subagent from it.
    return { type: 'tool_use', id, name: 'Agent', input: {
      description: input.Role || input.TypeName || '', prompt: input.Prompt ?? '', ...(input.TypeName && { subagent_type: input.TypeName }),
    } };
  }

  private usageUpdate(tokens: number, max: number) {
    if (!(max > 0 && tokens >= 0)) return;
    this.context = { tokens, max, percent: tokens / max * 100, at: now() };
    this.host.markDirty(this.id);
  }

  private receive(method: string, p: Payload) {
    const thread = p.threadId ?? p.sessionId ?? this.native;
    if (thread !== this.native) {
      // Codex runs subagents in this process and reports their threads here too.
      if (method === 'thread/status/changed' && this.spawned.has(thread)) {
        const active = p.status?.type === 'active';
        if (this.childActive.get(thread) !== active) { this.childActive.set(thread, active); this.host.markDirty(this.id); }
      }
      return;
    }
    if (method === 'session/update') { this.acp(p.update); return; }
    if (method === 'serverRequest/resolved') { this.requests.get(p.requestId)?.abort(); return; }
    if (method === 'thread/tokenUsage/updated') { this.usageUpdate(p.tokenUsage?.last?.totalTokens, p.tokenUsage?.modelContextWindow); return; }
    if (method === 'turn/started' && this.busy) this.turn = p.turn.id;
    if (!this.busy || (this.turn && p.turnId && this.turn !== p.turnId)) return;
    switch (method) {
      case 'item/agentMessage/delta': case 'item/plan/delta': this.fragment('text', p.delta, p.itemId); break;
      case 'item/reasoning/summaryTextDelta': this.fragment('thinking', p.delta, p.itemId); break;
      case 'item/started':
        if (p.item.type === 'commandExecution' || p.item.type === 'fileChange') {
          this.activity = p.item.command || p.item.type;
          this.host.markDirty(this.id);
        }
        break;
      case 'item/completed':
        if (this.fragmentId === p.item.id) this.flushFragment(false);
        if (p.item.type === 'subAgentActivity' && p.item.kind === 'started') this.registry.countSubagents('codex');
        for (const e of this.codexItem(p.item, p.turnId)) this.record(e);
        break;
      case 'turn/completed':
        if (!this.turn || this.turn === p.turn.id) this.finish(p.turn.error?.message || (p.turn.status === 'failed' ? 'Turn failed' : undefined), p.turn.status === 'interrupted');
        break;
    }
  }

  // Only grant once, never silently widen to a session-wide or persistent grant.
  private async approve(method: string, p: Payload, id: string | number): Promise<Payload> {
    if (!['running', 'waiting'].includes(this.state) || !this.owned || (p.threadId ?? p.sessionId) !== this.native) throw new Error('Inactive session');
    const ctl = new AbortController();
    this.requests.set(id, ctl);
    const ask = (toolName: string, input: Payload, title?: string) =>
      this.requestPermission(toolName, input, ctl.signal, title);
    try {
      if (method === 'session/request_permission') {
        const tool = p.toolCall ?? {};
        const allow = p.options?.find((o: Payload) => o.kind === 'allow_once');
        const reject = p.options?.find((o: Payload) => o.kind === 'reject_once');
        const permitted = allow && (await ask(tool.name || tool.kind || 'Tool', tool.rawInput || { command: tool.title }, tool.title)).behavior === 'allow';
        const option = permitted ? allow : reject;
        return { outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } };
      }
      if (method === 'elicitation/create') {
        const fields = parseElicitationFields(p);
        if (!fields.length) return { action: 'decline' };
        const questions = fields.map(f => ({
          question: f.question,
          multiSelect: f.kind === 'array',
          options: f.choices.map(c => ({ label: c.label, ...(c.description && { description: c.description }) })),
        }));
        const decision = await ask('AskUserQuestion', { questions }, p.message);
        if (decision.behavior !== 'allow') return { action: 'decline' };
        const answers = (decision.updatedInput?.answers ?? {}) as Payload;
        return { action: 'accept', content: buildElicitationContent(fields, answers) };
      }
      if (method === 'item/tool/requestUserInput') {
        if (p.questions.some((q: Payload) => q.isSecret)) return { answers: {} };
        const decision = await ask('AskUserQuestion', { questions: p.questions });
        const answers = decision.behavior === 'allow' ? decision.updatedInput?.answers as Payload : {};
        return { answers: Object.fromEntries(p.questions.map((q: Payload) => [q.id, { answers: answers?.[q.question] ? [answers[q.question]] : [] }])) };
      }
      if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
        const canAccept = !p.availableDecisions || p.availableDecisions.includes('accept');
        const decision = canAccept && (await ask(p.command ? 'Bash' : 'fileChange',
          p.command ? { command: p.command, cwd: p.cwd } : p, p.reason)).behavior === 'allow';
        return { decision: decision ? 'accept' : 'decline' };
      }
      if (method === 'item/permissions/requestApproval') {
        const allowed = (await ask('Permissions', p.permissions, p.reason)).behavior === 'allow';
        return { permissions: allowed ? p.permissions : {}, scope: 'turn' };
      }
      if (method === 'mcpServer/elicitation/request') return { action: 'decline', content: null, _meta: null };
      throw new Error('Unsupported request');
    } finally {
      this.requests.delete(id);
      if (!this.pendingCount && this.busy) this.activity = T('thinking');
    }
  }

  private async configure(rpc: AgentRPC) {
    const r = this.store.get(this.id);
    const settings = JSON.stringify([r?.permissionMode, r?.model, r?.effort]);
    if (this.settings === settings) return;
    if (this.agent === 'agy') {
      const model = r?.model === '' ? r.initialModel : r?.model;
      const effort = r?.effort === '' ? r.initialEffort : r?.effort;
      const mode = r?.permissionMode || 'default';
      if ((mode === 'turbo') !== rpc.turbo) throw new LocalizedError(T('agentBusy'));
      for (const [configId, value] of [['mode',rpc.turbo ? 'default' : mode],['model',model],['thought_level',effort]]) {
        if (!value) continue;
        if (configId === 'thought_level' && r?.effort === '' && !this.options?.effortLevels?.includes(value)) continue;
        const reply = await rpc.call('session/set_config_option', { sessionId: this.native, configId, value });
        if (reply.configOptions) this.setOptions(reply.configOptions);
      }
    }
    this.settings = settings;
  }

  // ------------------------------------------------------------ subagents

  private nativeSubagents(): NativeSubagent[] {
    const env = this.registry.environment;
    let list: NativeSubagent[] = [];
    try { list = this.agent === 'codex' ? codexSubagents(env, this.native) : agySubagents(env, this.native); }
    catch (e) { this.host.log(`subagents ${this.id}: ${errorText(e)}`); }
    if (this.agent === 'codex') {
      // Without Codex's index, the spawns seen in the loaded history still count.
      for (const [id, s] of this.spawned) {
        if (!list.some(a => a.id === id)) list.push({ id, title: agentPathName(s.path || id), startedAt: s.at || undefined });
      }
    }
    return list;
  }

  private codexRunning(a: NativeSubagent) {
    const live = this.childActive.get(a.id);
    if (live !== undefined) return live;
    const s = this.spawned.get(a.id);
    const last = Math.max(a.updatedAt ?? 0, s?.at ?? 0);
    return !!s && (s.kind === 'started' || s.kind === 'interacted') && Date.now() - last < SUBAGENT_QUIET_MS;
  }

  async subagents(): Promise<SubagentSummary[]> {
    const out = this.nativeSubagents().map(a => ({
      id: a.id,
      title: a.title,
      ...(a.prompt && { prompt: a.prompt.slice(0, 4000) }),
      entries: a.steps ?? this.childCache.get(a.id)?.entries.length ?? 0,
      ...(a.swarmState && { swarmState: a.swarmState }),
      ...(iso(a.startedAt) && { startedAt: iso(a.startedAt) }),
      ...(iso(a.updatedAt ?? a.startedAt) && { updatedAt: iso(a.updatedAt ?? a.startedAt) }),
      ...((this.agent === 'codex' ? this.codexRunning(a) : a.running) && { running: true }),
    }));
    return out.sort((a, b) => (a.startedAt ?? '').localeCompare(b.startedAt ?? ''));
  }

  async subagentEntries(agentId: string): Promise<Entry[] | undefined> {
    if (this.agent === 'agy') {
      if (!agyChild(this.registry.environment, this.native, agentId)) return undefined;
      return agyTranscript(this.registry.environment, agentId);
    }
    const sub = this.nativeSubagents().find(a => a.id === agentId);
    if (!sub) return undefined;
    // A finished subagent's thread doesn't change; reread only when its index stamp moves.
    const stamp = sub.updatedAt ?? 0;
    const hit = this.childCache.get(agentId);
    if (hit && stamp && hit.stamp === stamp && !this.codexRunning(sub)) return hit.entries;
    const shared = this.rpc && this.attached ? this.rpc : undefined;
    const rpc = shared ?? this.registry.connect('codex', existsSync(this.cwd) ? this.cwd : homedir(), this.store.get(this.id)?.env);
    try {
      if (!shared) await rpc.initialize();
      const turns: Payload[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 40; page++) {
        const r = await rpc.call('thread/turns/list', { threadId: agentId, itemsView: 'full', limit: 50, cursor });
        turns.push(...(r.data ?? []));
        if (!r.nextCursor || r.nextCursor === cursor) break;
        cursor = r.nextCursor;
      }
      const entries: Entry[] = [];
      for (const turn of turns.reverse()) {
        const time = turn.startedAt ? new Date(turn.startedAt * 1000).toISOString() : undefined;
        for (const item of turn.items ?? []) entries.push(...this.codexItem(item, `${agentId}-${turn.id}`, time, true));
      }
      const numbered = entries.map((e, i) => ({ ...e, seq: i + 1 }));
      this.childCache.set(agentId, { stamp, entries: numbered });
      return numbered;
    } finally {
      if (!shared) rpc.close();
    }
  }

  async rename(name: string) {
    if (this.agent !== 'codex') return;
    const rpc = await this.connect();
    try { await rpc.call('thread/name/set', { threadId: this.native, name }); }
    finally { if (!this.attached && !this.busy) rpc.close(); }
  }

  async steer(text: string, files: ImageInput[]) {
    if (this.state !== 'running' || !this.rpc) throw new NotLiveError();
    const input = parts(this.agent, text, files);
    if (this.agent === 'codex') {
      if (!this.turn) throw new NotLiveError();
      await this.rpc.call('turn/steer', { threadId: this.native, expectedTurnId: this.turn, input });
    } else {
      this.prompt(this.rpc, input);
    }
  }

  // agy holds the second prompt open when steering. The first may settle
  // before the new reply arrives. Keep the turn busy until both have settled.
  private prompt(rpc: AgentRPC, input: Payload[]) {
    this.flushFragment();
    const id = this.nextId();
    this.record(message(id, 'user', this.content(input, id)));
    const started = this.startedAt;
    this.acpPrompts++;
    const done = (error?: unknown, cancelled = false) => {
      if (this.rpc !== rpc || this.startedAt !== started || !this.busy) return;
      if (--this.acpPrompts === 0) this.finish(error, cancelled);
      else if (error) this.record({ uuid: randomUUID(), seq: 0, kind: 'result', time: now(), isError: true, text: errorText(error) });
    };
    void rpc.call('session/prompt', { sessionId: this.native, prompt: input }, 0).then(
      r => done(undefined, r.stopReason === 'cancelled'), e => done(e),
    );
  }

  override async send(text: string, files: ImageInput[] = []) {
    if (!this.owned) throw new LocalizedError(T('handoffRequired'));
    if (this.busy) throw new LocalizedError(T('agentBusy'));
    const input = parts(this.agent, text, files);
    this.state = 'starting';
    this.errMsg = '';
    this.activity = T('thinking');
    this.lastActive = this.listedActive = this.startedAt = Date.now();
    this.host.markDirty(this.id);
    try {
      await this.registry.ready(this.agent);
      if (!this.busy) throw new NotLiveError();
      await this.ensureLoaded();
      if (!this.busy) throw new NotLiveError();
      const rpc = await this.attach();
      await this.configure(rpc);
      if (this.rpc !== rpc || !this.busy) throw new NotLiveError();
      const opts = this.store.get(this.id);
      this.state = 'running';
      this.host.markDirty(this.id);
      if (this.agent === 'codex') {
        const policy = codexPolicy(opts?.permissionMode);
        const models = this.registry.info.codex.models;
        const model = opts?.model === '' ? models.find(m => m.isDefault)?.value : opts?.model;
        const chosen = models.find(m => m.value === (model || this.lastModel)) ?? (!model && !this.lastModel ? models.find(m => m.isDefault) : undefined);
        const effort = opts?.effort === '' ? chosen?.defaultEffort : opts?.effort;
        if (model) this.lastModel = model;
        if (effort) this.appliedEffort = effort;
        const started = this.startedAt;
        const result = await rpc.call('turn/start', {
          threadId: this.native, input, model, effort,
          // A per-turn override avoids changing the native thread's defaults.
          ...(opts?.fastMode !== undefined && { serviceTierForTurn: opts.fastMode && chosen?.supportsFastMode ? 'priority' : 'default' }),
          approvalPolicy: policy.approvalPolicy, approvalsReviewer: policy.approvalsReviewer,
          sandboxPolicy: policy.sandbox === 'danger-full-access' ? { type: 'dangerFullAccess' } :
            policy.sandbox === 'read-only' ? { type: 'readOnly', networkAccess: false } :
            { type: 'workspaceWrite', networkAccess: false, writableRoots: [this.cwd] },
        });
        if (this.busy && this.startedAt === started) this.turn = result.turn.id;
      } else {
        this.reconcileAgyTasks();
        this.prompt(rpc, input);
      }
    } catch (e) {
      this.finish(e);
      throw e;
    }
  }

  private finish(error?: unknown, interrupted = false) {
    if (!this.busy) return;
    this.turn = undefined;
    this.acpPrompts = 0;
    this.flushFragment();
    this.cancelPending(T('cancelled'));
    this.state = error ? 'error' : 'idle';
    this.activity = '';
    this.errMsg = error ? errorText(error) : '';
    this.lastActive = this.listedActive = Date.now();
    this.store.update(this.id, r => { r.updatedAt = now(); if (this.context) r.context = this.context; });
    this.record({ uuid: randomUUID(), seq: 0, kind: 'result', time: now(), durationMs: this.lastActive - this.startedAt,
      isError: !!error, text: error ? this.errMsg : interrupted ? T('interrupted') : undefined });
    if (this.agent === 'agy') this.reconcileAgyTasks();
    this.host.markDirty(this.id);
    this.host.onTurnEnd?.(this);
  }

  override async interrupt() {
    if (this.state === 'starting') { await this.stop(); return; }
    if (!this.rpc || !this.busy) throw new NotLiveError();
    if (this.agent === 'agy') this.rpc.notify('session/cancel', { sessionId: this.native });
    else if (this.turn) await this.rpc.call('turn/interrupt', { threadId: this.native, turnId: this.turn });
    else throw new NotLiveError();
  }

  override async stop() {
    this.finish(undefined, true);
    this.clearAgyTasks();
    const rpc = this.rpc;
    if (rpc && this.agent === 'agy' && this.attached) {
      await rpc.call('session/close', { sessionId: this.native }, 2000).catch(() => {});
    }
    rpc?.close();
  }

  override unload() {
    if (this.subs.size || this.live) return;
    void this.stop();
    super.unload();
  }
}

type ElicitationChoice = { value: string | boolean; label: string; description?: string };
type ElicitationField = {
  key: string;
  otherKey?: string;
  kind: 'string' | 'array' | 'boolean' | 'number';
  question: string;
  choices: ElicitationChoice[];
};

function schemaChoices(s: Payload | undefined): ElicitationChoice[] {
  if (!s || typeof s !== 'object') return [];
  const raw = Array.isArray(s.oneOf) ? s.oneOf : Array.isArray(s.anyOf) ? s.anyOf : undefined;
  if (raw) {
    return raw
      .filter((c: unknown): c is Payload => !!c && typeof c === 'object' && 'const' in c)
      .map((c: Payload) => ({
        value: String(c.const),
        label: String(c.title ?? c.const),
        ...(typeof c.description === 'string' && c.description && { description: c.description }),
      }));
  }
  if (Array.isArray(s.enum)) {
    const names = Array.isArray(s.enumNames) ? s.enumNames : [];
    return s.enum.map((v: unknown, i: number) => ({ value: String(v), label: String(names[i] ?? v) }));
  }
  return [];
}

function parseElicitationFields(p: Payload): ElicitationField[] {
  if (p.mode !== 'form') return [];
  const props = p.requestedSchema?.properties;
  if (!props || typeof props !== 'object') return [];
  const entries = Object.entries(props as Record<string, Payload>);
  const otherKeys = new Set<string>();
  for (const [k, v] of entries) {
    if (k.endsWith('_other') && v?.type === 'string' && k.slice(0, -6) in props) otherKeys.add(k);
  }
  const fields: ElicitationField[] = [];
  for (const [key, prop] of entries) {
    if (otherKeys.has(key) || !prop || typeof prop !== 'object') continue;
    const otherKey = otherKeys.has(`${key}_other`) ? `${key}_other` : undefined;
    const question = String(prop.title || prop.description || key);
    if (prop.type === 'array') {
      fields.push({ key, otherKey, kind: 'array', question, choices: schemaChoices(prop.items) });
    } else if (prop.type === 'boolean') {
      fields.push({ key, otherKey, kind: 'boolean', question, choices: [{ value: true, label: 'Yes' }, { value: false, label: 'No' }] });
    } else if (prop.type === 'number' || prop.type === 'integer') {
      fields.push({ key, otherKey, kind: 'number', question, choices: [] });
    } else {
      fields.push({ key, otherKey, kind: 'string', question, choices: schemaChoices(prop) });
    }
  }
  return fields;
}

function buildElicitationContent(fields: ElicitationField[], answers: Payload): Payload {
  const content: Payload = {};
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i];
    const raw = answers[f.question] ?? answers[String(i)];
    const answer = typeof raw === 'string' ? raw.trim() : '';
    if (!answer) continue;
    if (f.kind === 'array') {
      let rem = answer;
      const picked: string[] = [];
      for (const c of f.choices) {
        if (rem === c.label) { picked.push(String(c.value)); rem = ''; break; }
        if (rem.startsWith(c.label + ', ')) { picked.push(String(c.value)); rem = rem.slice(c.label.length + 2); }
      }
      if (picked.length) content[f.key] = picked;
      if (rem && f.otherKey) content[f.otherKey] = rem;
      else if (rem && !picked.length) content[f.key] = [rem];
    } else if (f.kind === 'boolean') {
      const hit = f.choices.find(c => c.label.toLowerCase() === answer.toLowerCase());
      content[f.key] = hit ? hit.value : answer.toLowerCase() === 'true';
    } else if (f.kind === 'number') {
      const n = Number(answer);
      if (Number.isFinite(n)) content[f.key] = n;
    } else {
      const hit = f.choices.find(c => c.label === answer);
      if (hit) content[f.key] = hit.value;
      else if (f.otherKey) content[f.otherKey] = answer;
      else content[f.key] = answer;
    }
  }
  return content;
}
