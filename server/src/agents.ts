import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { homedir } from 'node:os';
import { AgentRPC, RPCError, type Payload, type RemoteAgent } from './agent-rpc.js';
import type { AgentUpgradeState } from './agent-upgrade.js';
import { LocalizedError, T } from './i18n.js';
import type { Config } from './config.js';
import { titleFromPrompt } from './normalize.js';
import { subagentCounts } from './native-subagents.js';
import type { PlanUsage } from './session.js';

/** Codex window lengths, in minutes, under the names Claude's /usage gives them. */
const CODEX_WINDOWS: Record<number, string> = { 300: 'five_hour', 10080: 'seven_day' };

/**
 * Codex's account/rateLimits/read answer as plan usage: the `codex` bucket
 * (or the single legacy one), its primary and secondary windows.
 */
export function codexPlanUsage(r: Payload): PlanUsage | undefined {
  const snap = r?.rateLimitsByLimitId?.codex ?? r?.rateLimits;
  if (!snap || typeof snap !== 'object') return undefined;
  const windows: PlanUsage['windows'] = [];
  for (const w of [snap.primary, snap.secondary]) {
    if (!w || typeof w.usedPercent !== 'number') continue;
    const mins = Number(w.windowDurationMins);
    const kind = CODEX_WINDOWS[mins] ?? (mins > 0 ? (mins % 1440 === 0 ? `${mins / 1440}_day` : `${mins}_minute`) : 'window');
    if (windows.some(x => x.kind === kind)) continue;
    windows.push({ kind, percent: w.usedPercent,
      ...(typeof w.resetsAt === 'number' && { resetsAt: new Date(w.resetsAt * 1000).toISOString() }) });
  }
  windows.sort((a, b) => (a.kind === 'seven_day' ? 1 : 0) - (b.kind === 'seven_day' ? 1 : 0));
  const plan = typeof snap.planType === 'string' && snap.planType !== 'unknown' ? snap.planType : undefined;
  return { available: windows.length > 0, windows, at: new Date().toISOString(), ...(plan && { plan }) };
}

/** Antigravity's `agy usage --json` answer as plan usage. */
export function agyPlanUsage(r: Payload, plan?: string): PlanUsage | undefined {
  const groups = r?.command?.data?.groups;
  if (!Array.isArray(groups)) return undefined;
  const windows: PlanUsage['windows'] = [];
  const primary = groups.find((g: Payload) => typeof g?.name === 'string' && /gemini/i.test(g.name)) ?? groups[0];
  for (const g of groups) {
    const isPrimary = g === primary;
    for (const b of Array.isArray(g?.buckets) ? g.buckets : []) {
      if (!b || typeof b.remaining_fraction !== 'number' || !Number.isFinite(b.remaining_fraction)) continue;
      const percent = Math.max(0, Math.min(100, Math.round((1 - b.remaining_fraction) * 1000) / 10));
      const win = b.window === '5h' ? 'five_hour' : b.window === 'weekly' ? 'seven_day' : String(b.window || 'window');
      const kind = isPrimary ? win : (typeof b.id === 'string' && b.id ? b.id : `${g.name || 'other'}_${win}`);
      if (windows.some(x => x.kind === kind)) continue;
      windows.push({
        kind,
        percent,
        ...(typeof b.reset_time === 'string' && b.reset_time && { resetsAt: b.reset_time }),
      });
    }
  }
  const order = (k: string) => (k === 'five_hour' ? 0 : k === 'seven_day' ? 1 : k.endsWith('-5h') ? 2 : 3);
  windows.sort((a, b) => order(a.kind) - order(b.kind));
  return { available: windows.length > 0, windows, at: new Date().toISOString(), ...(plan && { plan }) };
}

export type Agent = 'claude' | RemoteAgent;
export interface AgentModel { value: string; displayName: string; supportedEffortLevels?: string[]; defaultEffort?: string; isDefault?: boolean }
export interface AgentInfo {
  id: Agent;
  status: 'ready' | 'checking' | 'disabled' | 'missing' | 'login' | 'error';
  version?: string;
  models: AgentModel[];
  effortLevels: string[];
  permissionModes: string[];
  canFork: boolean;
  upgrade?: AgentUpgradeState;
}
export interface NativeThread {
  title: string;
  cwd: string;
  model?: string;
  effort?: string;
  source: string;
  updatedAt: number;
  createdAt: number;
  branch?: string;
}
export function nativeID(agent: RemoteAgent, id: string): string {
  if (typeof id !== 'string' || !/^[a-z0-9_-]{1,180}$/i.test(id)) throw new Error('Invalid native session ID');
  return `${agent}-${id}`;
}
export function backend(id: string): RemoteAgent | undefined {
  if (id.startsWith('codex-')) return 'codex';
  if (id.startsWith('agy-')) return 'agy';
}
export function asAgent(value: unknown): Agent {
  if (value === undefined || value === 'claude') return 'claude';
  if (value === 'codex' || value === 'agy') return value;
  throw new LocalizedError(T('unknownAgent'));
}

