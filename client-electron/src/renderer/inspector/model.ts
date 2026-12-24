// What the inspector shows, as plain functions of a session's summary (the
// rules of Views/SessionInspector.swift), so they are tested without a page:
// the column's width and when it shows, which Session card rows appear, the
// Process card's task order, icons and output / stop rules, the idle text,
// the Usage card's values, and the Subtasks card's order and preview.

import { tr } from '../../shared/i18n.ts';
import type { AgentId, BackgroundTask, SubagentInfo, Summary } from '../../shared/wire.ts';
import { holdIcon, holdOf, holdShortName, holdWorking, nativeId, statusText } from '../composer/format.ts';
import { JUST_NOW_S, locale, path, relative, relativeFuture } from '../ui/format.ts';
import { busyTasks, externalClaude, shownState, status } from '../ui/status.ts';
import { AGENT_PREVIEW, shownAgents } from '../state/session-list.ts';

// ---- the column ---------------------------------------------------------------------------------

/** InspectorLayout: the narrowest the column gets, and the widest (the divider's range). */
export const INSPECTOR_MIN = 240;
export const INSPECTOR_MAX = 440;

/** The column's width: the dragged one (0: never dragged), else 280 × min(scale, 1.1). */
export function inspectorWidth(saved: number, scale: number): number {
  if (saved > 0) return Math.max(INSPECTOR_MIN, Math.min(INSPECTOR_MAX, saved));
  return 280 * Math.min(scale, 1.1);
}

/** The column shows with the setting on, no new session being set up, and a session (or subagent) open. */
export function inspectorShown(setting: boolean, draft: unknown, selection: unknown): boolean {
  return setting && !draft && !!selection;
}

// ---- Session card -------------------------------------------------------------------------------

/** The ID row: the first 8 characters and "…"; the tooltip and Copy have the whole id. */
export function shortId(s: Pick<Summary, 'id' | 'agent'>): string {
  return nativeId(s).slice(0, 8) + '…';
}

/** "pid 123" while the process lives. */
export function pidText(s: Pick<Summary, 'live'> & { pid?: number }): string | undefined {
  return s.live && s.pid != null ? 'pid ' + String(s.pid) : undefined;
}

/** The Activity row: only with text. */
export function activityText(s: Summary): string | undefined {
  return s.activity ? s.activity : undefined;
}

/** The error line: only in the error state, with a message. */
export function errorText(s: Summary): string | undefined {
  return status(s) === 'error' && s.error ? s.error : undefined;
}

/** The Location row: "SSH · host", else "Folder no longer exists" for a view-only session, else none. */
export function locationText(s: Summary, viewOnly: boolean): { icon: string; text: string } | undefined {
  if (s.sshHost) return { icon: 'network', text: 'SSH · ' + s.sshHost };
  if (viewOnly) return { icon: 'questionmark.folder', text: tr('Folder no longer exists') };
  return undefined;
}

/** The "Held by" row: the program's short name and what it is doing there. */
export function heldByText(s: Summary): { icon: string; text: string } | undefined {
  const h = holdOf(s);
  if (!h) return undefined;
  const doing = holdWorking(h) ? tr('working') : h.background === true ? tr('background task') : tr('idle');
  return { icon: holdIcon(h), text: holdShortName(h) + ' · ' + doing };
}

/** ExternalHold.holderName: the program in a sentence ("Running in a terminal; stop them there."). */
export function holderLongName(holder: string): string {
  switch (holder) {
    case 'desktop': return tr('the Claude desktop app');
    case 'tmux': return 'tmux';
    case 'terminal': return tr('a terminal');
    case 'ide': return tr('an IDE');
    default: return tr('another program');
  }
}

/** The held tasks' footer. */
export function heldFooter(s: Summary): string | undefined {
  const h = holdOf(s);
  return h ? tr('Running in {0}; stop them there.', holderLongName(h.holder)) : undefined;
}

