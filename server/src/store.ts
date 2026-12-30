// Persists the little state Binary owns itself: per-session settings chosen
// in Binary, how clients organize the list, and the model list last reported
// by Claude Code. Transcripts stay where Claude Code keeps them. Same file
// format as the Go server.

import type { Notice } from './notify.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomic } from './config.js';

export interface SessionRecord {
  id: string;
  cwd?: string;
  title?: string;
  /** Only known automatic titles may be replaced by ACP. Older titles may be manual. */
  agyAutoTitle?: boolean;
  model?: string;
  effort?: string;
  fastMode?: boolean;
  permissionMode?: string;
  /** The desktop app's mode when permissionMode was chosen here; once it differs, the desktop's newer choice wins. */
  desktopModeAtChoice?: string;
  /** Group tag chosen before the transcript existed (written once it does). */
  tag?: string;
  /** Session this one was started from in Binary. */
  parentId?: string;
  /** Extra environment variables for this session's claude process. */
  env?: Record<string, string>;
  /** Branch the session was started on, and the worktree created for it. */
  branch?: string;
  restored?: boolean;
  worktree?: string;
  /** Effort Claude Code last applied (reported by its Stop hook), for showing what "default" means. */
  appliedEffort?: string;
  /** Context window use after the latest turn Binary ran. */
  context?: { percent: number; tokens: number; max: number; at: string };
  createdAt: string;
  /** True for sessions started from Binary. */
  created?: boolean;
  agentSource?: string;
  requiresHandoff?: boolean;
  /** Native choices before applying Binary's overrides, for restoring Default. */
  initialModel?: string;
  initialEffort?: string;
  updatedAt?: string;
}

/**
 * How clients organize this server's sessions beyond groups (which are
 * session tags): pinned and archived sessions, the order of groups and the
 * projects (folders here with settings for new sessions), kept here so every
 * client shows the same.
 */
export interface Layout {
  pinned: string[];
  archived: string[];
  groupOrder: string[];
  /** Kept as clients send them: objects with at least a string `id`. */
  projects: Record<string, unknown>[];
  /** When each field was last set, by the setting client's clock (ms); 0 = never. */
  at: LayoutStamps;
}

export interface LayoutStamps {
  pinned: number;
  archived: number;
  groupOrder: number;
  projects: number;
}

export const LAYOUT_FIELDS = ['pinned', 'archived', 'groupOrder'] as const;

interface StoreFile {
  unread?: Notice[];
  /** Keep receipts during the runtime handoff window, without retaining read content. */
  receipts?: Record<string, number>;
  sessions: Record<string, SessionRecord>;
  models?: unknown[];
  layout?: Layout;
  /** Per session: the updatedAt (ISO) the user had seen when they last looked at it on any client. */
  seen?: Record<string, string>;
  /** When this server started tracking seen; sessions with no entry count as seen up to here. */
  seenSince?: string;
}

export class Store {
  private readonly path: string;
  private data: StoreFile = { sessions: {} };
  private timer?: NodeJS.Timeout;