const remote: RemoteAgent[] = ['codex', 'agy'];
const defaults = (id: RemoteAgent): AgentInfo => ({
  id, status: 'checking', models: [], canFork: id === 'codex',
  effortLevels: id === 'codex' ? ['low', 'medium', 'high', 'xhigh'] : [],
  permissionModes: id === 'codex' ? ['on-request', 'auto-review', 'untrusted', 'read-only'] : ['default', 'accept-edits', 'auto', 'plan'],
});

export function codexPolicy(mode?: string) {
  if (mode === 'full-access') return { sandbox: 'danger-full-access', approvalPolicy: 'never', approvalsReviewer: 'user' };
  return { sandbox: mode === 'read-only' ? 'read-only' : 'workspace-write',
    approvalPolicy: mode === 'read-only' ? 'never' : mode === 'untrusted' ? 'untrusted' : 'on-request', approvalsReviewer: mode === 'auto-review' ? 'auto_review' : 'user' };
}

export class AgentRegistry {
  readonly threads = new Map<string, NativeThread>();
  /** Session id → how many subagents it started, from each CLI's own index. */
  readonly subagents = new Map<string, number>();
  readonly info = { codex: defaults('codex'), agy: defaults('agy') };
  private catalogs = new Map<RemoteAgent, AgentRPC>();
  private fetching = new Map<RemoteAgent, Promise<void>>();
  private started = false;
  private stopped = false;
  private timer?: NodeJS.Timeout;
  private lastAttempt = new Map<RemoteAgent, number>();
  private upgradeGuard?: (a: RemoteAgent) => boolean;
  private agyTier?: string;

  constructor(private cfg: Config, private env: Record<string, string>,
    private changed: () => void, private dirty: (id: string) => void) {
    if (this.cfg.data.allowBypassPermissions) {
      this.info.codex.permissionModes.push('full-access');
      this.info.agy.permissionModes.push('turbo');
    }
    for (const agent of remote) if (!this.enabled(agent)) this.info[agent].status = 'disabled';
  }

  get environment() { return this.env; }

  setUpgradeGuard(fn: (a: RemoteAgent) => boolean) { this.upgradeGuard = fn; }

  closeCatalog(a: RemoteAgent) {
    this.catalogs.get(a)?.close();
    this.catalogs.delete(a);
  }

  enabled(a: Agent) { return this.cfg.data.agents?.[a] !== false; }
  configure(a: Agent, enabled: boolean) {
    const previous = this.cfg.data.agents;
    this.cfg.data.agents = { ...previous, [a]: enabled };
    try { this.cfg.save(); } catch (err) { this.cfg.data.agents = previous; throw err; }
    if (a !== 'claude') {
      this.catalogs.get(a)?.close();
      this.info[a].status = enabled ? 'checking' : 'disabled';
      if (enabled) void this.refresh(a, true);
    }
    this.changed();
  }

  // Old clients never start the new CLIs. Discovery is independent on each server.
  start() {
    if (this.started || this.stopped) return;
    this.started = true;
    for (const a of remote) void this.refresh(a);
    this.timer = setInterval(() => {
      for (const a of remote) void this.refresh(a);
    }, 12_000);
    this.timer.unref();
  }

  close() {
    this.stopped = true;
    clearInterval(this.timer);
    for (const c of this.catalogs.values()) c.close();
  }

  /** Codex plan limits, read over the catalog connection; undefined when Codex isn't ready. */
  async codexUsage(): Promise<PlanUsage | undefined> {
    const rpc = this.catalogs.get('codex');
    if (!rpc || !this.enabled('codex') || this.info.codex.status !== 'ready') return undefined;
    try {
      return codexPlanUsage(await rpc.call('account/rateLimits/read', {}, 20_000));
    } catch {
      return undefined;
    }
  }

  /** Records Antigravity's subscription tier from ACP session metadata. */
  setAgyTier(tier: string) {
    if (tier) this.agyTier = tier;
  }

  /** Antigravity plan limits, read from `agy usage --json`; undefined when agy isn't ready. */
  async agyUsage(): Promise<PlanUsage | undefined> {
    if (!this.enabled('agy') || this.info.agy.status !== 'ready') return undefined;
    try {
      const { stdout } = await promisify(execFile)(this.cfg.data.agentPaths?.agy || 'agy', ['usage', '--json'],
        { env: this.env, cwd: this.env.HOME || homedir(), timeout: 20_000 });
      return agyPlanUsage(JSON.parse(stdout) as Payload, this.agyTier);
    } catch {
      return undefined;
    }
  }

