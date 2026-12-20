// The project store (Stores/ProjectStore.swift): projects.json (a copy of
// what the servers keep), new-session.json (the last place a session was
// started, settings used in plain folders, recent folders removed from the
// picker) and projects-sync.json (per server, when its projects last
// changed). Every window has its own store; a write reaches the others as
// a file change. Only the main window syncs with the servers
// (ProjectSync): it also stamps and sends changes another window made.

import { signal } from '@preact/signals';
import type { Layout, LayoutUpdate, SharedProject } from '../../shared/wire.ts';
import {
  decodeProject, decodeShared, defaultName, emptyConfig, encodeProject, favoritesOf, fromShared, newProject, projectsOn, sameShared, startConfigOf, toShared, withStartConfig,
  type Project, type StartConfig, type StartTarget,
} from './model.ts';
import { fitsServer, mergeProjects, stampAfter } from './sync.ts';

export const PROJECTS_FILE = 'projects.json';
export const MEMORY_FILE = 'new-session.json';
export const SYNC_FILE = 'projects-sync.json';

export interface StoreFiles {
  read(name: string): Promise<unknown>;
  write(name: string, value: unknown): Promise<void>;
}

interface StartMemory {
  last?: StartTarget;
  folders: Record<string, StartConfig>;
  /** Recent folders removed from the picker, as `key(server, folder)`. */
  hidden: string[];
}

export const placeKey = (server: string, folder: string) => `${server}|${folder}`;

function decodeTarget(v: unknown): StartTarget | undefined {
  const o = v as Partial<StartTarget> | undefined;
  if (!o || typeof o.server !== 'string' || typeof o.folder !== 'string') return undefined;
  return { server: o.server, folder: o.folder, project: typeof o.project === 'string' ? o.project : undefined };
}

function decodeConfig(v: unknown): StartConfig {
  const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
  const s = (x: unknown) => (typeof x === 'string' ? x : '');
  const c: StartConfig = { ...emptyConfig(), model: s(o.model), effort: s(o.effort), permissionMode: s(o.permissionMode), worktree: o.worktree === true };
  if (typeof o.agent === 'string') c.agent = o.agent;
  if (typeof o.branch === 'string') c.branch = o.branch;
  if (o.agentDefaults && typeof o.agentDefaults === 'object') c.agentDefaults = o.agentDefaults as StartConfig['agentDefaults'];
  return c;
}

function decodeMemory(v: unknown): StartMemory {
  const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
  const folders: Record<string, StartConfig> = {};
  if (o.folders && typeof o.folders === 'object') for (const [k, c] of Object.entries(o.folders as Record<string, unknown>)) folders[k] = decodeConfig(c);
  return { last: decodeTarget(o.last), folders, hidden: Array.isArray(o.hidden) ? o.hidden.filter((x): x is string => typeof x === 'string') : [] };
}

const sameTargetValue = (a: StartTarget | undefined, b: StartTarget | undefined) =>
  a?.server === b?.server && a?.folder === b?.folder && (a?.project ?? undefined) === (b?.project ?? undefined) && !!a === !!b;

export class ProjectStore {
  /** Bumped on every change; views read it to follow the store. */
  readonly version = signal(0);
  private list: Project[] = [];
  private memory: StartMemory = { folders: {}, hidden: [] };
  /** Per server id: when its projects last changed here or were taken from it (ms). No entry: never synced. */
  syncedAt: Record<string, number> = {};
  /** The main window's sync; other windows have none. */
  sync: ProjectSync | null = null;
  private loading: Promise<void> | null = null;
  private readonly files: StoreFiles;
  private readonly now: () => number;

  constructor(files: StoreFiles, now: () => number = Date.now) {
    this.files = files;
    this.now = now;
  }

  /** Reads the three files once. */
  load(): Promise<void> {
    this.loading ??= (async () => {
      const [p, m, s] = await Promise.all([this.files.read(PROJECTS_FILE), this.files.read(MEMORY_FILE), this.files.read(SYNC_FILE)]);
      this.list = Array.isArray(p) ? p.map(decodeProject).filter((x): x is Project => !!x) : [];
      this.memory = decodeMemory(m);
      if (s && typeof s === 'object') for (const [k, v] of Object.entries(s as Record<string, unknown>)) if (typeof v === 'number') this.syncedAt[k] = v;
      this.bump();
    })();
    return this.loading;
  }

  get projects(): readonly Project[] {
    return this.list;
  }

  /** Where the last new session was started. */
  get lastTarget(): StartTarget | undefined {
    return this.memory.last;
  }

