// binaryd: the Binary server. Manages Claude Code sessions on this machine
// through the official Claude Agent SDK and serves them to Binary clients.

import { createServer as createHttp } from 'node:http';
import { createServer as createHttps } from 'node:https';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { hostname } from 'node:os';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { listSessions } from '@anthropic-ai/claude-agent-sdk';
import { createHandler } from './api.js';
import { bundledClaude, claudeVersion, cleanEnv } from './claude.js';
import { homeDir, loadConfig, splitHostPort, type Config } from './config.js';
import { defaultDesktopDir } from './desktop.js';
import { waitIdle } from './idle.js';
import { absent, build, call, compatible, root, socket, type GatewayStatus, type Fleet } from './control.js';
import { gateway } from './gateway.js';
import { runtime } from './runtime.js';
import { Manager } from './manager.js';
import { preview } from './normalize.js';
import { service } from './service.js';
import { Store } from './store.js';

export const VERSION = '0.2.0';

/**
 * How long a stop waits for running turns to end. The services allow 60s
 * (launchd ExitTimeOut, systemd TimeoutStopSec), with room left to stop the
 * processes afterwards.
 */
const SHUTDOWN_GRACE_MS = 30_000;

const USAGE = `binaryd ${VERSION} — Binary server for Claude Code, Codex and Antigravity CLI sessions

Usage:
  binaryd [serve] [flags]     run the server (default)
  binaryd status              show gateway, active and draining runtimes
  binaryd upgrade             hot-load this build (--force: replace even an identical build)
  binaryd service update      hot-load or restart the gateway, wait for idle if incompatible
  binaryd token [flags]       print the URL and token for adding this server to Binary
  binaryd sessions [flags]    list sessions found on this machine
  binaryd service install     run binaryd at login (launchd on macOS, systemd --user on Linux)
  binaryd service restart     restart it with the code on disk (--when-idle: first wait as wait-idle does)
  binaryd service uninstall
  binaryd wait-idle           wait until no session binaryd runs has a turn, background task or queued message
  binaryd version

Flags:
  --home <dir>        state directory (default $BINARY_HOME or ~/.binary)
  --listen <addr>     listen address, overrides server.json (e.g. 0.0.0.0:7350)
  --claude <path>     Claude Code executable (default: the one bundled with the Agent SDK)
  --tls-cert <file>   TLS certificate (enables HTTPS together with --tls-key)
  --tls-key <file>    TLS key
  --when-idle         service restart: wait until a restart interrupts nothing
  --timeout <min>     wait-idle / --when-idle: give up after this many minutes (default: no limit)
`;

function log(msg: string): void {
  console.log(`${new Date().toISOString()} ${msg}`);
}

function setup(values: Record<string, string | boolean | undefined>): Config {
  const cfg = loadConfig(homeDir(values.home as string | undefined));
  if (values.listen) cfg.data.listen = values.listen as string;
  if (values.claude) cfg.data.claudePath = values.claude as string;
  if (values['tls-cert']) {
    cfg.data.tlsCert = values['tls-cert'] as string;
    cfg.data.tlsKey = values['tls-key'] as string;
  }
  return cfg;
}

