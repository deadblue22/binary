// Local-only control plane. No control request is ever served on the API socket.
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Summary } from './manager.js';
import type { PlanUsage } from './session.js';
import type { SessionRecord } from './store.js';

// Bump for incompatible control messages or shared persistent data respectively.
export const PROTOCOL = 1;
export const STORAGE = 1;
export const root = fileURLToPath(new URL('../../', import.meta.url));

export interface Build {
  protocol: number;
  storage: number;
  gateway: string;
  version: string;
}

export function build(): Build {
  const hash = createHash('sha256');
  const files = readdirSync(join(root, 'dist/src')).filter(f => f.endsWith('.js')).sort();
  const gateway = ['control.js', 'gateway.js', 'proxy.js', 'service.js', 'config.js', 'sdk-update.js'];
  for (const f of gateway) hash.update(readFileSync(join(root, 'dist/src', f)));
  const revision = hash.copy().digest('hex').slice(0, 12);
  for (const f of files) hash.update(readFileSync(join(root, 'dist/src', f)));
  for (const f of ['package-lock.json', 'package.json', ...readdirSync(join(root, 'locales')).sort().map(f => 'locales/' + f)])
    hash.update(readFileSync(join(root, f)));
  return { protocol: PROTOCOL, storage: STORAGE, gateway: revision, version: hash.digest('hex').slice(0, 12) };
}

export function compatible(a: Build, b: Build): boolean {
  return a.protocol === b.protocol && a.storage === b.storage;
}

export interface Snapshot {
  notices?: import('./notify.js').Notice[];
  usage?: PlanUsage;
  busy: string[];
  sessions: { summary: Summary; record?: SessionRecord }[];
}

export interface Runtime {
  sdk?: string;
  id: string;
  pid: number;
  version: string;
  sessions: string[];
}

export interface GatewayStatus extends Fleet {
  pid: number;
  changing: boolean;
  reloadConfig: boolean;
  installing: boolean;
}

export interface Fleet extends Build {
  active: Runtime;
  draining: Runtime[];
}

export function socket(home: string, name = 'gateway'): string {
  home = realpathSync(home);
  let dir = join(home, 'run');
  if (Buffer.byteLength(dir) > 80) {
    const key = createHash('sha256').update(home).digest('hex').slice(0, 24);
    dir = join('/tmp', 'binary-' + key);
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.uid !== process.getuid?.() || (st.mode & 0o077)) throw Error('Unsafe socket directory: ' + dir);
  return join(dir, name);
}

export function call<T = unknown>(path: string, action: string, data: unknown = {}, timeout = 15_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: path, method: 'POST', path: '/' + action, agent: false }, res => {
      let body = '';
      res.setEncoding('utf8').on('data', chunk => body += chunk).on('error', reject).on('end', () => {
        try {
          if (res.statusCode !== 200) throw Error(body);
          resolve(JSON.parse(body));
        } catch (err) { reject(err); }
      });
    });
    req.setTimeout(timeout, () => req.destroy(Error(action + ' timed out')));
    req.on('error', reject);
    req.end(JSON.stringify(data));
  });
}

export function absent(err: unknown): boolean {
  return ['ENOENT', 'ECONNREFUSED'].includes((err as NodeJS.ErrnoException).code ?? '');
}

export async function listen(server: Server, path: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, () => { server.off('error', reject); resolve(); });
  });
}

export async function control(path: string, handle: (action: string, body: string) => Promise<unknown>) {
  const server = createServer(async (req, res) => {
    try {
      if (req.method !== 'POST') throw Error('POST required');
      let body = '';
      for await (const chunk of req.setEncoding('utf8')) body += chunk;
      const result = await handle(req.url!.slice(1), body);
      res.end(JSON.stringify(result ?? {}));
    } catch (err) {
      res.writeHead(409).end((err as Error).message);
    }
  });
  try {
    await listen(server, path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw err;
    try { await call(path, 'status'); throw err; }
    catch (probe) { if (!absent(probe)) throw probe; }
    rmSync(path, { force: true });
    await listen(server, path);
  }
  return server;
}
