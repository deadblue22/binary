// Entry of the network utility process (Electron utilityProcess). The main
// process sends the server list (with tokens) and, per renderer, one end of
// a MessageChannel; everything else flows directly between that port and
// NetCore, without passing through the main process.

import { NetCore, type NetClient } from './core.ts';
import type { MainToNet, NetToRenderer, RendererToNet } from '../shared/protocol.ts';

interface PortLike {
  on(event: 'message', fn: (e: { data: unknown }) => void): void;
  on(event: 'close', fn: () => void): void;
  postMessage(msg: unknown): void;
  start(): void;
}

interface ParentPort {
  on(event: 'message', fn: (e: { data: unknown; ports: PortLike[] }) => void): void;
}

const parentPort = (process as unknown as { parentPort: ParentPort }).parentPort;
const core = new NetCore();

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
  }
});

process.on('SIGTERM', () => {
  core.shutdown();
  process.exit(0);
});