/** The Branch row: hidden for a detached HEAD. */
export function branchText(s: Summary): string | undefined {
  const b = s.gitBranch;
  return b && b !== 'HEAD' ? b : undefined;
}

/** The Worktree row's value (shortened) and tooltip (the whole path). */
export function worktreeText(s: Summary, home?: string): { value: string; help: string } | undefined {
  return s.worktree ? { value: path(s.worktree, null, home), help: s.worktree } : undefined;
}

/**
 * The Source row: who started the session. Swift reads `agentSource ??
 * entrypoint`; this server's summary has no `entrypoint` field, so it is
 * `agentSource` alone.
 */
export function sourceText(s: Summary): string | undefined {
  return externalClaude(s) ? tr('another app') : s.agentSource || undefined;
}

/** The Server row's tooltip: the URL, then "host · os/arch · binaryd version" once the server answered. */
export function serverHelp(url: string, info?: { hostname: string; os: string; arch: string; version: string }): string {
  return [url, ...(info ? [`${info.hostname} · ${info.os}/${info.arch} · binaryd ${info.version}`] : [])].join('\n');
}

// ---- Process card -------------------------------------------------------------------------------

export type ProcessMode = 'process' | 'held' | null;

/** The Process card for a live process; for one another program holds, its tasks only (no Stop). */
export function processMode(s: Summary): ProcessMode {
  if (s.live) return 'process';
  if (holdOf(s) && (s.tasks ?? []).length) return 'held';
  return null;
}

const startMs = (t: BackgroundTask) => (t.startedAt ? Date.parse(t.startedAt) || 0 : 0);

/** Real work first, then housekeeping, each by start time. */
export function orderTasks(tasks: readonly BackgroundTask[]): BackgroundTask[] {
  return tasks.map((t, i) => ({ t, i })).sort((a, b) => {
    const x = a.t.ambient ? 1 : 0;
    const y = b.t.ambient ? 1 : 0;
    return x - y || startMs(a.t) - startMs(b.t) || a.i - b.i;
  }).map((x) => x.t);
}

/** The held variant lists tasks by start time only. */
export function orderHeldTasks(tasks: readonly BackgroundTask[]): BackgroundTask[] {
  return tasks.map((t, i) => ({ t, i })).sort((a, b) => startMs(a.t) - startMs(b.t) || a.i - b.i).map((x) => x.t);
}

export function taskIcon(type: string): string {
  switch (type) {
    case 'shell': return 'terminal';
    case 'subagent': return 'person.2.fill';
    case 'monitor': return 'eye';
    case 'workflow': return 'flowchart';
    default: return 'gearshape.2';
  }
}

export function taskKind(t: Pick<BackgroundTask, 'type' | 'agentType'>): string {
  switch (t.type) {
    case 'shell': return tr('Shell');
    case 'subagent': return t.agentType ? `Agent · ${t.agentType}` : 'Agent';
    case 'monitor': return tr('Monitor');
    case 'workflow': return 'Workflow';
    default: return t.type;
  }
}

/** "Shell · housekeeping · started 5 min ago". */
export function taskDetail(t: BackgroundTask, now = Date.now()): string {
  return [taskKind(t), t.ambient ? tr('housekeeping') : undefined, t.startedAt ? tr('started {0}', relative(t.startedAt, now, true)) : undefined]
    .filter((x) => !!x).join(' · ');
}

/** "View output" is for shell tasks; Antigravity's only for ids starting `task-` (the ones with a log). */
export function hasOutput(t: Pick<BackgroundTask, 'type' | 'id'>, agent: AgentId): boolean {
  if (t.type !== 'shell') return false;
  return agent !== 'agy' || t.id.startsWith('task-');
}

/** Only Claude Code stops one task. */
export const canStopTask = (agent: AgentId) => agent === 'claude';

/** The card's trailing count: real work running. */
export function runningText(s: Summary): string | undefined {
  const n = busyTasks(s).length;
  return n > 0 ? tr('{0} running', n) : undefined;
}

