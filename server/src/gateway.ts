import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, constants, mkdirSync, openSync, readFileSync, rmSync } from 'node:fs';
import { cp, readdir, rm } from 'node:fs/promises';
import { createServer as http, get } from 'node:http';
import { createServer as https } from 'node:https';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { activeAgents } from './claude.js';
import { loadConfig, splitHostPort, writeFileAtomic, type Config } from './config.js';
import { absent, build, call, compatible, control, root, socket, type Build, type Fleet, type Runtime, type Snapshot } from './control.js';
import { compatibleSdk, sdkVersion } from './sdk-update.js';
import { compareSemver } from './agent-upgrade.js';
import { Proxy } from './proxy.js';

interface Status extends Build { sdk?: string; pid: number; busy: string[]; installing: boolean; role: string }

function alive(pid: number) {
  try { process.kill(pid, 0); return true; }
  catch (err) { return (err as NodeJS.ErrnoException).code !== 'ESRCH'; }
}

// Check the public API as well as the control socket before touching the old owner.
async function ready(cfg: Config, id: string) {
  await new Promise<void>((resolve, reject) => {
    const req = get({ socketPath: socket(cfg.dir, id), path: '/api/v1/info', agent: false,
      headers: { Authorization: 'Bearer ' + cfg.data.token } }, res => {
      let body = '';
      res.setEncoding('utf8').on('data', chunk => body += chunk).on('error', reject).on('end', () => {
        try {
          if (res.statusCode !== 200 || !JSON.parse(body).version) throw Error('Runtime API not ready');
          resolve();
        } catch (err) { reject(err); }
      });
    });
    req.on('error', reject).setTimeout(5000, () => req.destroy(Error('Runtime API timed out')));
  });
}

