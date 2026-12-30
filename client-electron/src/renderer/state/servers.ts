// Servers and their connection state, plus the session list model, fed by
// the network process's events. Views read the signals; the sidebar's list
// reads the model directly and repaints once per frame when `listVersion`
// changes.

import { effect, signal } from '@preact/signals';
import type { ConnStatus, ServerView } from '../../shared/protocol.ts';
import type { AgentNotification, ServerInfo, Summary } from '../../shared/wire.ts';
import { NetClient } from './net-client.ts';
import { SessionListModel } from './session-list.ts';
import { Organizer } from './sidebar-organizer.ts';
import { isUnseen } from '../ui/status.ts';
import { tr } from '../../shared/i18n.ts';
import { hiddenServers } from './server-visibility.ts';

/** The network process's own wording of a failure, in the UI language (the server's messages come translated already). */
function netMessage(text: string): string {
  switch (text) {
    case 'Invalid token':
      return tr('Invalid token');
    case 'Invalid URL':
      return tr('Invalid URL');
    case 'Connection closed':
      return tr('Connection closed');
    default:
      return text;
  }
}

export interface ServerState {
  unread?: AgentNotification[];
  view: ServerView;
  status: ConnStatus;
  info?: ServerInfo;
}

export const net = new NetClient();
/** How the sidebar organizes sessions (sidebar.json, layout sync): state/sidebar.ts installs its persistence and requests. */
export const organizer = new Organizer();
export const list = new SessionListModel(organizer, { viewOnly: (server, s) => isViewOnlyNow(server, s) });
export const servers = signal<ServerState[]>([]);
/** Bumped (at most once per frame) when the session list changed. */
export const listVersion = signal(0);

/** Listeners for one session's summary (the open session's header and controller). */
const summaryWatchers = new Map<string, Set<(s: Summary) => void>>();

export function watchSummary(server: string, id: string, fn: (s: Summary) => void): () => void {
  const key = server + '\n' + id;
  let set = summaryWatchers.get(key);
  if (!set) summaryWatchers.set(key, (set = new Set()));
  set.add(fn);
  return () => set!.delete(fn);
}

export function summaryOf(server: string, id: string): Summary | undefined {
  return list.server(server)?.nodes.get(id)?.s;
}

/**
 * Servers hidden from the sidebar ("Show in Sidebar" off) stay connected;
 * their list events are kept here instead of in the list model, and handed
 * to it when the server is shown again.
 */
const stash = new Map<string, { sessions: Map<string, Summary> }>();

/** A summary from any stream (global or a session's): the list and watchers get it. */
export function upsertSummary(server: string, s: Summary): void {
  const st = stash.get(server);
  if (st) st.sessions.set(s.id, s);
  else {
    list.upsert(server, s);
    scheduleList();
  }
  for (const fn of summaryWatchers.get(server + '\n' + s.id) ?? []) fn(s);
}

export const displayName = (s: ServerState) => s.view.name || s.info?.name || s.view.url;

/** The list model's servers: the configured ones, in order, minus the hidden ones. */
function syncListServers(): void {
  const hidden = hiddenServers.peek();
  for (const s of servers.peek()) {
    const id = s.view.id;
    if (hidden.has(id) && !stash.has(id)) {
      // Hide: keep what the list had.
      const e = list.server(id);
      stash.set(id, { sessions: new Map(e ? [...e.nodes.values()].map((n) => [n.s.id, n.s]) : []) });
    }
  }
  list.setServers(servers.peek().filter((s) => !hidden.has(s.view.id)).map((s) => ({ id: s.view.id, name: displayName(s), os: s.info?.os })));
  for (const s of servers.peek()) {
    const id = s.view.id;
    const st = stash.get(id);
    if (st && !hidden.has(id)) {
      // Show: the list gets the sessions that arrived meanwhile.
      stash.delete(id);
      list.setOnline(id, s.status.kind === 'online');
      list.setSessions(id, [...st.sessions.values()]);
    }
  }
  for (const id of [...stash.keys()]) if (!servers.peek().some((s) => s.view.id === id)) stash.delete(id);
  scheduleList();
}

let scheduled = false;
/** Repaints the list once in the next frame. */
export function scheduleList(): void {
  if (scheduled) return;
  scheduled = true;
  requestAnimationFrame(() => {
    scheduled = false;
    listVersion.value = list.version;
  });
}

function setServer(id: string, f: (s: ServerState) => ServerState): void {
  servers.value = servers.value.map((s) => (s.view.id === id ? f(s) : s));
}

/**
 * Follows the network process: servers, their status and info, and (unless
 * `sessions` is false, as in the Settings window) the session list.
 */
