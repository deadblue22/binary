// Entry of the network utility process (Electron utilityProcess). The main
// process sends the server list (with tokens) and, per renderer, one end of
// a MessageChannel; everything else flows directly between that port and
// NetCore, without passing through the main process. The main process also
// asks here for images (its app://app/image/… protocol), for files to
// preview (binary-file://, src/main/file-preview.ts) and, at quit, for
// the cache to be written out. The cache folder comes in BINARY_ELECTRON_CACHE.

import { NetCore, type NetClient } from './core.ts';
import type { MainToNet, NetToMain, NetToRenderer, RendererToNet } from '../shared/protocol.ts';

interface PortLike {
  on(event: 'message', fn: (e: { data: unknown }) => void): void;
  on(event: 'close', fn: () => void): void;
  postMessage(msg: unknown): void;
  start(): void;
}

interface ParentPort {
  on(event: 'message', fn: (e: { data: unknown; ports: PortLike[] }) => void): void;
  postMessage(msg: unknown): void;
}

const parentPort = (process as unknown as { parentPort: ParentPort }).parentPort;
// Connection changes go to stdout, which the main process writes to the app's log (src/main/log.ts).
const core = new NetCore(undefined, { cacheDir: process.env.BINARY_ELECTRON_CACHE || undefined, log: (line) => console.log(line) });
const reply = (m: NetToMain) => parentPort.postMessage(m);

parentPort.on('message', (e) => {
  const msg = e.data as MainToNet;
  if (msg.t === 'config') core.configure(msg.servers, msg.lang);
  else if (msg.t === 'port' && e.ports[0]) {
    const port = e.ports[0];
    const client: NetClient = { post: (m: NetToRenderer) => port.postMessage(m) };
    const handle = core.attach(client);
    port.on('message', (ev) => handle(ev.data as RendererToNet));
    port.on('close', () => core.detach(client));
    port.start();
  } else if (msg.t === 'image') {
    void core.image(msg.server, msg.session, msg.key).then(
      (r) => reply(r.ok ? { t: 'image', id: msg.id, ok: true, data: r.data, type: r.type } : { t: 'image', id: msg.id, ok: false, status: r.status }),
      () => reply({ t: 'image', id: msg.id, ok: false, status: 500 }),
    );
  } else if (msg.t === 'file') {
    void core.file(msg.server, msg.session, msg.path).then(
      (r) => reply(r.ok ? { t: 'file', id: msg.id, ok: true, data: r.data, type: r.type } : { t: 'file', id: msg.id, ok: false, status: r.status, error: r.error }),
      (err: unknown) => reply({ t: 'file', id: msg.id, ok: false, status: 0, error: String(err) }),
    );
  } else if (msg.t === 'flush') {
    core.flush();
    reply({ t: 'flushed', id: msg.id });
  }
});

process.on('SIGTERM', () => {
  core.shutdown();
  process.exit(0);
});