  constructor(private readonly dir: string, private writable = true, private readonly ownsFile?: () => boolean) {
    this.path = join(dir, 'sessions.json');
    try {
      const parsed = JSON.parse(readFileSync(this.path, 'utf8')) as StoreFile;
      this.data = {
        sessions: parsed.sessions ?? {}, models: parsed.models, layout: parsed.layout,
        unread: parsed.unread, receipts: parsed.receipts,
        seen: parsed.seen, seenSince: parsed.seenSince,
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }

  get(id: string): SessionRecord | undefined {
    const r = this.data.sessions[id];
    return r ? { ...r } : undefined;
  }

  all(): SessionRecord[] {
    return Object.values(this.data.sessions).map((r) => ({ ...r }));
  }

  /** Applies fn to the record for id (creating it) and schedules a save. */
  update(id: string, fn: (r: SessionRecord) => void): SessionRecord {
    let r = this.data.sessions[id];
    if (!r) {
      r = { id, createdAt: new Date().toISOString() };
      this.data.sessions[id] = r;
    }
    fn(r);
    this.schedule();
    return { ...r };
  }

  layout(): Layout {
    const l = this.data.layout;
    return {
      pinned: [...(l?.pinned ?? [])],
      archived: [...(l?.archived ?? [])],
      groupOrder: [...(l?.groupOrder ?? [])],
      projects: (l?.projects ?? []).map((p) => ({ ...p })),
      at: { pinned: 0, archived: 0, groupOrder: 0, projects: 0, ...l?.at },
    };
  }

  setLayout(l: Layout): void {
    this.data.layout = l;
    this.schedule();
  }

  /**
   * How far the user has looked at session id: its own mark, else when
   * tracking started (set on first use, so older sessions don't all turn up
   * as unseen).
   */
  seenAt(id: string): string {
    if (!this.data.seenSince) {
      this.data.seenSince = new Date().toISOString();
      this.schedule();
    }
    return this.data.seen?.[id] ?? this.data.seenSince;
  }

  /** Moves session id's mark forward to at; never back. Returns whether it moved. */
  markSeen(id: string, at: string): boolean {
    if (at <= this.seenAt(id)) return false;
    (this.data.seen ??= {})[id] = at;
    this.schedule();
    return true;
  }

  /** Drops the marks of sessions that are gone. */
  pruneSeen(keep: (id: string) => boolean): void {
    const seen = this.data.seen;
    if (!seen) return;
    let changed = false;
    for (const id of Object.keys(seen)) {
      if (!keep(id)) {
        delete seen[id];
        changed = true;
      }
    }
    if (changed) this.schedule();
  }

  unread(): readonly Notice[] { return this.data.unread ?? []; }

  addNotification(n: Notice): boolean {
    if (this.data.receipts?.[n.id] || this.unread().some(x => x.id === n.id)) return false;
    // Bound both the on-disk inbox and its initial SSE snapshot.
    this.data.unread = [n, ...this.unread()].sort((a, b) => b.at - a.at).slice(0, 500);
    this.schedule();
    return true;
  }

  readNotifications(ids: Set<string>): boolean {
    const removed = this.unread().filter(n => ids.has(n.id));
    if (!removed.length) return false;
    this.data.unread = this.unread().filter(n => !ids.has(n.id));
    const receipts = this.data.receipts ??= {};
    for (const n of removed) receipts[n.id] = n.at;
    const cutoff = Date.now() - 300_000;
    for (const [id, at] of Object.entries(receipts)) if (at <= cutoff) delete receipts[id];
    this.schedule();
    return true;
  }

  models(): unknown[] | undefined {
    return this.data.models;
  }

  setModels(models: unknown[]): boolean {
    if (JSON.stringify(models) === JSON.stringify(this.data.models)) return false;
    this.data.models = models;
    this.schedule();
    return true;
  }

  // A warming or draining runtime has its own in-memory view, but only
  // the active runtime may replace sessions.json.
  get active(): boolean { return this.writable; }

  suspend(): void {
    this.flush();
    this.writable = false;
  }

  activate(reload: boolean): void {
    if (reload) this.data = new Store(this.dir, false).data;
    this.writable = true;
  }

  importSession(record: SessionRecord): void {
    if (JSON.stringify(this.data.sessions[record.id]) === JSON.stringify(record)) return;
    this.data.sessions[record.id] = record;
    this.schedule();
  }

  private schedule(): void {
    if (!this.writable) return;
    if (this.timer) return;
    this.timer = setTimeout(() => this.flush(), 500);
  }

  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.writable || (this.ownsFile && !this.ownsFile())) return;
    writeFileAtomic(this.path, JSON.stringify(this.data, null, 2) + '\n', 0o600);
  }
}
