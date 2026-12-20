// The rules of the new-session screen (Views/NewSessionView.swift): where it
// starts, what can be sent, the create request, the branch menu's words,
// and the effort and model steps. Pure, for the screen and the tests.

import { tr } from '../../shared/i18n.ts';
import type { AgentId, CreateSessionRequest, GitInfo, Summary, WireImage } from '../../shared/wire.ts';
import { levelsFor, type ScopedInfo } from '../composer/format.ts';
import { emptyConfig, providerOf, selectAgent, startConfigOf, type Project, type StartConfig, type StartTarget } from './model.ts';

// ---- where a new session starts ---------------------------------------------------

export interface StartDraft {
  parent?: { server: string; session: string };
  group?: string;
  template?: { server: string; session: string };
  folder?: string;
}

/** What the starting place is decided from. */
export interface StartWorld {
  /** Configured servers, in order. */
  servers: string[];
  session(server: string, id: string): Summary | undefined;
  lastTarget?: StartTarget;
  project(id: string | undefined): Project | undefined;
  projectAt(server: string, folder: string): Project | undefined;
  /** One server's projects in picker order. */
  projectsOn(server: string): Project[];
  /** Folder settings remembered for a plain folder. */
  config(t: StartTarget): StartConfig;
  /** The folder of the server's most recently updated session that isn't view-only. */
  latestFolder(server: string): string | undefined;
}

export interface StartPlace {
  target: StartTarget | null;
  config: StartConfig;
  parent?: { server: string; session: string };
  group: string;
}

/** Choosing a project: its place and settings. */
export function choose(p: Project): { target: StartTarget; config: StartConfig } {
  return { target: { server: p.server, folder: p.folder, project: p.id }, config: startConfigOf(p) };
}

/** A folder: its project when it is one, else the folder with the settings last used there. */
export function pickFolder(w: Pick<StartWorld, 'projectAt' | 'config'>, server: string, folder: string): { target: StartTarget; config: StartConfig } {
  const p = w.projectAt(server, folder);
  if (p) return choose(p);
  const t = { server, folder };
  return { target: t, config: w.config(t) };
}

/**
 * The starting place, first match wins: the parent (its folder, server,
 * agent and group), a template (the draft's folder or the template's), the
 * last place, the first project, the folder of the latest session that isn't
 * view-only, else nothing.
 */
export function startingPlace(draft: StartDraft, w: StartWorld): StartPlace {
  let group = draft.group ?? '';
  const parentRef = draft.parent;
  const ps = parentRef ? w.session(parentRef.server, parentRef.session) : undefined;
  if (parentRef && ps) {
    const r = pickFolder(w, parentRef.server, ps.cwd);
    return { ...r, config: selectAgent(r.config, ps.agent ?? 'claude'), parent: parentRef, group: ps.tag ?? group };
  }
  const tmpl = draft.template;
  const ts = tmpl ? w.session(tmpl.server, tmpl.session) : undefined;
  if (tmpl && ts) return { ...pickFolder(w, tmpl.server, draft.folder ?? ts.cwd), parent: parentRef, group };
  const last = w.lastTarget;
  if (last && w.servers.includes(last.server)) {
    const p = w.project(last.project);
    return { ...(p ? choose(p) : pickFolder(w, last.server, last.folder)), parent: parentRef, group };
  }
  for (const s of w.servers) {
    const p = w.projectsOn(s)[0];
    if (p) return { ...choose(p), parent: parentRef, group };
  }
  for (const s of w.servers) {
    const f = w.latestFolder(s);
    if (f !== undefined) return { ...pickFolder(w, s, f), parent: parentRef, group };
  }
  return { target: null, config: emptyConfig(), parent: parentRef, group };
}

/** The latest session's folder among `sessions`, skipping view-only ones (SSH, a missing folder). */
export function latestFolder(sessions: Iterable<Summary>, viewOnly: (s: Summary) => boolean): string | undefined {
  let best: Summary | undefined;
  let bestAt = -Infinity;
  for (const s of sessions) {
    if (viewOnly(s)) continue;
    const t = Date.parse(s.updatedAt);
    const at = Number.isFinite(t) ? t : 0;
    if (at > bestAt) {
      best = s;
      bestAt = at;
    }
  }
  return best?.cwd;
}

// ---- sending ----------------------------------------------------------------------

/** Text or images, not already creating, a folder, the server online, and the agent able to start. */
export function canSend(o: { hasText: boolean; images: number; creating: boolean; folder: string; online: boolean; canStart: boolean }): boolean {
  return (o.hasText || o.images > 0) && !o.creating && !!o.folder && o.online && o.canStart;
}

