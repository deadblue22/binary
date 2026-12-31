// CLI upgrade management for Claude Code, Codex, and Antigravity CLI.

import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { accessSync, constants, realpathSync, renameSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import type { Agent, AgentInfo } from './agents.js';
import { bundledClaude, cleanEnv } from './claude.js';
import type { Config } from './config.js';
import { T, type Msg, type Text } from './i18n.js';

export interface AgentUpgradeState {
  sdkVersion?: string;
  sdkBase?: string;
  autoUpdate?: boolean;
  supported: boolean;
  reason?: Msg;
  status: 'idle' | 'checking' | 'upgrading' | 'done' | 'error';
  latestVersion?: string;
  updateAvailable?: boolean;
  checkedAt?: string;
  startedAt?: string;
  finishedAt?: string;
  fromVersion?: string;
  toVersion?: string;
  output?: string;
  error?: Msg;
}

export interface UpgradeResolveContext {
  cfg: Config;
  claudeBin: string;
  claudePath?: string;
  claudeBundled?: boolean;
  status?: AgentInfo['status'];
}

export interface ResolvedBinary {
  bin: string;
  supported: boolean;
  reason?: Text;
}

export interface AgentUpgradeSpec {
  resolveBin(ctx: UpgradeResolveContext): ResolvedBinary;
  upgradeArgs: string[];
  npmPackage?: string;
}

export const UPGRADE_SPECS: Record<Agent, AgentUpgradeSpec> = {
  claude: {
    resolveBin(ctx) {
      const bundled = ctx.claudeBundled ?? (!ctx.cfg.data.claudePath && !ctx.claudePath && !!bundledClaude());
      if (bundled) return { bin: ctx.claudeBin, supported: false, reason: T('upgradeBundledClaude') };
      return { bin: ctx.cfg.data.claudePath || ctx.claudePath || ctx.claudeBin, supported: true };
    },
    upgradeArgs: ['update'],
    npmPackage: '@anthropic-ai/claude-code',
  },
  codex: {
    resolveBin(ctx) {
      const bin = ctx.cfg.data.agentPaths?.codex || 'codex';
      return { bin, supported: ctx.status !== 'missing' };
    },
    upgradeArgs: ['update'],
    npmPackage: '@openai/codex',
  },
  agy: {
    resolveBin(ctx) {
      const bin = ctx.cfg.data.agentPaths?.agy || 'agy';
      return { bin, supported: ctx.status !== 'missing' };
    },
    upgradeArgs: ['update'],
  },
};

const OUTPUT_MAX_BYTES = 16 * 1024;
const BROADCAST_THROTTLE_MS = 400;
const CHECK_TTL_MS = 60 * 60_000;
const DEFAULT_TIMEOUT_MS = 5 * 60_000;
const KILL_GRACE_MS = 3_000;

// `codex update` also installs/restarts a managed background server. Binary
// launches the CLI over stdio. Only target npm when we can pin its exact prefix.
function codexNpm(bin: string, path: string) {
  const suffix = '/lib/node_modules/@openai/codex/bin/codex.js';
  const paths = bin.includes('/') ? [bin] : path.split(delimiter).filter(Boolean).map(dir => join(dir, bin));
  for (const file of paths) {
    try { accessSync(file, constants.X_OK); } catch { continue; }
    try {
      const target = realpathSync(file);
      if (!target.endsWith(suffix)) return;
      const prefix = target.slice(0, -suffix.length);
      if (!prefix || realpathSync(join(prefix, 'bin/codex')) !== target) return;
      // A user prefix (e.g. ~/.local) can be managed by a system npm.
      // Only the installer comes from PATH; both stage and target stay in prefix.
      const dirs = [join(prefix, 'bin'), ...path.split(delimiter).filter(dir => dir.startsWith('/'))];
      for (const dir of new Set(dirs)) {
        const npm = join(dir, 'npm');
        try { accessSync(npm, constants.X_OK); } catch { continue; }
        if (!realpathSync(npm).endsWith('/lib/node_modules/npm/bin/npm-cli.js')) return;
        return { bin: npm, prefix };
      }
      return;
    } catch {
      return; // Never update a different installation further down PATH.
    }
  }
}

// npm retires the current executable before downloading its replacement.
// Install alongside it so a timeout or cancellation leaves the CLI usable.
const CODEX_PACKAGE = 'lib/node_modules/@openai/codex';
async function replaceCodex(prefix: string, stage: string, log: (msg: string) => void) {
  const current = join(prefix, CODEX_PACKAGE);
  const previous = stage + '-previous';
  // Keep both same-volume renames in one event-loop turn. A new stdio
  // session must not spawn between removing the old path and restoring it.
  renameSync(current, previous);
  try {
    renameSync(join(stage, CODEX_PACKAGE), current);
  } catch (err) {
    renameSync(previous, current);
    throw err;
  }
  await rm(previous, { recursive: true, force: true }).catch(err => log(String(err)));
}

/** Strips ANSI escape codes and normalizes carriage returns for readable log tails. */
export function stripAnsi(text: string): string {
  return text
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');
}

/** Appends text to a bounded UTF-8 tail buffer (at most maxBytes). */
export function appendTail(current: string, chunk: string, maxBytes = OUTPUT_MAX_BYTES): string {
  const combined = current + stripAnsi(chunk);
  const buf = Buffer.from(combined, 'utf8');
  if (buf.length <= maxBytes) return combined;
  return buf.subarray(buf.length - maxBytes).toString('utf8').replace(/^\uFFFD+/, '');
}

/** Compares dotted numeric version strings (e.g. "1.6.0" vs "1.5.30"). Returns >0 if a > b. */
export function compareSemver(a: string, b: string): number {
  const parse = (v: string) =>
    v.replace(/^v/i, '').split('-')[0].split('.').map(n => Number.parseInt(n, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d > 0 ? 1 : -1;
  }
  return 0;
}

// The platform manifest used by https://antigravity.google/cli/install.sh.
// Only read its version. Installation still goes through the local agy CLI.
function agyManifest() {
  const arch = process.arch === 'x64' ? 'amd64' : process.arch;
  if (!['linux', 'darwin'].includes(process.platform) || !['arm64', 'amd64'].includes(arch)) return;
  return `https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/${process.platform}_${arch}.json`;
}

function fetchNpmLatest(pkg: string) {
  return fetchLatest(`https://registry.npmjs.org/${encodeURIComponent(pkg)}/latest`);
}

async function fetchLatest(url?: string): Promise<string | undefined> {
  if (!url) return;
  try {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(4_000),
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) return undefined;
    const data = (await res.json()) as { version?: unknown };
    return typeof data.version === 'string' && /^\d+\.\d+\.\d+(-[\w.-]+)?$/.test(data.version) ? data.version : undefined;
  } catch {
    return undefined;
  }
}

interface RuntimeState {
  status: AgentUpgradeState['status'];
  latestVersion?: string;
  updateAvailable?: boolean;
  checkedAt?: string;
  checkedAtMs?: number;
  startedAt?: string;
  finishedAt?: string;
  fromVersion?: string;
  toVersion?: string;
  output?: string;
  error?: Msg;
}

interface ActiveUpgrade {
  child?: ChildProcess;
  cancelled: boolean;
  timedOut: boolean;
  timeout: NodeJS.Timeout;
  killTimer?: NodeJS.Timeout;
  throttleTimer?: NodeJS.Timeout;
}

export interface UpgraderHooks {
  resolveContext(a: Agent): UpgradeResolveContext;
  currentVersion(a: Agent): string | undefined;
  probeVersion(a: Agent, bin: string): Promise<string | undefined>;
  onChange(): void;
  log(msg: string): void;
  timeoutMs?: number;
}

export class AgentUpgrader {
  private states = new Map<Agent, RuntimeState>();
  private active = new Map<Agent, ActiveUpgrade>();
  private checking = new Map<Agent, Promise<void>>();
  private closed = false;

  constructor(
    private env: Record<string, string>,
    private hooks: UpgraderHooks,
  ) {}

  private runtime(a: Agent): RuntimeState {
    let s = this.states.get(a);
    if (!s) {
      s = { status: 'idle' };
      this.states.set(a, s);
    }
    return s;
  }

  resolve(a: Agent): ResolvedBinary {
    return UPGRADE_SPECS[a].resolveBin(this.hooks.resolveContext(a));
  }

  isUpgrading(a: Agent): boolean {
    return this.active.has(a) || this.states.get(a)?.status === 'upgrading';
  }

  stateFor(a: Agent, currentVersion?: string): AgentUpgradeState {
    const resolved = this.resolve(a);
    const s = this.states.get(a);
    const status = s?.status ?? 'idle';
    let updateAvailable = s?.updateAvailable;
    if (status !== 'upgrading' && s?.latestVersion && currentVersion) {
      updateAvailable = compareSemver(s.latestVersion, currentVersion) > 0;
    }
    return {
      supported: resolved.supported,
      ...(resolved.reason && { reason: resolved.reason }),
      status,
      ...(s?.latestVersion && { latestVersion: s.latestVersion }),
      ...(updateAvailable !== undefined && { updateAvailable }),
      ...(s?.checkedAt && { checkedAt: s.checkedAt }),
      ...(s?.startedAt && { startedAt: s.startedAt }),
      ...(s?.finishedAt && { finishedAt: s.finishedAt }),
      ...(s?.fromVersion && { fromVersion: s.fromVersion }),
      ...(s?.toVersion && { toVersion: s.toVersion }),
      ...(s?.output && { output: s.output }),
      ...(s?.error && { error: s.error }),
    };
  }

  async checkUpdate(a: Agent, force = false): Promise<void> {
    if (this.closed || this.isUpgrading(a)) return;
    const inflight = this.checking.get(a);
    if (inflight) {
      await inflight;
      if (!force) return;
    }
    const job = this.runCheck(a, force).finally(() => this.checking.delete(a));
    this.checking.set(a, job);
    await job;
  }

  private async runCheck(a: Agent, force: boolean): Promise<void> {
    const s = this.runtime(a);
    // Opening settings should neither clear an upgrade failure nor reconnect
    // healthy CLI catalogs. Explicit checks also refresh login and model data.
    if (!force && (s.status === 'error' || (s.latestVersion && s.checkedAtMs !== undefined && Date.now() - s.checkedAtMs < CHECK_TTL_MS))) return;
    const resolved = this.resolve(a);
    s.status = 'checking';
    s.error = undefined;
    this.hooks.onChange();
    try {
      const current = (!force && this.hooks.currentVersion(a)) || await this.hooks.probeVersion(a, resolved.bin);
      const spec = UPGRADE_SPECS[a];
      let latest: string | undefined;
      if (this.resolve(a).supported) {
        latest = this.env.BINARY_FAKE_LATEST_VERSION;
        if (!latest && !resolved.bin.endsWith('.mjs') && this.env.BINARY_DISABLE_REGISTRY_CHECK !== '1') {
          latest = spec.npmPackage ? await fetchNpmLatest(spec.npmPackage) : await fetchLatest(agyManifest());
        }
      }
      s.latestVersion = latest;
      s.checkedAtMs = Date.now();
      s.checkedAt = new Date(s.checkedAtMs).toISOString();
      if (s.latestVersion && current) {
        s.updateAvailable = compareSemver(s.latestVersion, current) > 0;
      } else {
        s.updateAvailable = undefined;
      }
    } finally {
      if (s.status === 'checking') s.status = 'idle';
      if (!this.closed) this.hooks.onChange();
    }
  }

  async startUpgrade(a: Agent): Promise<void> {
    const resolved = this.resolve(a);
    const spec = UPGRADE_SPECS[a];
    const s = this.runtime(a);
    const fromVersion = this.hooks.currentVersion(a);

    s.status = 'upgrading';
    s.startedAt = new Date().toISOString();
    s.finishedAt = undefined;
    s.fromVersion = fromVersion;
    s.toVersion = undefined;
    s.output = '';
    s.error = undefined;
    this.hooks.onChange();

    const env: Record<string, string> = { ...cleanEnv(this.env), CI: '1', NO_COLOR: '1' };
    delete env.CODEX_THREAD_ID;
    delete env.CLAUDE_AGENT_SDK_CLIENT_APP;

    const timeoutMs = this.hooks.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const entry: ActiveUpgrade = {
      cancelled: false,
      timedOut: false,
      timeout: setTimeout(() => {
        entry.timedOut = true;
        this.terminate(entry);
      }, timeoutMs).unref(),
    };
    this.active.set(a, entry);

    const npm = a === 'codex' ? codexNpm(resolved.bin, env.PATH ?? '') : undefined;
    let stage: string | undefined;
    let settled = false;
    const onData = (chunk: Buffer) => {
      if (settled) return;
      s.output = appendTail(s.output ?? '', chunk.toString('utf8'));
      if (!entry.throttleTimer) {
        entry.throttleTimer = setTimeout(() => {
          entry.throttleTimer = undefined;
          if (!this.closed) this.hooks.onChange();
        }, BROADCAST_THROTTLE_MS).unref();
      }
    };
    const finish = async (code: number | null, signal: NodeJS.Signals | null, spawnErr?: Error) => {
      if (settled) return;
      settled = true;
      entry.child = undefined;
      clearTimeout(entry.timeout);
      if (entry.killTimer) clearTimeout(entry.killTimer);
      if (entry.throttleTimer) clearTimeout(entry.throttleTimer);
      if (stage && npm) {
        try {
          if (!entry.cancelled && !entry.timedOut && code === 0) {
            const { stdout } = await promisify(execFile)(join(stage, 'bin/codex'), ['--version'], { env, timeout: 8000 });
            const version = stdout.match(/\b\d+\.\d+\.\d+\b/)?.[0];
            if (!version || (fromVersion && compareSemver(version, fromVersion) < 0)) {
              throw new Error('Unexpected Codex version: ' + stdout.trim());
            }
            if (!entry.cancelled && !this.closed) await replaceCodex(npm.prefix, stage, this.hooks.log);
          }
        } catch (err) {
          spawnErr = err as Error;
        } finally {
          await rm(stage, { recursive: true, force: true }).catch(err => this.hooks.log(String(err)));
        }
      }
      this.active.delete(a);

      if (this.closed) {
        s.status = 'error';
        s.error = T('upgradeCancelled');
        s.finishedAt = new Date().toISOString();
        return;
      }

      if (!spawnErr && !entry.cancelled && !entry.timedOut && code === 0) {
        let newVersion: string | undefined;
        try {
          newVersion = await this.hooks.probeVersion(a, resolved.bin);
        } catch {
          // keep previous version if re-probe fails
        }
        s.toVersion = newVersion || fromVersion;
        s.status = 'done';
        s.updateAvailable = false;
        s.finishedAt = new Date().toISOString();
        this.hooks.log(`upgraded ${a}: ${fromVersion || '?'} -> ${s.toVersion || '?'}`);
      } else {
        s.status = 'error';
        s.finishedAt = new Date().toISOString();
        if (entry.cancelled) s.error = T('upgradeCancelled');
        else if (entry.timedOut) s.error = T('upgradeTimedOut');
        else {
          const detail = spawnErr?.message || (signal ? `signal ${signal}` : `exit ${code ?? 'unknown'}`);
          s.error = T('upgradeFailed', { detail });
        }
        this.hooks.log(`upgrade ${a} failed: ${s.error.toString()}`);
        try {
          await this.hooks.probeVersion(a, resolved.bin);
        } catch {
          // best-effort recovery
        }
      }
      if (!this.closed) this.hooks.onChange();
    };

    if (npm && fromVersion) {
      const latest = this.env.BINARY_FAKE_LATEST_VERSION ||
        (this.env.BINARY_DISABLE_REGISTRY_CHECK !== '1' && await fetchNpmLatest('@openai/codex'));
      if (entry.cancelled || entry.timedOut) return finish(null, null);
      if (latest) {
        s.latestVersion = latest;
        s.checkedAtMs = Date.now();
        s.checkedAt = new Date(s.checkedAtMs).toISOString();
        if (compareSemver(fromVersion, latest) >= 0) return finish(0, null);
      }
    }
    try {
      if (npm) stage = await mkdtemp(join(npm.prefix, 'lib/node_modules/@openai/.binary-codex-'));
      if (entry.cancelled || entry.timedOut) return finish(null, null);
      const bin = npm?.bin ?? resolved.bin;
      const args = stage ? ['install', '--global', '--prefix', stage, '--no-audit', '--no-fund', '@openai/codex@latest'] : spec.upgradeArgs;
      this.hooks.log(`upgrading ${a} (${bin} ${args.join(' ')})`);
      const child = spawn(bin, args, {
        shell: false, detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'], env,
      });
      entry.child = child;
      child.stdout.on('data', onData);
      child.stderr.on('data', onData);
      child.once('error', err => void finish(null, null, err));
      child.once('close', (code, signal) => void finish(code, signal));
      // A helper can inherit the pipes and keep "close" pending after the updater exits.
      child.once('exit', () => {
        const drain = setTimeout(() => {
          child.stdout.destroy();
          child.stderr.destroy();
        }, 500).unref();
        child.once('close', () => clearTimeout(drain));
      });
    } catch (err) {
      await finish(null, null, err as Error);
    }
  }

  cancel(a: Agent): void {
    const entry = this.active.get(a);
    if (!entry) return;
    entry.cancelled = true;
    this.terminate(entry);
  }

  shutdown(): void {
    this.closed = true;
    for (const entry of this.active.values()) {
      entry.cancelled = true;
      clearTimeout(entry.timeout);
      if (entry.throttleTimer) clearTimeout(entry.throttleTimer);
      this.terminate(entry, 1_500);
    }
    this.active.clear();
  }

  private terminate(entry: ActiveUpgrade, graceMs = KILL_GRACE_MS): void {
    const child = entry.child;
    if (!child?.pid) return;
    const signal = (name: NodeJS.Signals) => {
      try {
        if (process.platform === 'win32') child.kill(name);
        else process.kill(-child.pid!, name);
      } catch { /* already exited */ }
    };
    signal('SIGTERM');
    if (!entry.killTimer) {
      entry.killTimer = setTimeout(() => signal('SIGKILL'), graceMs).unref();
    }
  }
}
