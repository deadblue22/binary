// Projects and how new sessions start (Stores/ProjectStore.swift Project,
// StartTarget, StartConfig, EnvVar; Models/AgentKind.swift AgentPreferences).
// Pure: no DOM, no network, no files, so the unit tests and every view use
// the same rules.

import type { AgentId, SharedProject } from '../../shared/wire.ts';

export const AGENTS: AgentId[] = ['claude', 'codex', 'agy'];

export interface AgentPreferences {
  model: string;
  effort: string;
  permissionMode: string;
}

export interface EnvVar {
  /** Row identity in the editor (kept in projects.json as the Swift client does). */
  id: string;
  key: string;
  value: string;
}

/**
 * A place to start sessions: a folder on a server, plus how to start there.
 * The top-level model, effort and mode are Claude's; other agents' are in
 * `agentDefaults`.
 */
export interface Project {
  id: string;
  name: string;
  server: string;
  folder: string;
  /** Branch to start from; undefined means whatever is checked out. */
  branch?: string;
  worktree: boolean;
  env: EnvVar[];
  model: string;
  effort: string;
  permissionMode: string;
  preferredAgent?: string;
  agentDefaults?: Record<string, AgentPreferences>;
  starred: boolean;
  /** ms. */
  lastUsed?: number;
}

/** Where a new session starts: a saved project, or just a folder. */
export interface StartTarget {
  server: string;
  folder: string;
  project?: string;
}

/** How a new session starts in a project or folder. */
export interface StartConfig {
  /** undefined for Claude. */
  agent?: string;
  agentDefaults?: Record<string, AgentPreferences>;
  branch?: string;
  worktree: boolean;
  model: string;
  effort: string;
  permissionMode: string;
}

export const newId = (): string => crypto.randomUUID().toUpperCase();

export const emptyConfig = (): StartConfig => ({ worktree: false, model: '', effort: '', permissionMode: '' });

export function newProject(name: string, server: string, folder: string): Project {
  return { id: newId(), name, server, folder, worktree: false, env: [], model: '', effort: '', permissionMode: '', starred: false };
}

export function providerOf(c: Pick<StartConfig, 'agent'>): AgentId {
  return c.agent === 'codex' || c.agent === 'agy' ? c.agent : 'claude';
}

/** StartConfig.select: switching agents keeps the current one's model, effort and mode, and takes the new one's. */
export function selectAgent(c: StartConfig, kind: AgentId): StartConfig {
  const cur = providerOf(c);
  if (kind === cur) return c;
  const values = { ...(c.agentDefaults ?? {}) };
  values[cur] = { model: c.model, effort: c.effort, permissionMode: c.permissionMode };
  const sel = values[kind] ?? { model: '', effort: '', permissionMode: '' };
  return { ...c, agentDefaults: values, agent: kind === 'claude' ? undefined : kind, model: sel.model, effort: sel.effort, permissionMode: sel.permissionMode };
}

/** Project.startConfig (get). */
export function startConfigOf(p: Project): StartConfig {
  const v: StartConfig = { branch: p.branch, worktree: p.worktree, model: p.model, effort: p.effort, permissionMode: p.permissionMode, agentDefaults: p.agentDefaults };
  const a = p.preferredAgent;
  return selectAgent(v, a === 'codex' || a === 'agy' ? a : 'claude');
}

/** Project.startConfig (set): the top level keeps Claude's settings. */
export function withStartConfig(p: Project, c: StartConfig): Project {
  const saved = selectAgent(c, 'claude');
  return { ...p, branch: c.branch, worktree: c.worktree, preferredAgent: c.agent, model: saved.model, effort: saved.effort, permissionMode: saved.permissionMode, agentDefaults: saved.agentDefaults };
}

/** Letters, digits and underscores (ASCII), not starting with a digit. */
export function isValidEnvName(k: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(k);
}

/** The env keys the editor shows in red: typed, but not a valid name. */
export function badEnvKeys(env: Pick<EnvVar, 'key'>[]): string[] {
  return env.map((v) => v.key).filter((k) => k !== '' && !isValidEnvName(k));
}

/** Project.envDictionary: empty names dropped, a later duplicate wins. */
export function envDictionary(env: Pick<EnvVar, 'key' | 'value'>[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const v of env) if (v.key) out[v.key] = v.value;
  return out;
}

/** Project.defaultName: the folder's last component (NSString.lastPathComponent). */
export function defaultName(folder: string): string {
  if (folder === '/') return '/';
  const parts = folder.split('/').filter(Boolean);
  return parts[parts.length - 1] ?? folder;
}

export const sameTarget = (a: StartTarget | null | undefined, b: StartTarget | null | undefined): boolean =>
  !!a && !!b && a.server === b.server && a.folder === b.folder && (a.project ?? undefined) === (b.project ?? undefined);