  project(id: string | undefined): Project | undefined {
    return id ? this.list.find((p) => p.id === id) : undefined;
  }

  projectAt(server: string, folder: string): Project | undefined {
    return this.list.find((p) => p.server === server && p.folder === folder);
  }

  projectsOn(server: string): Project[] {
    return projectsOn(this.list, server);
  }

  get favorites(): Project[] {
    return favoritesOf(this.list);
  }

  /** The settings a new session in this project or folder starts with. */
  config(t: StartTarget): StartConfig {
    const p = this.project(t.project) ?? this.projectAt(t.server, t.folder);
    if (p) return startConfigOf(p);
    const c = this.memory.folders[placeKey(t.server, t.folder)];
    return c ? { ...c } : emptyConfig();
  }

  /** A folder as a new project, with the settings sessions there were last started with. */
  draft(server: string, folder: string): Project {
    return withStartConfig(newProject(defaultName(folder), server, folder), this.config({ server, folder }));
  }

  /** A session was started here with these settings: they become the defaults for the next one, and this the default place. */
  remember(t: StartTarget, c: StartConfig): void {
    const i = this.list.findIndex((p) => p.id === t.project || (p.server === t.server && p.folder === t.folder));
    if (i >= 0) {
      this.list = this.list.slice();
      this.list[i] = { ...withStartConfig(this.list[i], c), lastUsed: this.now() };
      this.persist();
      this.changed(this.list[i].server);
    } else this.memory.folders[placeKey(t.server, t.folder)] = c;
    // A folder sessions start in again is back in the list.
    const k = placeKey(t.server, t.folder);
    this.memory.hidden = this.memory.hidden.filter((x) => x !== k);
    this.memory.last = { ...t };
    this.persistMemory();
    this.bump();
  }

  /** A place was picked for a new session: the next one starts there too, even if this one is left without a message. */
  rememberPlace(t: StartTarget): void {
    if (sameTargetValue(this.memory.last, t)) return;
    this.memory.last = { ...t };
    this.persistMemory();
  }

  // ---- recent folders ----

  /** The server's recent folders minus those removed from the list here. */
  shownRecent(dirs: string[], server: string): string[] {
    if (!this.memory.hidden.length) return dirs;
    const hidden = new Set(this.memory.hidden);
    return dirs.filter((d) => !hidden.has(placeKey(server, d)));
  }

  hideRecent(server: string, folder: string): void {
    const k = placeKey(server, folder);
    if (this.memory.hidden.includes(k)) return;
    this.memory.hidden = [...this.memory.hidden, k];
    this.persistMemory();
    this.bump();
  }

  showHiddenRecent(server: string): void {
    const prefix = server + '|';
    if (!this.memory.hidden.some((k) => k.startsWith(prefix))) return;
    this.memory.hidden = this.memory.hidden.filter((k) => !k.startsWith(prefix));
    this.persistMemory();
    this.bump();
  }

  // ---- changes ----

  save(p: Project): void {
    const old = this.project(p.id)?.server;
    const i = this.list.findIndex((x) => x.id === p.id);
    this.list = i >= 0 ? this.list.map((x, j) => (j === i ? p : x)) : [...this.list, p];
    this.persist();
    if (old !== undefined && old !== p.server) this.changed(old);
    this.changed(p.server);
    this.bump();
  }

  delete(id: string): void {
    const server = this.project(id)?.server;
    if (server === undefined) return;
    this.list = this.list.filter((p) => p.id !== id);
    this.persist();
    this.changed(server);
    this.bump();
  }

  /** Newly starred (or unstarred) projects go last, so existing ⌥⌘ numbers stay put. */
  setStarred(id: string, on: boolean): void {
    const p = this.project(id);
    if (!p) return;
    this.list = [...this.list.filter((x) => x.id !== id), { ...p, starred: on }];
    this.persist();
    this.changed(p.server);
    this.bump();
  }

  /** Starring a folder that isn't a project saves it as one. */
  starFolder(server: string, folder: string): void {
    const p = this.projectAt(server, folder);
    if (p) return this.setStarred(p.id, true);
    this.save({ ...newProject(defaultName(folder), server, folder), starred: true });
  }

  /** A server's projects as the sidebar groups sessions by them: names by folder, and the starred folders in starring order. */
  sidebarProjects(server: string, folderOf: (f: string) => string = (f) => f): { names: Map<string, string>; starred: string[] } {
    const names = new Map<string, string>();
    const starred: string[] = [];
    for (const p of this.list) {
      if (p.server !== server) continue;
      const f = folderOf(p.folder);
      if (!names.has(f) && p.name) names.set(f, p.name);
      if (p.starred && !starred.includes(f)) starred.push(f);
    }
    return { names, starred };
  }

