// The main process watches the global stream even with all windows closed.
// Inbox snapshots update the badge silently. Only live agent events post alerts.
import type { NetToRenderer } from '../shared/protocol.ts';
import { tr } from '../shared/i18n.ts';

export type NoteKind = 'Agent update' | 'Agent needs attention';

/** A notification to post. A repeat with the same `id` replaces the earlier one. */
export interface Note {
  id: string;
  noticeId: string;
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
  /** The unread notification total over every server changed. */
  badge(total: number): void;
}

export class SessionWatch {
  private servers = new Map<string, number>();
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

  /** Unread agent notifications over every server (what the badge shows). */
  total(): number {
    let n = 0;
    for (const s of this.servers.values()) n += s;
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
          id: 'agent-' + server + '-' + ev.id, noticeId: ev.id, kind, server, session: ev.session,
          title: tr(kind), subtitle: show ? ev.title : '', body: show ? ev.message : tr('Open Binary to view the session.'),
        });
      } else if (ev.type === 'notificationInbox') {
        this.servers.set(msg.server, ev.unread.length);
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
