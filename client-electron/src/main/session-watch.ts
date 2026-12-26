// What the main process keeps of every server's session list, for
// notifications and the Dock badge (the Swift Notifier, App/BinaryApp.swift).
// It listens on its own port to the network process, as a window does, so it
// runs with no window open. Pure (no Electron): notifier.ts posts and badges.
//
// Per event the work is constant: a session update compares one summary with
// the one before it and moves that server's pending total by the difference.
// Only a full list (`sessions`, which already carries every summary) counts
// that server again. Unlike the Swift client, the badge follows full lists,
// removals and the saved list shown at launch, so it never goes stale (§0.5).

import type { NetToRenderer } from '../shared/protocol.ts';
import type { Summary } from '../shared/wire.ts';
import { isBusy, status } from '../renderer/ui/status.ts';
import { tr } from '../shared/i18n.ts';

/** The fields of a summary the rules read, kept per session (not the whole summary). */
export type Slim = Pick<Summary, 'id' | 'title' | 'project' | 'state' | 'pending' | 'live' | 'requiresHandoff' | 'external' | 'activity' | 'lastSummary' | 'preview' | 'error'>;

export function slim(s: Summary): Slim {
  return {
    id: s.id, title: s.title, project: s.project, state: s.state, pending: s.pending ?? 0, live: s.live,
    requiresHandoff: s.requiresHandoff, external: s.external, activity: s.activity, lastSummary: s.lastSummary,
    preview: s.preview, error: s.error,
  };
}

/** Notification kinds, in English (the title goes through tr()). */
export type NoteKind = 'Needs approval' | 'Finished' | 'Error' | 'Agent update' | 'Agent needs attention';

/**
 * Notifier.transition: what to post when a session known before (`old`)
 * changes into `next` while the app is not active. First match wins. Only a
 * change of state or pending counts (ServerConnection.upsert).
 */
export function decide(old: Slim | undefined, next: Slim, active: boolean): { kind: NoteKind; body: string } | null {
  if (!old || active) return null;
  if (old.state === next.state && old.pending === next.pending) return null;
  const was = status(old as Summary);
  const now = status(next as Summary);
  if (next.pending > old.pending) return { kind: 'Needs approval', body: next.activity ?? next.title };
  if (isBusy(was) && now === 'idle' && next.live) return { kind: 'Finished', body: next.lastSummary ?? next.preview ?? next.title };
  if (now === 'error' && was !== 'error') return { kind: 'Error', body: next.error ?? next.title };
  return null;
}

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
  /** Whether the app is active (frontmost): nothing is posted then. */
  active(): boolean;
  viewing?(server: string, session: string): boolean;
  previews?(): boolean;
  notify(n: Note): void;
  /** The sum of pending approvals over every server changed. */
  badge(total: number): void;
}

interface ServerSessions {
  sessions: Map<string, Slim>;
  pending: number;
  name: string;
  infoName?: string;
  url: string;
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

  /** ServerConnection.displayName: the configured name, else the server's own, else the address. */
  serverName(id: string): string {
    const s = this.servers.get(id);
    return s ? s.name || s.infoName || s.url : '';
  }

  handle(msg: NetToRenderer): void {
    if (msg.t === 'servers') {
      const keep = new Set(msg.servers.map((s) => s.id));
      for (const id of [...this.servers.keys()]) if (!keep.has(id)) this.servers.delete(id);
      for (const v of msg.servers) {
        const s = this.server(v.id);
        s.name = v.name;
        s.url = v.url;
      }
      this.publish();
    } else if (msg.t === 'status') {
      if (msg.info?.name) this.server(msg.server).infoName = msg.info.name;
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
        const s = this.server(msg.server);
        s.sessions = new Map();
        s.pending = 0;
        for (const x of ev.sessions) {
          const v = slim(x);
          s.sessions.set(v.id, v);
          s.pending += v.pending;
        }
        this.publish();
      } else if (ev.type === 'session') {
        this.update(msg.server, ev.session);
      } else if (ev.type === 'removed') {
        const s = this.servers.get(msg.server);
        const old = s?.sessions.get(ev.id);
        if (!s || !old) return;
        s.sessions.delete(ev.id);
        s.pending -= old.pending;
        this.publish();
      }
    }
  }

  private server(id: string): ServerSessions {
    let s = this.servers.get(id);
    if (!s) this.servers.set(id, (s = { sessions: new Map(), pending: 0, name: '', url: '' }));
    return s;
  }

  private update(server: string, summary: Summary): void {
    const s = this.server(server);
    const next = slim(summary);
    const old = s.sessions.get(next.id);
    s.sessions.set(next.id, next);
    s.pending += next.pending - (old?.pending ?? 0);
    this.publish();
    const d = decide(old, next, this.hooks.active());
    if (!d) return;
    const title = tr(d.kind);
    this.hooks.notify({
      id: `${next.id}-${title}`,
      kind: d.kind,
      title: `${title} · ${next.title}`,
      subtitle: `${this.serverName(server)} · ${next.project}`,
      body: d.body,
      server,
      session: next.id,
    });
  }

  private publish(): void {
    const n = this.total();
    if (n === this.shown) return;
    this.shown = n;
    this.hooks.badge(n);
  }
}