/** Older servers supply only the native worker title, activity flag and timestamps. */
export function swarmName(a: SubagentInfo): string | undefined {
  return /^Swarm Worker \((.+)\)$/.exec(a.title)?.[1];
}

export function swarmText(s: Summary, agents?: SubagentInfo[]): string | undefined {
  const w = s.swarm;
  if (!w) {
    if (s.agent !== 'agy' || !agents?.some(swarmName)) return;
    const active = agents.filter(a => a.running && swarmName(a)).map(swarmName);
    return [tr('{0} running', active.length), ...active].join(' · ');
  }
  return [tr('{0} running', w.running), w.waiting && tr('{0} waiting', w.waiting),
    w.idle && tr('{0} idle', w.idle), w.stopped && tr('{0} stopped', w.stopped)].filter(Boolean).join(' · ');
}

export function swarmWarning(s: Summary): string | undefined {
  const w = s.swarm;
  if (!w || w.waitSince == null || w.boardSeq == null || w.waitSince <= w.boardSeq) return;
  return tr('Coordinator waiting after #{0}, but the latest board message is #{1}.', w.waitSince, w.boardSeq) +
    (w.lastReadSeq != null ? ' ' + tr('Read through #{0}.', w.lastReadSeq) : '');
}

/** The Turn row: while a turn runs (any state but idle). */
export function turnText(s: Summary): string | undefined {
  return status(s) !== 'idle' ? statusText(s) : undefined;
}

/** What keeps an idle process open, and when it closes (from `closesAt`); only with nothing running. */
export function idleLine(s: Pick<Summary, 'closesAt'>, now = Date.now()): string {
  const head = tr('Idle: nothing running in the background. The process stays open so the next message starts fast.');
  const at = s.closesAt ? Date.parse(s.closesAt) : NaN;
  if (Number.isNaN(at)) return head;
  if (at <= now) return head + ' ' + tr('It closes shortly.');
  return head + ' ' + tr('Closes {0} if unused.', relativeFuture(at, now));
}

export function showsIdleLine(s: Summary): boolean {
  return busyTasks(s).length === 0 && shownState(s) === 'idle';
}

export function stopProcessHelp(s: Summary): string {
  return busyTasks(s).length > 0 ? tr('Ends the process and its background tasks; the session can be resumed') : tr('Ends the process; the session can be resumed');
}

// ---- Usage card ---------------------------------------------------------------------------------

/** 0 means "not counted yet" (the server hasn't read the log), not empty. */
export const messagesText = (n: number) => (n > 0 ? String(n) : '—');

/** The context bar turns the warning color at 80%. */
export const contextWarns = (percent: number | undefined) => (percent ?? 0) >= 80;

