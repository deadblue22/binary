// Route session operations to their owner. Leave authentication, localization
// and REST responses to the runtime. Never replay a mutation on failure.
import { request, type ClientRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { constants, createGzip, type Gzip } from 'node:zlib';
import { dirname, join } from 'node:path';
import { socket, type Fleet } from './control.js';

export function sessionId(url: URL): string | undefined {
  if (url.pathname === '/api/v1/commands') return url.searchParams.get('session') ?? undefined;
  const m = /^\/api\/v1\/sessions\/([^/]+)(\/.*)?$/.exec(url.pathname);
  if (m && m[2] !== '/fork') return decodeURIComponent(m[1]);
}

export class Proxy {
  private streams = new Set<() => void>();
  private barrier?: Promise<void>;
  private writes = new Set<Promise<void>>();
  fleet?: Fleet;

  private dir: string;
  constructor(home: string) { this.dir = dirname(socket(home)); }

  // Only the short ownership transfer blocks writes. Preparing the build,
  // indexing history and waiting for old turns all happen outside this gate.
  async transfer<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    this.barrier = new Promise(resolve => { release = resolve; });
    try {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([Promise.all(this.writes), new Promise((_, reject) => {
          timer = setTimeout(() => reject(Error('Write in progress, retry upgrade')), 5000);
        })]);
      } finally { clearTimeout(timer); }
      return await fn();
    } finally {
      this.barrier = undefined;
      release();
      for (const route of this.streams) route();
    }
  }

  handle = async (req: IncomingMessage, res: ServerResponse) => {
    let url: URL, id: string | undefined;
    try {
      url = new URL(req.url!, 'http://localhost');
      if (url.pathname.startsWith('//')) throw Error('Invalid path');
      decodeURIComponent(url.pathname);
      id = sessionId(url);
    } catch { res.writeHead(400).end(); return; }
    while (this.barrier) await this.barrier;
    if (res.destroyed) return;
    if (!this.fleet) { res.writeHead(503).end(); return; }
    const stream = req.method === 'GET' && /^\/api\/v1\/(sessions\/[^/]+\/)?events$/.test(url.pathname);
    const headers = { ...req.headers };
    delete headers.connection;
    const gzip = stream && url.searchParams.get('compress') === 'gzip' && /\bgzip\b/.test(headers['accept-encoding'] ?? '');
    if (stream) delete headers['accept-encoding'];
    let zip: Gzip | undefined;
    let upstream: ClientRequest | undefined;
    let target: string | undefined;
    let done = () => {};
    if (req.method !== 'GET') {
      const write = new Promise<void>(resolve => { done = resolve; });
      this.writes.add(write);
      void write.then(() => this.writes.delete(write));
    }
    const route = () => {
      const fleet = this.fleet;
      if (!fleet || res.destroyed) return;
      const next = (id && fleet.draining.find(r => r.sessions.includes(id)) || fleet.active).id;
      if (target === next) return;
      if (target) {
        upstream?.destroy();
        for (const key of ['since', 'after', 'gen']) url.searchParams.delete(key);
      }
      target = next;
      const path = url.pathname + url.search;
      const out = request({ socketPath: join(this.dir, next), method: req.method, path, headers, agent: false });
      upstream = out;
      const fail = () => {
        done();
        if (upstream !== out || res.destroyed) return;
        if (res.headersSent) res.destroy();
        else res.writeHead(503).end();
      };
      out.on('error', fail);
      out.on('response', incoming => {
        if (out !== upstream) { incoming.destroy(); return; }
        incoming.on('error', fail).on('end', done);
        if (res.destroyed) { incoming.resume(); return; }
        const code = incoming.statusCode!;
        const h = { ...incoming.headers };
        h['x-binary-runtime'] = next;
        delete h.connection;
        if (!stream || code !== 200 || !incoming.headers['content-type']?.startsWith('text/event-stream')) {
          if (res.headersSent) { incoming.destroy(); res.destroy(); return; }
          res.writeHead(code, h);
          incoming.pipe(res);
          return;
        }
        if (!res.headersSent) {
          if (gzip) {
            h['content-encoding'] = 'gzip';
            zip = createGzip({ flush: constants.Z_SYNC_FLUSH });
            zip.pipe(res);
          }
          res.writeHead(200, h);
        }
        // Keep the downstream (including its gzip stream) open across a
        // change of owner. Never splice half an SSE frame into a snapshot.
        const sink = zip ?? res;
        let pending = '';
        incoming.setEncoding('utf8').on('data', (chunk: string) => {
          if (out !== upstream) return;
          const boundary = pending.endsWith('\n') && chunk.startsWith('\n');
          pending += chunk;
          if (!boundary && !chunk.includes('\n\n')) return;
          const end = pending.lastIndexOf('\n\n');
          if (end < 0) return;
          if (!sink.write(pending.slice(0, end + 2))) {
            incoming.pause();
            sink.once('drain', () => incoming.resume());
          }
          pending = pending.slice(end + 2);
        });
        incoming.on('end', () => { if (out === upstream) sink.end(); });
      });
      if (stream) out.end();
      else req.pipe(out);
    };
    if (stream) this.streams.add(route);
    res.on('close', () => {
      this.streams.delete(route);
      zip?.destroy();
      if (req.method === 'GET' || !req.complete) upstream?.destroy();
    });
    route();
  };
}