  // ---- sync ----

  /** Our projects on a server, as the server keeps them. */
  sharedOn(server: string): SharedProject[] {
    return this.list.filter((p) => p.server === server).map(toShared);
  }

  /** Replaces a server's projects with `list` (the server's). */
  replaceOn(server: string, list: SharedProject[]): void {
    if (sameShared(list, this.sharedOn(server))) return;
    this.list = [...this.list.filter((p) => p.server !== server), ...list.map((s) => fromShared(s, server))];
    this.persist();
    this.bump();
  }

  setSyncedAt(server: string, at: number): void {
    this.syncedAt = { ...this.syncedAt, [server]: at };
    void this.files.write(SYNC_FILE, this.syncedAt);
  }

  /** Another window wrote a file: take it; projects it changed are stamped and sent from here (the main window). */
  adoptFile(name: string, value: unknown): void {
    if (name === PROJECTS_FILE && Array.isArray(value)) {
      const before = new Map<string, string>();
      for (const s of new Set([...this.list.map((p) => p.server)])) before.set(s, JSON.stringify(this.sharedOn(s)));
      this.list = value.map(decodeProject).filter((x): x is Project => !!x);
      const servers = new Set([...before.keys(), ...this.list.map((p) => p.server)]);
      for (const s of servers) if (before.get(s) !== JSON.stringify(this.sharedOn(s))) this.changed(s);
      this.bump();
    } else if (name === MEMORY_FILE) {
      this.memory = decodeMemory(value);
      this.bump();
    } else if (name === SYNC_FILE && value && typeof value === 'object' && !this.sync) {
      this.syncedAt = { ...(value as Record<string, number>) };
    }
  }

  private changed(server: string): void {
    this.sync?.changed(server);
  }

  private persist(): void {
    void this.files.write(PROJECTS_FILE, this.list.map(encodeProject));
  }

  private persistMemory(): void {
    const m: Record<string, unknown> = { folders: this.memory.folders, hidden: this.memory.hidden };
    if (this.memory.last) m.last = this.memory.last;
    void this.files.write(MEMORY_FILE, m);
  }

  private bump(): void {
    this.version.value++;
  }
}

/** What the sync knows of a server's layout. */
interface Known {
  /** undefined: the server doesn't keep projects. */
  projects?: SharedProject[];
  at: number;
}

/**
 * Follows the servers' layouts (the `layout` event, sent on connecting and
 * after every change) and sends ours (PUT /layout) when they changed here.
 */
export class ProjectSync {
  private readonly known = new Map<string, Known>();
  private readonly store: ProjectStore;
  private readonly send: (server: string, u: LayoutUpdate) => Promise<Layout | void>;
  private readonly now: () => number;

  constructor(store: ProjectStore, send: (server: string, u: LayoutUpdate) => Promise<Layout | void>, now: () => number = Date.now) {
    this.store = store;
    this.send = send;
    this.now = now;
    store.sync = this;
  }

  /** A server's layout arrived: take its projects when newer, send ours when newer. */
  layout(server: string, l: Pick<Layout, 'at'> & { projects?: unknown[] }): void {
    const projects = Array.isArray(l.projects) ? l.projects.map(decodeShared).filter((x): x is SharedProject => !!x) : undefined;
    const theirAt = typeof l.at?.projects === 'number' ? l.at.projects : 0;
    this.known.set(server, { projects, at: theirAt });
    const r = mergeProjects(this.store.sharedOn(server), projects, theirAt, this.store.syncedAt[server], this.now());
    if (r.replace) this.store.replaceOn(server, r.replace);
    if (r.at !== undefined) this.store.setSyncedAt(server, r.at);
    if (r.push) this.push(server);
  }

  /** A server's projects changed here: stamp them and send them. Before the first sync there is nothing to stamp; that sync adds them. */
  changed(server: string): void {
    const at = this.store.syncedAt[server];
    if (at === undefined) return;
    this.store.setSyncedAt(server, stampAfter(Math.max(at, this.known.get(server)?.at ?? 0), this.now()));
    this.push(server);
  }

  /** Sends to servers that keep projects; older ones don't. */
  private push(server: string): void {
    const k = this.known.get(server);
    const at = this.store.syncedAt[server];
    if (!k?.projects || at === undefined) return;
    const list = this.store.sharedOn(server);
    if (!fitsServer(list)) return;
    void this.send(server, { projects: list, at: { projects: at } }).then(
      (l) => {
        if (l) this.layout(server, l);
      },
      () => {},
    );
  }
}