/** "Dec 3, 2:05 PM": month, day, hour and minute in the UI language. */
export function createdText(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString(locale(), { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

// ---- Subtasks card ------------------------------------------------------------------------------

/** A child session as the Subtasks card sorts it: "just now" first (by when it became so), then by update. */
export interface ChildRef {
  s: Summary;
  /** The list model's "just now" record, when it keeps one. */
  jns?: { since: number; seen: number };
}

export function orderChildren(children: readonly ChildRef[], now = Date.now()): Summary[] {
  const key = (c: ChildRef) => {
    const u = Date.parse(c.s.updatedAt) || 0;
    if (now - u >= JUST_NOW_S * 1000) return { jn: false, at: u };
    const j = c.jns;
    return { jn: true, at: j && u - j.seen < JUST_NOW_S * 1000 ? j.since : u };
  };
  return children.map((c) => ({ s: c.s, k: key(c) })).sort((a, b) => {
    if (a.k.jn !== b.k.jn) return a.k.jn ? -1 : 1;
    if (a.k.at !== b.k.at) return b.k.at - a.k.at;
    return a.s.id < b.s.id ? -1 : a.s.id > b.s.id ? 1 : 0;
  }).map((x) => x.s);
}

export interface SubtaskView {
  /** The card's count; 0: no card. */
  count: number;
  /** Subagent rows shown (running first, then newest, as listed). */
  shown: SubagentInfo[];
  /** Rows that stay above the disclosure in either state. */
  previewCount: number;
  /** The "Show all {0} subagents" / "Show only the latest {0}" toggle's text, when there is one. */
  toggle?: string;
  /** What shows while the list is not there yet. */
  placeholder?: string;
}

/**
 * The latest 5 subagents, unless there are no more than 6 (the preview and
 * one), the whole list was opened, or the open subagent is older than the
 * preview.
 */
export function subtasks(o: { children: number; agents: SubagentInfo[]; subagentCount?: number; showAll: boolean; current?: string; supported: boolean }): SubtaskView {
  const { agents } = o;
  // Keep the whole current roster visible even when older than the five newest spawns.
  const roster = agents.filter(a => a.swarmState !== 'stopped');
  const hasRoster = roster.some(a => a.swarmState);
  const preview = hasRoster ? roster : shownAgents(agents, false);
  const olderOpen = !!o.current && !preview.some(a => a.id === o.current);
  const expanded = o.showAll || olderOpen;
  const shown = !expanded ? preview : hasRoster
    ? [...preview, ...agents.filter(a => a.swarmState === 'stopped')]
    : agents;
  const count = o.children + Math.max(agents.length, o.subagentCount ?? 0);
  const view: SubtaskView = { count, shown, previewCount: preview.length };
  if (agents.length > preview.length) {
    view.toggle = shown.length < agents.length ? tr('Show all {0} subagents', agents.length)
      : hasRoster ? tr('Hide stopped workers') : tr('Show only the latest {0}', AGENT_PREVIEW);
  }
  if (!agents.length && (o.subagentCount ?? 0) > 0) view.placeholder = o.supported ? tr('Loading subagents…') : tr("This server can't list subagents");
  return view;
}

/** Share a status label only across adjacent swarm workers. Keep roster order
 * and each ordinary subagent's own timestamp and entry count. */
export function agentRuns(agents: SubagentInfo[]): SubagentInfo[][] {
  const runs: SubagentInfo[][] = [];
  for (const a of agents) {
    const last = runs.at(-1);
    if (a.swarmState && last && last[0].swarmState === a.swarmState) last.push(a);
    else runs.push([a]);
  }
  return runs;
}

/** A subagent row's title ("Subagent" when it has none) and detail ("5 min ago · 12 entries"). */
export function agentTitle(a: Pick<SubagentInfo, 'title'>): string {
  return a.title ? a.title : 'Subagent';
}

export function agentDetail(a: SubagentInfo, now = Date.now()): string {
  switch (a.swarmState) {
    case 'running': return tr('Running');
    case 'waiting': return tr('Waiting for messages');
    case 'stopped': return tr('Stopped');
    case 'idle': return tr('Idle');
  }
  const at = a.updatedAt ?? a.startedAt;
  if (swarmName(a)) return a.running ? tr('Running') : at ? relative(at, now, true) : '';
  return [at ? relative(at, now, true) : undefined, a.entries != null ? tr('{0} entries', a.entries) : undefined].filter((x) => !!x).join(' · ');
}

/** The Subagent inspector's Messages value: the loaded rows, else the list's count, else "—". */
export function agentMessages(loaded: number | undefined, info: SubagentInfo | undefined): string {
  if (loaded != null) return String(loaded);
  return info?.entries != null ? String(info.entries) : '—';
}

/** Whether a fresh read of a subagent's conversation replaces the rows shown: the count or the last uuid changed, or nothing is shown yet. */
export function rowsChanged(shown: { count: number; lastUuid: string | null } | null, fresh: { count: number; lastUuid: string | null }): boolean {
  return !shown || shown.count !== fresh.count || shown.lastUuid !== fresh.lastUuid;
}