/** The mode a session gets: the chosen one, else the agent's default (Claude: the server's). */
export function effectiveMode(c: Pick<StartConfig, 'permissionMode'>, info: Pick<ScopedInfo, 'defaultPermissionMode'> | undefined): string {
  return c.permissionMode || info?.defaultPermissionMode || 'default';
}

export interface CreateInput {
  config: StartConfig;
  target: StartTarget;
  git: GitInfo | null;
  /** The text as typed (trimmed here). */
  text: string;
  mode: string;
  parentId?: string;
  group: string;
  /** The project's variables (projects only). */
  env: Record<string, string>;
  images: WireImage[];
}

/** The settings as used: branch and worktree only mean something in a repository. */
export function usedConfig(c: StartConfig, git: GitInfo | null): StartConfig {
  return git?.isRepo ? c : { ...c, branch: undefined, worktree: false };
}

/** POST /sessions: agent omitted for Claude, mode never empty, the branch only when it changes something. */
export function createRequest(i: CreateInput): CreateSessionRequest {
  const used = usedConfig(i.config, i.git);
  const branch = used.branch !== undefined && !(used.branch === i.git?.current && !used.worktree) ? used.branch : undefined;
  const req: CreateSessionRequest = {
    cwd: i.target.folder, prompt: i.text.trim(), model: used.model, effort: used.effort, permissionMode: i.mode, title: '',
  };
  const agent = providerOf(used);
  if (agent !== 'claude') req.agent = agent;
  if (i.parentId) req.parentId = i.parentId;
  if (i.group) req.tag = i.group;
  if (branch !== undefined) req.branch = branch;
  if (used.worktree) req.worktree = true;
  if (Object.keys(i.env).length) req.env = i.env;
  if (i.images.length) req.images = i.images;
  return req;
}

// ---- branch menu ------------------------------------------------------------------

/** GitInfo.pickerBranches: the server's short list, plus a chosen branch that dropped off it. */
export function pickerBranches(git: GitInfo | null, keeping: string | undefined): string[] {
  const list = git?.branches ?? [];
  if (!keeping || list.includes(keeping)) return list;
  return [keeping, ...list];
}

/** Starting would switch a folder with uncommitted changes to another branch: the menu turns the warning color. */
export function switchesDirtyFolder(c: StartConfig, git: GitInfo | null): boolean {
  return !c.worktree && c.branch !== undefined && c.branch !== git?.current && git?.dirty === true;
}

export function branchBase(c: StartConfig, git: GitInfo | null): string {
  return c.branch ?? git?.current ?? 'HEAD';
}

export const worktreeFolder = (kind: AgentId) => (kind === 'claude' ? '.claude/worktrees' : '.binary/worktrees');

/** AgentKind.worktreeHint. */
export function worktreeHint(kind: AgentId, base: string): string {
  return tr('New worktree in {0} on branch {1}/<name> from {2}', worktreeFolder(kind), kind, base);
}

export function branchHelp(c: StartConfig, git: GitInfo | null): string {
  if (c.worktree) return worktreeHint(providerOf(c), branchBase(c, git));
  if (c.branch !== undefined && c.branch !== git?.current) {
    const dirty = git?.dirty === true ? tr(' (it has uncommitted changes)') : '';
    return tr('Switches the folder to {0}{1}', c.branch, dirty);
  }
  return tr('Works in the folder itself');
}

/** The project editor's note under the folder, or null. */
export function gitNote(o: { git: GitInfo | null; folder: string; branch?: string; worktree: boolean; agent: AgentId }): { text: string; warning: boolean } | null {
  const g = o.git;
  if (!g || !o.folder) return null;
  if (!g.isRepo) return { text: tr('Not a git repository: branch and worktree are off.'), warning: false };
  if (o.worktree) return { text: worktreeHint(o.agent, o.branch ?? g.current ?? 'HEAD'), warning: false };
  if (o.branch !== undefined && o.branch !== g.current) {
    const dirty = g.dirty === true ? tr('; it has uncommitted changes, so that will fail') : '';
    return { text: tr('Sessions switch the folder to {0} first{1}.', o.branch, dirty), warning: g.dirty === true };
  }
  return null;
}

// ---- model and effort -------------------------------------------------------------

/** A new model: the effort is kept only if the model supports it. */
export function withModel(c: StartConfig, model: string, info: ScopedInfo): StartConfig {
  const levels = levelsFor(info, model);
  const effort = levels.length && c.effort && !levels.includes(c.effort) ? '' : c.effort;
  return { ...c, model, effort };
}

/** ⌘[ / ⌘] here: one step through Default and the levels, clamped. */
export function stepEffortLevel(levels: string[], effort: string, d: number): string {
  const steps = ['', ...levels];
  const i = Math.max(0, steps.indexOf(effort));
  return steps[Math.max(0, Math.min(steps.length - 1, i + d))];
}
