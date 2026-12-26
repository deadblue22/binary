// The main process watches the global stream even with all windows closed.
// Only explicit agent notifications can post alerts. Session summaries feed
// the Dock badge, which needs just the nonzero pending counts.
import type { NetToRenderer } from '../shared/protocol.ts';
import { tr } from '../shared/i18n.ts';

export type NoteKind = 'Agent update' | 'Agent needs attention';

/** A notification to post. A repeat with the same `id` replaces the earlier one. */
export interface Note {
  id: string;
  kind: NoteKind;
  title: string;
  subtitle: string;
  body: string;
  server: string;
  session: string;
}

export interface WatchHooks {
  viewing?(server: string, session: string): boolean;
  previews?(): boolean;
  notify(n: Note): void;
  /** The sum of pending approvals over every server changed. */
  badge(total: number): void;
}

interface ServerSessions {
  pendingBySession: Map<string, number>;
  pending: number;
}

export class SessionWatch {
  private servers = new Map<string, ServerSessions>();
  private shown = -1;
  private readonly hooks: WatchHooks;

  constructor(hooks: WatchHooks) {
    this.hooks = hooks;
  }

  /** The network process restarted: its replay brings everything again. */
  reset(): void {
    this.servers.clear();
    this.publish();
  }

  /** Pending approvals over every server (what the badge shows). */
  total(): number {
    let n = 0;
    for (const s of this.servers.values()) n += s.pending;
    return n;
  }

  handle(msg: NetToRenderer): void {
    if (msg.t === 'servers') {
      const keep = new Set(msg.servers.map((s) => s.id));
      for (const id of [...this.servers.keys()]) if (!keep.has(id)) this.servers.delete(id);
      this.publish();
    } else if (msg.t === 'global') {
      const ev = msg.ev;
      if (ev.type === 'agentNotification') {
        const server = msg.server;
        if (this.hooks.viewing?.(server, ev.session)) return;
        const kind = ev.priority === 'high' ? 'Agent needs attention' : 'Agent update';
        const show = this.hooks.previews?.();
        this.hooks.notify({
          id: 'agent-' + server + '-' + ev.id, kind, server, session: ev.session,
          title: tr(kind), subtitle: show ? ev.title : '', body: show ? ev.message : tr('Open Binary to view the session.'),
        });
      } else if (ev.type === 'sessions') {
        const s: ServerSessions = { pendingBySession: new Map(), pending: 0 };
        for (const x of ev.sessions) {
          if (!x.pending) continue;
          s.pendingBySession.set(x.id, x.pending);
          s.pending += x.pending;
        }
        this.servers.set(msg.server, s);
        this.publish();
      } else if (ev.type === 'session' || ev.type === 'removed') {
        const id = ev.type === 'removed' ? ev.id : ev.session.id;
        const pending = ev.type === 'removed' ? 0 : ev.session.pending ?? 0;
        let s = this.servers.get(msg.server);
        const old = s?.pendingBySession.get(id) ?? 0;
        if (old === pending) return;
        if (!s) this.servers.set(msg.server, (s = { pendingBySession: new Map(), pending: 0 }));
        if (pending) s.pendingBySession.set(id, pending);
        else s.pendingBySession.delete(id);
        s.pending += pending - old;
        this.publish();
      }
    }
  }

  private publish(): void {
    const n = this.total();
    if (n === this.shown) return;
    this.shown = n;
    this.hooks.badge(n);
  }
}