async function serve(cfg: Config, id?: string): Promise<void> {
  const env = { ...cleanEnv(process.env, cfg.data.keepEnv), CLAUDE_AGENT_SDK_CLIENT_APP: `binary/${VERSION}` };
  const bundled = bundledClaude();
  const claudeBin = cfg.data.claudePath || bundled?.path || 'claude';
  const detected = await claudeVersion(claudeBin, env);
  const overlay = join(root, 'dist', 'node_modules', '@anthropic-ai');
  if (id && !cfg.data.claudePath && existsSync(overlay)) {
    // npm can succeed after skipping a failed optional platform package.
    // Reject a fallback to the old binary paired with the new JS SDK.
    if (!bundled?.path.startsWith(join(overlay, 'claude-agent-sdk-')) ||
        !detected || detected !== bundled.version) throw Error('Bundled Claude version mismatch');
  }
  const version = detected || bundled?.version || '';
  log(`binaryd ${VERSION} · Claude Agent SDK · claude ${version} (${claudeBin})`);

  // Fence delayed disk writes after a rollback or gateway failure.
  const store = new Store(cfg.dir, !id, id ? () => {
    try { return JSON.parse(readFileSync(join(cfg.dir, 'runtimes.json'), 'utf8')).active.id === id; }
    catch { return false; }
  } : undefined);
  const manager = new Manager(cfg, store, {
    claudeBin,
    claudeVersion: version,
    claudePath: cfg.data.claudePath,
    runtimeId: id,
    claudeBundled: !cfg.data.claudePath && !!bundled,
    env,
    desktopDir: cfg.data.desktopLinks === false ? undefined : cfg.data.desktopSessionsDir || defaultDesktopDir(),
    log,
  });
  const t0 = Date.now();
  await manager.start();
  log(`listed ${manager.summaries().length} sessions in ${Date.now() - t0}ms`);

  const handler = createHandler({
    manager,
    token: cfg.data.token,
    name: cfg.displayName,
    version: VERSION,
    claudePath: claudeBin,
    claudeVersion: version,
    log,
  });
  if (id) return runtime(id, manager, handler);
  const tls = cfg.data.tlsCert && cfg.data.tlsKey;
  const server = tls
    ? createHttps({ cert: readFileSync(cfg.data.tlsCert!), key: readFileSync(cfg.data.tlsKey!) }, handler)
    : createHttp(handler);
  server.headersTimeout = 10_000;
  server.requestTimeout = 0; // SSE streams stay open
  const { host, port } = splitHostPort(cfg.data.listen);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  log(`listening on ${tls ? 'https' : 'http'}://${cfg.data.listen} (config ${cfg.path})`);
  if (!['127.0.0.1', 'localhost', '::1'].includes(host) && !tls) {
    log('WARNING: serving plain HTTP on a non-loopback address; use --tls-cert/--tls-key, an SSH tunnel or a private network');
  }

  // Sessions the previous binaryd cut off when it stopped.
  void manager.resumeInterrupted().catch((err) => log(`resuming interrupted sessions failed: ${(err as Error).message}`));

  let stopping = false;
  const shutdown = async () => {
    // A second signal stops waiting for running turns.
    if (stopping) return manager.hurryShutdown();
    stopping = true;
    log('shutting down');
    // Still serving while turns finish: new messages are queued for the next start.
    await manager.shutdown(SHUTDOWN_GRACE_MS);
    server.close();
    server.closeAllConnections();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

function printToken(cfg: Config): void {
  const { host, port } = splitHostPort(cfg.data.listen);
  const shown = host === '0.0.0.0' || host === '::' ? hostname() : host;
  const scheme = cfg.data.tlsCert ? 'https' : 'http';
  console.log(`Name:  ${cfg.displayName}\nURL:   ${scheme}://${shown}:${port}\nToken: ${cfg.data.token}`);
}

async function printSessions(): Promise<void> {
  const t0 = Date.now();
  const infos = await listSessions({ limit: 50 });
  console.error(`listed in ${Date.now() - t0}ms`);
  for (const i of infos) {
    const at = new Date(i.lastModified).toLocaleString('sv-SE').slice(5, 16);
    const project = (i.cwd ?? '').split('/').pop() ?? '';
    console.log(`${at}  ${preview(project, 16).padEnd(17)} ${preview(i.summary, 60)}`);
  }
}

/** Waits for a moment a restart interrupts nothing; false after --timeout. */
async function idle(cfg: Config, timeout: string | undefined, managed = false): Promise<boolean> {
  const minutes = timeout ? Number(timeout) : 0;
  if (timeout && !(minutes > 0)) throw new Error(`--timeout takes minutes, got "${timeout}"`);
  const ok = await waitIdle(cfg, { gateway: managed, timeoutMs: minutes * 60_000 });
  console.log(ok ? 'idle' : `still busy after ${minutes} min; giving up`);
  return ok;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  let cmd = 'serve';
  if (argv[0] && !argv[0].startsWith('-')) cmd = argv.shift()!;
  let action = '';
  if (cmd === 'service') action = argv.shift() ?? '';
  const { values } = parseArgs({
    args: argv,
    options: {
      home: { type: 'string' },
      runtime: { type: 'string' },
      gateway: { type: 'boolean' },
      force: { type: 'boolean' },
      listen: { type: 'string' },
      claude: { type: 'string' },
      'tls-cert': { type: 'string' },
      'tls-key': { type: 'string' },
      'when-idle': { type: 'boolean' },
      timeout: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
    allowPositionals: false,
  });
  if (values.help) {
    process.stdout.write(USAGE);
    return;
  }
  switch (cmd) {
    case 'version':
      console.log(VERSION);
      return;
    case 'serve':
      return values.gateway ? gateway(setup(values), values.claude) : serve(setup(values), values.runtime);
    case 'status':
    case 'upgrade': {
      const path = socket(setup(values).dir);
      const result = cmd === 'status' ? await call(path, cmd) : await call(path, cmd, { expected: build(), force: values.force }, 120_000);
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    case 'token':
      return printToken(setup(values));
    case 'sessions':
      return printSessions();
    case 'wait-idle':
      if (!(await idle(setup(values), values.timeout))) process.exit(1);
      return;
    case 'service': {
      const cfg = setup(values);
      const path = socket(cfg.dir);
      const running = await call<GatewayStatus>(path, 'status').catch(err => {
        if (!absent(err)) throw err;
        return undefined;
      });
      if (running && !running.active) throw Error('Gateway still starting, retry shortly');
      const expected = build();
      const cold = running && (running.reloadConfig || !compatible(running, expected));
      const update = action === 'update';
      if (action === 'uninstall') {
        if (running) await call(path, 'stop', {}, 60_000);
      } else if (update || action === 'restart' || action === 'install') {
        const wait = cold || (update && !running) || (action === 'restart' && values['when-idle']);
        if (wait && !(await idle(cfg, values.timeout, !!running))) process.exit(1);
        if (cold) {
          await call(path, 'stop', {}, 60_000);
        } else if (running) {
          const result = await call<Fleet>(path, 'upgrade', { expected }, 120_000);
          console.log('active runtime ' + result.active.version);
          if (update && running.gateway === expected.gateway) return;
        }
        if (update) action = 'restart';
      }
      service(action, cfg.dir, fileURLToPath(import.meta.url));
      if (action === 'uninstall') return;
      const deadline = Date.now() + 90_000;
      while (Date.now() < deadline) {
        const state = await call<GatewayStatus>(path, 'status', {}, 2000).catch(() => undefined);
        if (state && !state.changing && state.pid !== running?.pid && state.active.version === expected.version) {
          console.log('gateway ' + state.pid + ' ready, runtime ' + state.active.version);
          return;
        }
        await sleep(500);
      }
      throw Error('Gateway did not confirm the new build within 90s. Check binaryd.log');
    }
    default:
      process.stderr.write(USAGE);
      process.exit(2);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
