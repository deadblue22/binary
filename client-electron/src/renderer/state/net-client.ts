// The renderer's side of the network process connection: typed calls
// (shared/protocol.ts NetCalls) as promises, and event listeners. The port
// arrives from the preload through window.postMessage.

import type { NetCalls, NetToRenderer, RendererToNet, StreamEvent } from '../../shared/protocol.ts';

export class NetError extends Error {
  readonly status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
  }
}

type Async<T> = { [K in keyof T]: T[K] extends (...a: infer A) => infer R ? (...a: A) => Promise<Awaited<R>> : never };

export class NetClient {
  private port: MessagePort | null = null;
  private queue: RendererToNet[] = [];
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private streams = new Map<number, (ev: StreamEvent) => void>();
  /** Stream events that arrived before their listener (the reply and the first event race). */
  private early = new Map<number, StreamEvent[]>();
  private listeners = new Set<(m: NetToRenderer) => void>();
  readonly call: Async<NetCalls>;

  constructor() {
    this.call = new Proxy({} as Async<NetCalls>, {
      get: (_t, method: string) => (...args: unknown[]) => this.invoke(method as keyof NetCalls, args),
    });
  }

  /** Waits for the port from the preload (and again after a network process restart). */
  listen(win: Window): void {
    win.addEventListener('message', (e: MessageEvent) => {
      if (e.data !== 'binary:net-port' || e.source !== win || !e.ports[0]) return;
      this.attach(e.ports[0]);
    });
  }

  attach(port: MessagePort): void {
    this.port?.close();
    this.port = port;
    port.onmessage = (e: MessageEvent<NetToRenderer>) => this.receive(e.data);
    port.start();
    port.postMessage({ t: 'hello' } satisfies RendererToNet);
    for (const m of this.queue.splice(0)) port.postMessage(m);
  }

  on(fn: (m: NetToRenderer) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Routes a session stream's events to `fn`. */
  onStream(sub: number, fn: (ev: StreamEvent) => void): void {
    this.streams.set(sub, fn);
    for (const ev of this.early.get(sub) ?? []) fn(ev);
    this.early.delete(sub);
  }

  offStream(sub: number): void {
    this.streams.delete(sub);
    this.early.delete(sub);
  }

  private invoke(method: keyof NetCalls, args: unknown[]): Promise<unknown> {
    const id = this.nextId++;
    const msg: RendererToNet = { t: 'call', id, method, args };
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      if (this.port) this.port.postMessage(msg);
      else this.queue.push(msg);
    });
  }

  private receive(m: NetToRenderer): void {
    if (m.t === 'reply') {
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      if (m.ok) p.resolve(m.value);
      else p.reject(new NetError(m.error, m.status));
      return;
    }
    if (m.t === 'stream') {
      const fn = this.streams.get(m.sub);
      if (fn) fn(m.ev);
      else {
        const list = this.early.get(m.sub) ?? [];
        list.push(m.ev);
        this.early.set(m.sub, list);
      }
      return;
    }
    for (const fn of this.listeners) fn(m);
  }
}