  checkMode(a: RemoteAgent, mode?: string) {
    if ((mode === 'full-access' || mode === 'turbo') && (!this.cfg.data.allowBypassPermissions || !this.info[a].permissionModes.includes(mode)))
      throw new LocalizedError(T('modeNotAllowed', { value: mode }));
  }

  connect(a: RemoteAgent, cwd: string, env?: Record<string, string>, turbo = false) {
    if (turbo) this.checkMode(a, 'turbo');
    if (this.stopped || !this.enabled(a)) throw new LocalizedError(T('agentUnavailable', { agent: a }));
    const vars = { ...this.env, ...env };
    delete vars.CODEX_THREAD_ID;
    delete vars.CLAUDE_AGENT_SDK_CLIENT_APP;
    return new AgentRPC(a, this.cfg.data.agentPaths?.[a] || a, vars, cwd, turbo);
  }

  async ready(a: RemoteAgent) {
    if (this.info[a].status === 'checking') await this.refresh(a);
    if (!this.enabled(a) || this.info[a].status !== 'ready') throw new LocalizedError(T('agentUnavailable', { agent: a }));
  }

  async refresh(a: RemoteAgent, force = false): Promise<void> {
    if (this.stopped) return;
    if (!force && this.upgradeGuard?.(a)) return;
    if (!this.enabled(a)) { this.info[a].status = 'disabled'; return; }
    const prior = this.fetching.get(a);
    if (prior) {
      await prior;
      if (force) await this.refresh(a, true);
      return;
    }
    if (!force && ['missing','login','error'].includes(this.info[a].status) &&
        Date.now() - (this.lastAttempt.get(a) || 0) < 60_000) return;
    if (force) this.catalogs.get(a)?.close();
    this.lastAttempt.set(a, Date.now());
    const job = this.discover(a).finally(() => this.fetching.delete(a));
    this.fetching.set(a, job);
    await job;
  }

  // Read model choices before the first session without creating an empty
  // conversation. The CLI prints one tab-separated row per effort variant.
  private async agyModels(): Promise<AgentModel[]> {
    const { stdout } = await promisify(execFile)(this.cfg.data.agentPaths?.agy || 'agy', ['models'],
      { env: this.env, cwd: this.env.HOME || homedir(), timeout: 20_000 });
    const models = new Map<string, AgentModel>();
    for (const line of stdout.split(/\r?\n/)) {
      const [id, label] = line.split('\t');
      if (!id || !label || /\s/.test(id)) continue;
      const level = label.match(/ \((minimal|low|medium|high|xhigh|max|none)\)$/i)?.[1].toLowerCase();
      if (!level || !id.endsWith('-' + level)) {
        models.set(id, { value: id, displayName: label });
        continue;
      }
      const value = id.slice(0, -level.length - 1);
      const model = models.get(value) ?? { value, displayName: label.slice(0, -level.length - 3) };
      (model.supportedEffortLevels ??= []).push(level);
      models.set(value, model);
    }
    const order = ['none','minimal','low','medium','high','xhigh','max'];
    for (const m of models.values()) m.supportedEffortLevels?.sort((a, b) => order.indexOf(a) - order.indexOf(b));
    return [...models.values()];
  }

  // ACP reports account- and model-specific choices in session responses.
  acpOptions(options: Payload[]): Partial<AgentInfo> {
    const result: Partial<AgentInfo> = {};
    for (const opt of options ?? []) {
      const options = (opt.options ?? []).flatMap((o: Payload) => o.options ?? [o]);
      const values = options.map((o: Payload) => o.value).filter((v: unknown) => typeof v === 'string');
      if (opt.id === 'model' && values.length) result.models = options.map((o: Payload) => ({ value: o.value, displayName: o.name || o.value }));
      if (opt.id === 'mode') result.permissionModes = values.filter((v: string) => ['default','plan','accept-edits','auto'].includes(v));
      if (opt.id === 'thought_level') result.effortLevels = values;
    }
    if (result.permissionModes) {
      if (this.cfg.data.allowBypassPermissions) result.permissionModes.push('turbo');
      if (result.permissionModes.join() !== this.info.agy.permissionModes.join()) {
        this.info.agy.permissionModes = result.permissionModes;
        this.changed();
      }
    }
    const current = options.find(o => o.id === 'model')?.currentValue;
    for (const m of result.models ?? []) {
      m.supportedEffortLevels = m.value === current && result.effortLevels
        ? result.effortLevels : this.info.agy.models.find(old => old.value === m.value)?.supportedEffortLevels;
    }
    if (result.models && JSON.stringify(result.models) !== JSON.stringify(this.info.agy.models)) {
      this.info.agy.models = result.models;
      this.info.agy.effortLevels = [...new Set(result.models.flatMap(m => m.supportedEffortLevels ?? []))];
      this.changed();
    }
    return result;
  }