export function startServers(opts: { sessions?: boolean } = {}): void {
  const sessions = opts.sessions !== false;
  if (sessions) effect(() => {
    void hiddenServers.value;
    syncListServers();
  });
  net.on((m) => {
    switch (m.t) {
      case 'servers': {
        const old = new Map(servers.value.map((s) => [s.view.id, s]));
        servers.value = m.servers.map((v) => ({ view: v, unread: old.get(v.id)?.unread, status: old.get(v.id)?.status ?? { kind: 'connecting' }, info: old.get(v.id)?.info }));
        if (!sessions) return;
        syncListServers();
        return;
      }
      case 'status':
        // The network process words its own failures in English ("Invalid token", "Connection closed"); the server's come in the UI language already.
        setServer(m.server, (s) => ({ ...s, status: m.status.kind === 'offline' ? { kind: 'offline', message: netMessage(m.status.message) } : m.status, info: m.info ?? s.info }));
        if (!sessions) return;
        list.setOnline(m.server, m.status.kind === 'online');
        if (m.info) list.setInfo(m.server, { os: m.info.os });
        if (m.info && !servers.value.find((s) => s.view.id === m.server)?.view.name) syncListServers();
        break;
      case 'global': {
        const ev = m.ev;
        if (ev.type === 'models' || ev.type === 'agents') {
          setServer(m.server, (s) => (s.info ? { ...s, info: { ...s.info, ...(ev.type === 'models' ? { models: ev.models } : { agents: ev.agents }) } } : s));
          return;
        }
        if (!sessions) return;
        if (ev.type === 'notificationInbox') {
          setServer(m.server, s => ({ ...s, unread: ev.unread }));
          return;
        }
        // Pinned, archived and the group order sync whether the server is shown or not.
        if (ev.type === 'layout') {
          organizer.receive(m.server, ev.layout);
          break;
        }
        const st = stash.get(m.server);
        if (st) {
          if (ev.type === 'sessions') st.sessions = new Map(ev.sessions.map((x) => [x.id, x]));
          else if (ev.type === 'session') upsertSummary(m.server, ev.session);
          else if (ev.type === 'removed') st.sessions.delete(ev.id);
          return;
        }
        if (ev.type === 'sessions') list.setSessions(m.server, ev.sessions);
        else if (ev.type === 'session') {
          upsertSummary(m.server, ev.session);
          return;
        } else if (ev.type === 'removed') list.remove(m.server, ev.id);
        else return;
        break;
      }
      default:
        return;
    }
    scheduleList();
  });
  if (!sessions) return;
  // Time moves rows by itself ("just now" ends, the Recent window closes).
  setInterval(() => {
    if (list.tick()) scheduleList();
  }, 1000);
}

// ---- mark seen, view-only, language, cache (the Swift ServerConnection's) ----------

/**
 * Tells the server the user has seen the session as it is now, so no client
 * shows it as unseen (POST /sessions/{id}/seen). Only `seenAt` is taken from
 * the answer: the rest of it may be older than what the streams brought.
 */
export async function markSeen(server: string, id: string): Promise<void> {
  const s0 = summaryOf(server, id);
  if (!s0 || !isUnseen(s0)) return;
  let r: Summary;
  try {
    r = await net.call.markSeen(server, id);
  } catch {
    return;
  }
  const s = summaryOf(server, id);
  if (!s || s.seenAt === r.seenAt) return;
  upsertSummary(server, { ...s, seenAt: r.seenAt });
}

const folderKey = (server: string, id: string) => server + '\n' + id;

/** Sessions whose folder turned out to be missing on their server (checked when opened, or learned from a failed send). */
export const missingFolders = signal<ReadonlySet<string>>(new Set());

export function clearFolderMissing(server: string, id: string): void {
  const next = new Set(missingFolders.peek());
  if (next.delete(folderKey(server, id))) missingFolders.value = next;
}

export function markFolderMissing(server: string, id: string): void {
  const k = folderKey(server, id);
  if (missingFolders.peek().has(k)) return;
  missingFolders.value = new Set([...missingFolders.peek(), k]);
  // The row shows it view-only, and a copy elsewhere may now be the one to show.
  list.touch(server, id);
  scheduleList();
}

/** isViewOnly without subscribing (the list model asks while placing rows). */
function isViewOnlyNow(server: string, s: Summary): boolean {
  return !!s.sshHost || s.cwdExists === false || missingFolders.peek().has(folderKey(server, s.id));
}

/**
 * Sessions Binary can show but not drive: they ran elsewhere (SSH), or their
 * folder is not on the server's machine. Reads the `missingFolders` signal.
 */
export function isViewOnly(server: string, s: Summary): boolean {
  return !!s.sshHost || s.cwdExists === false || missingFolders.value.has(folderKey(server, s.id));
}

/** Checks the folder once when the server does not say whether it exists (GET /fs/dirs?path=cwd). */
export async function checkFolder(server: string, s: Summary): Promise<void> {
  if (s.cwdExists !== undefined || s.sshHost || !s.cwd || missingFolders.peek().has(folderKey(server, s.id))) return;
  try {
    if ((await net.call.checkFolder(server, s.cwd)) === 'missing') markFolderMissing(server, s.id);
  } catch {}
}

/** Reconnects every server and session stream with the new UI language ('en' / 'zh'); the server words its text in it. */
export function setLanguage(lang: string): Promise<void> {
  return net.call.setLanguage(lang);
}

/** Bytes the local cache takes on disk. */
export function cacheSize(): Promise<number> {
  return net.call.cacheSize();
}

/** Drops the local cache, in memory and on disk. */
export function clearCache(): Promise<void> {
  return net.call.clearCache();
}
