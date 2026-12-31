// Only an active managed runtime can stage the bundled SDK. The gateway
// validates and starts a separate runtime before changing session ownership.
import { execFile } from 'node:child_process';
import { mkdir, rm } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { compareSemver, type AgentUpgradeState } from './agent-upgrade.js';
import { build, call, root, socket } from './control.js';
import { T } from './i18n.js';
import type { Config } from './config.js';

const pkg = '@anthropic-ai/claude-agent-sdk';
const interval = 6 * 60 * 60_000;
const stable = /^\d+\.\d+\.\d+$/;

export function sdkVersion(dir: string): string {
  const version = JSON.parse(readFileSync(join(dir, 'node_modules', pkg, 'package.json'), 'utf8')).version;
  if (typeof version !== 'string' || !stable.test(version)) throw Error('Invalid Claude SDK version');
  return version;
}

// Pre-1.0 minors can be breaking. A new compatibility line needs a server release.
export function compatibleSdk(base: string, target: string): boolean {
  if (!stable.test(target)) return false;
  const [major, minor] = base.split('.');
  const [nextMajor, nextMinor] = target.split('.');
  return major === nextMajor && (major !== '0' || minor === nextMinor);
}

async function latest(signal: AbortSignal) {
  const response = await fetch('https://registry.npmjs.org/@anthropic-ai%2fclaude-agent-sdk/latest', {
    signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]), redirect: 'error',
  });
  if (!response.ok) throw Error('npm HTTP ' + response.status);
  const data = await response.json() as { name: string; version: string };
  if (data.name !== pkg || !stable.test(data.version)) throw Error('Invalid stable SDK release');
  return data.version;
}

export async function installSdk(dir: string, version: string, signal: AbortSignal) {
  if (!stable.test(version)) throw Error('Invalid Claude SDK version');
  await mkdir(dir, { mode: 0o700 });
  // Resolve peer dependencies from Binary's locked tree. Never run package
  // lifecycle scripts, change the checkout or update the terminal's Claude.
  await promisify(execFile)('npm', ['install', '--prefix', dir, '--registry=https://registry.npmjs.org/',
    '--ignore-scripts', '--legacy-peer-deps', '--include=optional', '--no-save', '--no-package-lock',
    '--no-audit', '--no-fund', '--fetch-retries=1', pkg + '@' + version],
    { cwd: dir, signal, timeout: 240_000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 });
  if (sdkVersion(dir) !== version) throw Error('SDK package mismatch');
}

interface Hooks {
  latest(signal: AbortSignal): Promise<string>;
  activate(version: string | null, signal: AbortSignal): Promise<void>;
  changed(): void;
}

export function managedSdk(cfg: Config, id: string, changed: () => void) {
  const base = sdkVersion(root);
  const current = existsSync(join(root, 'dist/node_modules', pkg)) ? sdkVersion(join(root, 'dist')) : base;
  const stage = join(root, 'sdk-stage');
  return new SdkUpdates(cfg, base, current, {
    latest, changed,
    async activate(version, signal) {
      try {
        if (version) {
          await rm(stage, { recursive: true, force: true });
          await installSdk(stage, version, signal);
        }
        signal.throwIfAborted();
        await call(socket(cfg.dir), 'sdk', { owner: id, version, expected: build() }, 120_000);
      } finally {
        await rm(stage, { recursive: true, force: true }).catch(() => {});
      }
    },
  });
}

export class SdkUpdates {
  private timer?: NodeJS.Timeout;
  private operation?: AbortController;
  private state: AgentUpgradeState = { supported: true, status: 'idle' };

  constructor(private cfg: Config, readonly base: string, readonly current: string, private hooks: Hooks) {}

  get info(): AgentUpgradeState {
    return { ...this.state, sdkVersion: this.current, sdkBase: this.base, autoUpdate: this.cfg.data.autoUpdateClaudeSdk !== false };
  }

  get busy() { return !!this.operation; }
  get canSwitch() { return this.operation && !this.operation.signal.aborted && this.state.status === 'upgrading'; }

  start() {
    if (this.timer || process.env.BINARY_DISABLE_REGISTRY_CHECK === '1') return;
    const tick = () => {
      this.timer = setTimeout(tick, interval).unref();
      void this.run('auto');
    };
    this.timer = setTimeout(tick, 15_000).unref();
  }

  stop() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.cancel();
  }

  cancel() { this.operation?.abort(); }

  configure(enabled: boolean) {
    const old = this.cfg.data.autoUpdateClaudeSdk;
    this.cfg.data.autoUpdateClaudeSdk = enabled;
    try { this.cfg.save(); }
    catch (error) { this.cfg.data.autoUpdateClaudeSdk = old; throw error; }
    this.hooks.changed();
    if (enabled) void this.run('auto');
  }

  async run(mode: 'auto' | 'check' | 'install' | 'rollback', force = false) {
    if (this.busy || this.cfg.data.agents?.claude === false || (mode === 'auto' && !this.info.autoUpdate)) return;
    if (mode === 'check' && !force && this.state.checkedAt && Date.now() - Date.parse(this.state.checkedAt) < 3600_000) return;
    const op = this.operation = new AbortController();
    const s = this.state;
    s.status = mode === 'check' || mode === 'auto' ? 'checking' : 'upgrading';
    s.error = undefined;
    s.startedAt = new Date().toISOString();
    this.hooks.changed();
    try {
      if (mode === 'rollback') {
        if (this.current === this.base) throw Error('Already using bundled SDK');
        this.configure(false);
        await this.hooks.activate(null, op.signal);
      } else {
        const version = await this.hooks.latest(op.signal);
        op.signal.throwIfAborted();
        s.latestVersion = version;
        s.updateAvailable = compareSemver(version, this.current) > 0;
        s.checkedAt = new Date().toISOString();
        if (s.updateAvailable && !compatibleSdk(this.base, version)) {
          s.updateAvailable = false;
          s.status = 'error';
          s.error = T('sdkIncompatible', { version });
          return;
        }
        if (mode === 'check' || !s.updateAvailable) {
          s.status = 'idle';
          return;
        }
        s.status = 'upgrading';
        this.hooks.changed();
        await this.hooks.activate(version, op.signal);
      }
      s.status = 'done';
    } catch (err) {
      const checking = s.status === 'checking';
      s.status = 'error';
      // npm stderr may contain registry credentials and local paths.
      if (op.signal.aborted) s.error = T('upgradeCancelled');
      else if (checking) {
        s.status = 'idle';
        s.latestVersion = undefined;
        s.updateAvailable = undefined;
        s.checkedAt = new Date().toISOString();
      } else s.error = T('sdkUpdateFailed');
      if (!op.signal.aborted) console.warn('Claude SDK update failed:', (err as NodeJS.ErrnoException)?.code ?? 'check or activation failed');
    } finally {
      this.operation = undefined;
      this.hooks.changed();
    }
  }
}