export async function gateway(cfg: Config, claudeOverride?: string) {
  const home = cfg.dir;
  const manifest = join(home, 'runtimes.json');
  const releases = join(home, 'runtimes');
  const local = build();
  const proxy = new Proxy(home);
  // Agent toggles are applied live. Other server.json changes (especially
  // credentials and listen addresses) require replacing every owner.
  const settings = () => JSON.stringify({ ...loadConfig(home).data, agents: undefined, autoUpdateClaudeSdk: undefined });
  const initial = settings();
  const ctl = (r: Runtime) => socket(home, r.id + '.ctl');
  const inspect = (r: Runtime) => call<Status>(ctl(r), 'status');
  const all = (f: Fleet) => [f.active, ...f.draining];
  const log = (err: unknown) => console.error(new Date().toISOString(), String(err));
  const persist = (f: Fleet) => {
    writeFileAtomic(manifest, JSON.stringify(f), 0o600);
    proxy.fleet = f;
  };
  const cleanup = async (r: Runtime) => {
    for (let i = 0; i < 100 && alive(r.pid); i++) await sleep(100);
    if (alive(r.pid)) return;
    for (const p of [ctl(r), socket(home, r.id)]) rmSync(p, { force: true });
    await rm(join(releases, r.id), { recursive: true, force: true });
  };
  const retire = async (r: Runtime) => {
    await call(ctl(r), 'stop').catch(err => { if (!absent(err)) throw err; });
    await cleanup(r);
  };

  // Only the SDK and its platform package live under dist/node_modules.
  // Node resolves them ahead of the pinned dependencies at the runtime root.
  async function prepare(expected: Build, source?: Runtime, requested?: string | null): Promise<Runtime> {
    const id = randomBytes(6).toString('hex');
    const dir = join(releases, id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    let runtime: Runtime | undefined;
    try {
      // SDK executables and lazily imported worker modules must stay usable
      // even if the next deployment replaces dist and node_modules entirely.
      for (const name of ['dist/src', 'locales', 'package.json', 'package-lock.json', 'node_modules']) {
        await cp(join(root, name), join(dir, name), {
          recursive: true, mode: constants.COPYFILE_FICLONE, verbatimSymlinks: true,
        });
      }
      let sdk: string | undefined;
      if (source && requested !== null && (requested || source.sdk) && !cfg.data.claudePath && !claudeOverride) {
        const base = sdkVersion(dir);
        const version = requested ?? source.sdk!;
        if (compatibleSdk(base, version) && compareSemver(version, base) > 0) {
          const from = join(releases, source.id, requested ? 'sdk-stage' : 'dist');
          if (sdkVersion(from) !== version) throw Error('Unexpected staged SDK');
          await cp(join(from, 'node_modules'), join(dir, 'dist/node_modules'), {
            recursive: true, mode: constants.COPYFILE_FICLONE, verbatimSymlinks: true,
          });
          sdk = version;
        }
      }
      if (requested && !sdk) throw Error('Incompatible SDK');
      const fd = openSync(join(home, 'binaryd.log'), 'a', 0o600);
      const args = [join(dir, 'dist/src/main.js'), 'serve', '--home', home, '--runtime', id];
      if (claudeOverride) args.push('--claude', claudeOverride);
      const child = spawn(process.execPath, args, { detached: true, cwd: dir, stdio: ['ignore', fd, fd] });
      closeSync(fd);
      let failed: Error | undefined;
      child.on('error', err => failed = err);
      child.unref();
      if (!child.pid) throw Error('Could not start runtime');
      runtime = { id, sdk, pid: child.pid, sessions: [], version: expected.version };
      const deadline = Date.now() + 60_000;
      while (Date.now() < deadline) {
        if (failed || child.exitCode !== null || child.signalCode) throw failed ?? Error('Runtime startup failed, see binaryd.log');
        try {
          const s = await inspect(runtime);
          if (s.pid !== runtime.pid || s.version !== expected.version || !compatible(local, s)) throw Error('Runtime build mismatch');
          if (sdk && s.sdk !== sdk) throw Error('Runtime did not load the requested SDK');
          await ready(cfg, id);
          return runtime;
        } catch (err) { if (!absent(err)) throw err; }
        await sleep(100);
      }
      throw Error('Runtime startup timed out');
    } catch (err) {
      if (runtime) {
        if (alive(runtime.pid)) process.kill(runtime.pid, 'SIGTERM');
        void cleanup(runtime).catch(log);
      } else await rm(dir, { recursive: true, force: true });
      throw err;
    }
  }

  // Older runtimes signal idle as soon as the last subagent disappears.
  // Give the parent time to start streaming before retiring its process.
  const waking = new Map<string, number>();
  async function collect(draining: Runtime[], release: string[] = []): Promise<Snapshot> {
    const parts = await Promise.all(draining.map(r =>
      call<Snapshot>(ctl(r), 'snapshot', { ids: r.sessions, release: r.sessions.filter(id => release.includes(id)) })));
    const sessions = parts.flatMap(p => p.sessions);
    const busy = new Set(parts.flatMap(p => p.busy));
    const now = Date.now();
    for (const { summary: s } of sessions) {
      if (s.agent && s.agent !== 'claude') continue;
      if (s.tasks?.some(t => !t.ambient && t.type === 'subagent')) waking.set(s.id, now + 90_000);
      else if (s.state !== 'idle' || !s.live || (waking.get(s.id) ?? 0) <= now) waking.delete(s.id);
      if (waking.has(s.id)) busy.add(s.id);
    }
    let usage: Snapshot['usage'];
    for (const { usage: u } of parts) {
      if (u?.available && u.windows.length && (!usage || u.at > usage.at)) usage = u;
    }
    return { busy: [...busy], sessions, usage, notices: parts.flatMap(p => p.notices ?? []) };
  }

  async function upgrade(expected: Build, force = false, sdk?: string | null) {
    const prev = proxy.fleet;
    if (!compatible(expected, local)) throw Error('Incompatible runtime protocol or storage. Use service restart --when-idle');
    if (prev?.active.version === expected.version && !force) return;
    const active = await prepare(expected, prev?.active, sdk);
    try {
      await proxy.transfer(async () => {
        const draining = prev ? [...prev.draining] : [];
        try {
          let idleOwner: Runtime | undefined;
          if (prev) {
            const sessions = await call<string[]>(ctl(prev.active), 'drain', { sdk: sdk !== undefined });
            if (sessions.length) draining.push({ ...prev.active, sessions });
            else idleOwner = prev.active;
          }
          // Include the previous owner's quota even with no live sessions.
          const snapshot = await collect(idleOwner ? [...draining, idleOwner] : draining);
          // The manifest is the commit point. After a gateway crash the next
          // gateway can finish activation, or reactivate the previous owner.
          persist({ ...local, active, draining });
          await call(ctl(active), 'activate', { ...snapshot, resume: !prev });
        } catch (err) {
          if (prev) {
            persist(prev);
            await call(ctl(prev.active), 'activate', await collect(prev.draining));
          } else {
            proxy.fleet = undefined;
            rmSync(manifest, { force: true });
          }
          throw err;
        }
      });
    } catch (err) {
      void retire(active).catch(log);
      throw err;
    }
    if (prev && !proxy.fleet!.draining.some(r => r.id === prev.active.id)) void retire(prev.active).catch(log);
  }

  // If a cached SDK is missing or unusable after a crash, keep the
  // service reachable using the SDK shipped in the checkout.
  async function recover(expected: Build, previous: Runtime) {
    if (!previous.sdk) return prepare(expected);
    try { return await prepare(expected, previous); }
    catch (err) {
      log(err);
      return prepare(expected);
    }
  }

  let quiet = new Set<string>();
  async function reconcile() {
    const f = proxy.fleet!;
    if (!alive(f.active.pid)) {
      // Do not silently take over from an unresponsive, still-live process.
      const replacement = await recover(build(), f.active);
      const next = { ...f, active: replacement };
      const snap = await collect(f.draining.filter(r => alive(r.pid)));
      persist(next);
      await call(ctl(replacement), 'activate', snap);
      void cleanup(f.active).catch(log);
      return;
    }
    if (!f.draining.length) return;
    const live = f.draining.filter(r => alive(r.pid));
    const snap = await collect(live);
    const idle = live.flatMap(r => r.sessions).filter(id => !snap.busy.includes(id));
    let release = idle.filter(id => quiet.has(id));
    quiet = new Set(idle);
    // A slow request can outlast the grace period. Cross-check Claude's
    // process registry before asking the old runtime to close a live query.
    const check = snap.sessions.filter(({ summary: s }) => release.includes(s.id) &&
      s.live && !s.tasks?.length && (!s.agent || s.agent === 'claude'));
    if (check.length) {
      const agents = await activeAgents({});
      for (const { summary: s } of check) {
        if (agents.some(a => a.sessionId === s.id && a.status === 'busy')) quiet.delete(s.id);
      }
      release = release.filter(id => quiet.has(id));
    }
    if (!release.length && live.length === f.draining.length) {
      await call(ctl(f.active), 'sync', snap);
      return;
    }
    await proxy.transfer(async () => {
      const data = await collect(live, release);
      const done = release.filter(id => !data.busy.includes(id));
      const draining = live.map(r => ({ ...r, sessions: r.sessions.filter(id => !done.includes(id)) })).filter(r => r.sessions.length);
      // Import final settings and read marks before removing any route.
      await call(ctl(f.active), 'sync', { ...data, flush: true });
      persist({ ...f, draining });
      await call(ctl(f.active), 'sync', { ...data, sessions: data.sessions.filter(row => !done.includes(row.summary.id)) });
      for (const r of f.draining) if (!draining.some(d => d.id === r.id)) void retire(r).catch(log);
    });
  }

  let changing = true;
  let poll: Promise<void> | undefined;
  const admin = await control(socket(home), async (action, body) => {
    if (action === 'status') {
      const f = proxy.fleet;
      if (!f) throw Error('Gateway not ready');
      const state = await inspect(f.active);
      return { ...f, pid: process.pid, changing, installing: state.installing,
        reloadConfig: initial !== settings(), active: { ...f.active, sessions: state.busy } };
    }
    if (changing || !proxy.fleet) throw Error('Gateway busy');
    changing = true;
    try {
      await poll;
      if (action === 'sdk') {
        const { owner, version, expected } = JSON.parse(body);
        const f = proxy.fleet;
        if (initial !== settings() || owner !== f.active.id || expected.version !== f.active.version ||
            expected.version !== build().version || (version !== null && typeof version !== 'string')) {
          throw Error('Server build or owner changed');
        }
        await upgrade(expected, true, version);
        return proxy.fleet;
      }
      if (action === 'upgrade') {
        if (initial !== settings()) throw Error('Server configuration changed. Use service update');
        const { expected, force } = JSON.parse(body);
        await upgrade(expected, force);
        return proxy.fleet;
      }
      if (action === 'stop') {
        await proxy.transfer(async () => {
          const f = proxy.fleet!;
          const status = await Promise.all(all(f).map(inspect));
          if (status.some(s => s.busy.length || s.installing)) throw Error('Runtime is busy');
          await call(ctl(f.active), 'sync', { ...await collect(f.draining), flush: true });
          proxy.fleet = undefined;
          rmSync(manifest, { force: true });
          await Promise.all(all(f).map(retire));
        });
        return;
      }
      throw Error('Unknown gateway action');
    } finally { changing = false; }
  });

  // Reserve the public port before a new owner can write state or resume
  // interrupted sessions. The proxy returns 503 until activation commits.
  const tls = cfg.data.tlsCert && cfg.data.tlsKey;
  const server = tls
    ? https({ cert: readFileSync(cfg.data.tlsCert!), key: readFileSync(cfg.data.tlsKey!) }, proxy.handle)
    : http(proxy.handle);
  const { host, port } = splitHostPort(cfg.data.listen);
  server.headersTimeout = 10_000;
  server.requestTimeout = 0;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  console.log('binaryd gateway listening on ' + cfg.data.listen);
  if (!['127.0.0.1', 'localhost', '::1'].includes(host) && !tls) {
    log('WARNING: plain HTTP on non-loopback address. Use TLS, a tunnel or a private network.');
  }

  let saved: Fleet | undefined;
  try { saved = JSON.parse(readFileSync(manifest, 'utf8')); }
  catch (err) { if (!absent(err)) throw err; }
  if (saved) {
    // A stale PID may already belong to an unrelated process after reboot.
    const connected = new Map<string, Status>();
    for (const r of all(saved)) {
      if (!alive(r.pid)) continue;
      const status = await inspect(r).catch(err => { if (!absent(err)) throw err; });
      if (!status) continue;
      if (status.pid !== r.pid || !compatible(status, local)) throw Error('Wrong runtime identity');
      connected.set(r.id, status);
    }
    const draining = saved.draining.filter(r => connected.has(r.id));
    const active = connected.has(saved.active.id) ? saved.active : await recover(local, saved.active);
    const state = connected.get(active.id) ?? await inspect(active);
    await ready(cfg, active.id);
    await proxy.transfer(async () => {
      persist({ ...local, active, draining });
      await call(ctl(active), 'activate', { ...await collect(draining), resume: state.role === 'standby' });
    });
  } else await upgrade(local);
  setInterval(() => {
    if (changing || poll || !proxy.fleet) return;
    poll = reconcile().catch(log).finally(() => { poll = undefined; });
  }, 500);
  // The runtime sockets survive a gateway restart. Remove unused builds
  // left by a crash only after reconnecting to the recorded owners.
  const keep = new Set(all(proxy.fleet!).map(r => r.id));
  for (const name of await readdir(releases)) {
    if (/^[0-9a-f]{12}$/.test(name) && !keep.has(name)) void rm(join(releases, name), { recursive: true, force: true }).catch(log);
  }
  changing = false;
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => {
    admin.close();
    server.close();
    server.closeAllConnections();
    process.exit(0);
  });
}