  /** Rereads subagent counts; sessions call this when they start one. */
  countSubagents(a: RemoteAgent) {
    let counts: Map<string, number>;
    try { counts = subagentCounts(a, this.env); } catch { return; }
    const update = (id: string, n?: number) => {
      if (n) this.subagents.set(id, n); else this.subagents.delete(id);
      // Only sessions on the list have summaries; dirtying others removes them.
      if (this.threads.has(id)) this.dirty(id);
    };
    for (const [id, n] of counts) if (this.subagents.get(id) !== n) update(id, n);
    for (const id of this.subagents.keys()) if (backend(id) === a && !counts.has(id)) update(id);
  }

  private async discover(a: RemoteAgent) {
    const info = this.info[a];
    const before = JSON.stringify(info);
    try {
      let rpc = this.catalogs.get(a);
      const first = !rpc;
      if (!rpc) {
        rpc = this.connect(a, this.env.HOME || homedir());
        this.catalogs.set(a, rpc);
        rpc.onClose = () => this.catalogs.delete(a);
        const hello = await rpc.initialize();
        if (a === 'codex') {
          info.version = hello.userAgent?.match(/\/(\d+\.\d+\.\d+)/)?.[1];
          const auth = await rpc.call('account/read', { refreshToken: false });
          if (auth.requiresOpenaiAuth && !auth.account) throw new RPCError(-32000, 'Sign in required');
          const models = await rpc.call('model/list');
          info.models = (models.data ?? []).filter((m: Payload) => !m.hidden).map((m: Payload) => ({
            value: m.model || m.id, displayName: m.displayName || m.model || m.id,
            isDefault: m.isDefault, defaultEffort: m.defaultReasoningEffort,
            supportedEffortLevels: m.supportedReasoningEfforts?.map((e: Payload) => e.reasoningEffort),
          }));
          info.effortLevels = info.models.find(m => m.isDefault)?.supportedEffortLevels
            ?? [...new Set(info.models.flatMap(m => m.supportedEffortLevels ?? []))];
        } else {
          info.version = hello.agentInfo?.version;
          const caps = hello.agentCapabilities?.sessionCapabilities;
          info.canFork = !!caps?.fork;
          if (!caps?.list || !hello.agentCapabilities?.loadSession) throw new Error('ACP session support required');
        }
      }
      let cursor: string | undefined;
      const found = new Map<string, NativeThread>();
      const visited = new Set<string>();
      do {
        const page = a === 'codex'
          ? await rpc.call('thread/list', { cursor, limit: 100, sortKey: 'updated_at', currentAccountOnly: true,
              useStateDbOnly: true, modelProviders: [], sourceKinds: ['cli','vscode','exec','appServer'] })
          : await rpc.call('session/list', { cursor });
        for (const t of page.data ?? page.sessions ?? []) {
          const id = nativeID(a, a === 'codex' ? t.id : t.sessionId);
          const updatedAt = a === 'codex' ? t.updatedAt * 1000 : Date.parse(t.updatedAt);
          found.set(id, {
            title: titleFromPrompt(t.name || t.title || t.preview || ''), cwd: t.cwd || '',
            model: t.model ?? undefined, effort: t.reasoningEffort ?? undefined, branch: t.gitInfo?.branch,
            updatedAt: updatedAt || 0, createdAt: t.createdAt * 1000 || updatedAt || 0,
            source: a === 'agy' ? 'agy CLI' : typeof t.source === 'string' ? t.source : 'Codex',
          });
        }
        cursor = page.nextCursor;
        if (cursor && visited.has(cursor)) throw new Error('Repeated cursor');
        if (cursor) visited.add(cursor);
      } while (cursor);
      if (first && a === 'agy') {
        // Older clients without 'models' still advertise options on load.
        info.models = await this.agyModels().catch(() => []);
        info.effortLevels = [...new Set(info.models.flatMap(m => m.supportedEffortLevels ?? []))];
      }
      if (!this.enabled(a) || this.stopped) return;
      for (const [id, t] of found) {
        const old = this.threads.get(id);
        this.threads.set(id, t);
        if (!old || old.updatedAt !== t.updatedAt || old.title !== t.title || old.cwd !== t.cwd) this.dirty(id);
      }
      for (const id of this.threads.keys()) {
        if (backend(id) === a && !found.has(id)) { this.threads.delete(id); this.dirty(id); }
      }
      this.countSubagents(a);
      info.status = 'ready';
    } catch (e) {
      this.catalogs.get(a)?.close();
      info.status = !this.enabled(a) ? 'disabled' : (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing'
        : e instanceof RPCError && e.code === -32000 ? 'login' : 'error';
    }
    if (!this.stopped && before !== JSON.stringify(info)) this.changed();
  }
}
