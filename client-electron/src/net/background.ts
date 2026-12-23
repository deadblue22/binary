// The utility process can follow a turn without a renderer. Keep the same
// SSE connection across fast switches, but never subscribe to an entire
// archive or let idle sessions keep their server-side logs loaded forever.
import type { GlobalEvent, Summary } from '../shared/wire.ts';
import type { SessionStream } from './session-stream.ts';

const LIMIT = 8; // per server, excluding open views
const GRACE_MS = 30_000;

function active(s: Summary): boolean {
  return s.live && !s.requiresHandoff && (s.state === 'running' || s.state === 'starting' || s.state === 'waiting'
    || !!s.queued?.length || !!s.tasks?.some(t => !t.ambient));
}

export class BackgroundSessions {
  private running = new Set<string>();
  private streams = new Map<string, SessionStream>();
  private expiry = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly open: (id: string) => boolean;
  private readonly create: (id: string) => SessionStream;

  constructor(open: (id: string) => boolean, create: (id: string) => SessionStream) {
    this.open = open;
    this.create = create;
  }

  update(ev: GlobalEvent): void {
    if (ev.type === 'sessions') {
      this.running = new Set(ev.sessions.filter(active).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map(s => s.id));
      const ids = new Set(ev.sessions.map(s => s.id));
      for (const id of this.streams.keys()) if (!ids.has(id)) this.take(id)?.stop();
    } else if (ev.type === 'session') {
      const id = ev.session.id;
      const busy = active(ev.session);
      if (busy === this.running.has(id)) return;
      if (busy) this.running.add(id);
      else this.running.delete(id);
    } else if (ev.type === 'removed') {
      this.running.delete(ev.id);
      this.take(ev.id)?.stop();
    } else return;
    this.fill();
  }

  /** Newly active sessions have priority over idle ones. Do not churn
   * existing streams when more than LIMIT turns keep sending updates. */
  fill(): void {
    for (const id of this.streams.keys()) {
      if (this.running.has(id)) {
        clearTimeout(this.expiry.get(id));
        this.expiry.delete(id);
      } else if (!this.expiry.has(id)) {
        const timer = setTimeout(() => this.take(id)?.stop(), GRACE_MS);
        this.expiry.set(id, timer);
      }
    }
    for (const id of this.running) {
      if (this.streams.has(id) || this.open(id)) continue;
      if (this.streams.size >= LIMIT) {
        const oldest = this.expiry.keys().next().value;
        if (!oldest) break;
        this.take(oldest)?.stop();
      }
      const stream = this.create(id);
      this.streams.set(id, stream);
      stream.start();
    }
  }

  park(stream: SessionStream): void {
    const id = stream.session;
    if (this.open(id)) return stream.stop();
    // An idle tab must not evict a live stream just to have fill() reopen it.
    if (this.streams.size >= LIMIT && !this.expiry.size && !this.running.has(id)) return stream.stop();
    stream.background();
    if (this.streams.size >= LIMIT) {
      const oldest = this.expiry.keys().next().value ?? this.streams.keys().next().value;
      if (oldest) this.take(oldest)?.stop();
    }
    this.streams.set(id, stream);
    this.fill();
  }

  take(id: string): SessionStream | undefined {
    clearTimeout(this.expiry.get(id));
    this.expiry.delete(id);
    const stream = this.streams.get(id);
    this.streams.delete(id);
    return stream;
  }

  restart(): void {
    for (const stream of this.streams.values()) stream.restart();
  }

  stop(): void {
    this.running.clear();
    for (const id of this.streams.keys()) this.take(id)?.stop();
  }
}