/** By last use, most recent first (never used last), then by name. */
export function compareProjects(a: Project, b: Project): number {
  const la = a.lastUsed ?? -Infinity;
  const lb = b.lastUsed ?? -Infinity;
  if (la !== lb) return la > lb ? -1 : 1;
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

/** One server's projects in picker order. */
export function projectsOn(all: readonly Project[], server: string): Project[] {
  return all.filter((p) => p.server === server).sort(compareProjects);
}

/** Starred projects in the order they were starred (array order); ⌥⌘1…9 pick the first nine. */
export function favoritesOf(all: readonly Project[]): Project[] {
  return all.filter((p) => p.starred);
}

/** The ⌥⌘ number a starred project answers to (1…9), if any. */
export function shortcutNumber(all: readonly Project[], id: string): number | undefined {
  const i = favoritesOf(all).findIndex((p) => p.id === id);
  return i >= 0 && i < 9 ? i + 1 : undefined;
}

// ---- files (projects.json) and the server's copy (SharedProject) -----------------

const str = (v: unknown, d = ''): string => (typeof v === 'string' ? v : d);
const optStr = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

function prefs(v: unknown): Record<string, AgentPreferences> | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const out: Record<string, AgentPreferences> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    const o = (x && typeof x === 'object' ? x : {}) as Record<string, unknown>;
    out[k] = { model: str(o.model), effort: str(o.effort), permissionMode: str(o.permissionMode) };
  }
  return out;
}

function envList(v: unknown): EnvVar[] {
  if (!Array.isArray(v)) return [];
  return v.filter((x) => x && typeof x === 'object').map((x) => ({ id: str((x as EnvVar).id) || newId(), key: str((x as EnvVar).key), value: str((x as EnvVar).value) }));
}

function date(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string') {
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : undefined;
  }
  return undefined;
}

/** A project from projects.json; undefined when it has no server. */
export function decodeProject(v: unknown): Project | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as Record<string, unknown>;
  if (typeof o.server !== 'string') return undefined;
  return {
    id: str(o.id) || newId(), name: str(o.name), server: o.server, folder: str(o.folder), branch: optStr(o.branch), worktree: o.worktree === true,
    env: envList(o.env), model: str(o.model), effort: str(o.effort), permissionMode: str(o.permissionMode), preferredAgent: optStr(o.preferredAgent),
    agentDefaults: prefs(o.agentDefaults), starred: o.starred === true, lastUsed: date(o.lastUsed),
  };
}

/** ISO 8601 without fractions, as Swift's `.iso8601` writes dates. */
const iso = (ms: number) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z');

/** projects.json's form: sorted keys, ISO dates, undefined fields left out. */
export function encodeProject(p: Project): Record<string, unknown> {
  const o: Record<string, unknown> = {
    agentDefaults: p.agentDefaults, branch: p.branch, effort: p.effort, env: p.env.map((e) => ({ id: e.id, key: e.key, value: e.value })), folder: p.folder, id: p.id,
    lastUsed: p.lastUsed !== undefined ? iso(p.lastUsed) : undefined, model: p.model, name: p.name, permissionMode: p.permissionMode,
    preferredAgent: p.preferredAgent, server: p.server, starred: p.starred, worktree: p.worktree,
  };
  for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k];
  return o;
}

/** ProjectStore.shared: what the server keeps. Fields in one order, so two copies compare as JSON. */
export function toShared(p: Project): SharedProject {
  const s: SharedProject = {
    id: p.id, name: p.name, folder: p.folder, branch: p.branch, worktree: p.worktree, env: p.env.map((e) => ({ key: e.key, value: e.value })),
    model: p.model, effort: p.effort, permissionMode: p.permissionMode, preferredAgent: p.preferredAgent, agentDefaults: sortedPrefs(p.agentDefaults),
    starred: p.starred, lastUsed: p.lastUsed !== undefined ? Math.round(p.lastUsed) : undefined,
  };
  return dropUndefined(s);
}

/** A server's project as SharedProject decodes it (defaults for what's missing); undefined without a string id. */
export function decodeShared(v: unknown): SharedProject | undefined {
  if (!v || typeof v !== 'object' || typeof (v as { id?: unknown }).id !== 'string') return undefined;
  const o = v as Record<string, unknown>;
  const env = Array.isArray(o.env) ? o.env.filter((x) => x && typeof x === 'object').map((x) => ({ key: str((x as EnvVar).key), value: str((x as EnvVar).value) })) : [];
  return dropUndefined({
    id: o.id as string, name: str(o.name), folder: str(o.folder), branch: optStr(o.branch), worktree: o.worktree === true, env,
    model: str(o.model), effort: str(o.effort), permissionMode: str(o.permissionMode), preferredAgent: optStr(o.preferredAgent),
    agentDefaults: sortedPrefs(prefs(o.agentDefaults)), starred: o.starred === true, lastUsed: typeof o.lastUsed === 'number' ? o.lastUsed : undefined,
  });
}

/** ProjectStore.project(_:on:). */
export function fromShared(s: SharedProject, server: string): Project {
  return {
    id: s.id, name: s.name, server, folder: s.folder, branch: s.branch, worktree: s.worktree, env: s.env.map((e) => ({ id: newId(), key: e.key, value: e.value })),
    model: s.model, effort: s.effort, permissionMode: s.permissionMode, preferredAgent: s.preferredAgent, agentDefaults: s.agentDefaults, starred: s.starred, lastUsed: s.lastUsed,
  };
}

function sortedPrefs(p: Record<string, AgentPreferences> | undefined): Record<string, AgentPreferences> | undefined {
  if (!p) return undefined;
  const out: Record<string, AgentPreferences> = {};
  for (const k of Object.keys(p).sort()) out[k] = { model: p[k].model, effort: p[k].effort, permissionMode: p[k].permissionMode };
  return out;
}

function dropUndefined<T extends object>(o: T): T {
  for (const k of Object.keys(o) as (keyof T)[]) if (o[k] === undefined) delete o[k];
  return o;
}

export const sameShared = (a: readonly SharedProject[], b: readonly SharedProject[]): boolean => JSON.stringify(a) === JSON.stringify(b);
