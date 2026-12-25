// Words and rules the composer, the controls bar and the session header
// share (Views/Format.swift, Models/Wire.swift, Models/AgentKind.swift,
// ComposerView.placeholder / heldHint). Pure: no DOM, no network, so the
// unit tests and the new-session screen use the same functions.

import { tr } from '../../shared/i18n.ts';
import type { AgentId, AgentInfo, AgentModel, Holder, QueuedSummary, ServerInfo, Summary } from '../../shared/wire.ts';
import { status, isBusy, shownState, busyTasks, agentTasks } from '../ui/status.ts';
import { shortcutLabel } from '../state/actions.ts';

/** A model as the server lists it; newer servers may add the id an alias resolves to. */
export type ModelInfo = AgentModel & { resolvedModel?: string };

// ---- agents ------------------------------------------------------------------

export const provider = (s: Pick<Summary, 'agent'> | undefined): AgentId => s?.agent ?? 'claude';

/** AgentKind.name. */
export function agentName(kind: AgentId): string {
  return kind === 'codex' ? 'Codex' : kind === 'agy' ? 'Antigravity' : 'Claude Code';
}

export function agentOf(info: ServerInfo | undefined, kind: AgentId): AgentInfo | undefined {
  return info?.agents?.find((a) => a.id === kind);
}

/** ServerInfo.canStart: a listed agent must be ready; an older server without the list only runs Claude. */
export function canStart(info: ServerInfo | undefined, kind: AgentId): boolean {
  if (!info) return true;
  const a = agentOf(info, kind);
  if (a) return a.status === 'ready';
  return kind === 'claude';
}

/** AgentInfo.label: what the agent's status is called. */
export function agentStatusLabel(a: AgentInfo | undefined): string {
  switch (a?.status) {
    case 'ready': return tr('Available');
    case 'missing': return tr('Not installed');
    case 'checking': return tr('Checking…');
    case 'login': return tr('Sign in required');
    case 'disabled': return tr('Disabled');
    default: return tr('Unavailable');
  }
}

/** The model and effort lists of one agent (ServerInfo.scoped): Claude uses the server's own, others their descriptor's, or the session's options. */
export interface ScopedInfo {
  fastMode?: boolean;
  models: ModelInfo[];
  effortLevels: string[];
  permissionModes: string[];
  defaultPermissionMode: string;
}

export function scoped(info: ServerInfo | undefined, kind: AgentId, options?: Summary['agentOptions']): ScopedInfo {
  if (kind === 'claude') {
    return { fastMode: info?.fastMode, models: info?.models ?? [], effortLevels: info?.effortLevels ?? [], permissionModes: info?.permissionModes ?? [], defaultPermissionMode: info?.defaultPermissionMode ?? 'default' };
  }
  const a = agentOf(info, kind);
  return {
    fastMode: kind === 'codex' && info?.fastMode,
    models: options?.models ?? a?.models ?? [],
    effortLevels: options?.effortLevels ?? a?.effortLevels ?? [],
    permissionModes: options?.permissionModes ?? a?.permissionModes ?? [],
    defaultPermissionMode: kind === 'codex' ? 'on-request' : 'default',
  };
}

// Older servers may forward the SDK's model flag but cannot set the speed.
export function supportsFast(info: ScopedInfo, model?: string): boolean {
  if (!info.fastMode) return false;
  const choice = model && model !== 'default' ? info.models.find(m => m.value === model)
    : info.models.find(m => m.isDefault || m.value === 'default');
  return choice?.supportsFastMode === true;
}

/** The effort levels for a model: its own list when the server gives one, else the agent's. */
export function levelsFor(info: ScopedInfo, model: string | undefined): string[] {
  if (model) {
    const m = info.models.find((x) => x.value === model || x.resolvedModel === model);
    if (m?.supportedEffortLevels?.length) return m.supportedEffortLevels;
  }
  return info.effortLevels;
}

/** Whether forking is possible here (SessionController.canFork, without the in-flight check). */
export function canForkSession(info: ServerInfo | undefined, s: Summary | undefined, viewOnly: boolean): boolean {
  if (!s || isBusy(status(s)) || !canStart(info, provider(s)) || viewOnly) return false;
  return agentOf(info, provider(s))?.canFork ?? provider(s) === 'claude';
}

// ---- ids and commands --------------------------------------------------------

/** The agent's own id: Codex and Antigravity sessions carry a prefix on the server. */
export function nativeId(s: Pick<Summary, 'id' | 'agent'>): string {
  const k = provider(s);
  const prefix = k + '-';
  return k !== 'claude' && s.id.startsWith(prefix) ? s.id.slice(prefix.length) : s.id;
}

export function shellQuote(s: string): string {
  if (/^[\p{L}\p{N}/._~-]*$/u.test(s)) return s;
  return "'" + s.replaceAll("'", "'\\''") + "'";
}

/** Continues the session in a terminal on its machine. */
export function resumeCommand(s: Pick<Summary, 'id' | 'agent' | 'cwd'>): string {
  const k = provider(s);
  const command = k === 'codex' ? 'codex resume' : k === 'agy' ? 'agy --resume' : 'claude --resume';
  return `cd ${shellQuote(s.cwd)} && ${command} ${nativeId(s)}`;
}

// ---- another program holds the session --------------------------------------

export interface Hold {
  busy: boolean;
  background?: boolean;
  holder: Holder;
}

/** Held by another program (newer servers say which). */
export function holdOf(s: Summary | undefined): Hold | undefined {
  return s && status(s) === 'external' ? s.external : undefined;
}

/** A turn is running there right now: messages sent here wait for it. */
export const holdWorking = (h: Hold | undefined) => !!h && h.busy && h.background !== true;

export function holdShortName(h: Hold): string {
  switch (h.holder) {
    case 'desktop': return tr('Claude desktop');
    case 'tmux': return 'tmux';
    case 'terminal': return tr('Terminal');
    case 'ide': return 'IDE';
    default: return tr('another app');
  }
}

export function holdIcon(h: Hold): string {
  switch (h.holder) {
    case 'desktop': return 'macwindow';
    case 'tmux': return 'rectangle.split.3x1';
    case 'terminal': return 'terminal';
    case 'ide': return 'chevron.left.forwardslash.chevron.right';
    default: return 'app.dashed';
  }
}

/** The dim line above the box: the other program can't pick up turns sent here until the session is reopened there. */
export function heldHint(h: Hold): string {
  const name = holdShortName(h);
  if (holdWorking(h)) return tr('{0} is working on a turn. What you send here waits and goes out when it finishes.', name).trim();
  return h.holder === 'tmux' || h.holder === 'terminal'
    ? tr('Also open in {0}. Before continuing there, exit claude there and resume.', name)
    : tr('Also open in {0}. Before continuing there, close and reopen it there.', name);
}

/** The banner above the box, in priority order; null when there is none. */
export type Banner = { kind: 'hold'; text: string; icon: string } | { kind: 'external'; text: string } | { kind: 'error'; text: string } | null;

export function banner(s: Summary | undefined): Banner {
  const h = holdOf(s);
  if (h) return { kind: 'hold', text: heldHint(h), icon: holdIcon(h) };
  if (s && status(s) === 'external') {
    return { kind: 'external', text: tr('This session is running in another program (a terminal, IDE or the desktop app). Sending here starts a second process on the same transcript, and the conversation may diverge.') };
  }
  if (s && status(s) === 'error' && s.error) return { kind: 'error', text: s.error };
  return null;
}

/** The message box's placeholder, first match wins. */
export function placeholder(s: Summary | undefined): string {
  if (s && provider(s) !== 'claude') return tr('Message {0}…', agentName(provider(s)));
  const h = holdOf(s);
  if (h && holdWorking(h)) return tr('Message… sent when {0} finishes this turn', holdShortName(h));
  if (s && isBusy(status(s))) return tr('Claude is working — keep typing, messages queue up…');
  if (s && !s.live) return tr('Message Claude… (resumes the session)');
  return tr('Message Claude…');
}

/** The send button's tooltip. */
export function sendHelp(s: Summary | undefined): string {
  const h = holdOf(s);
  if (holdWorking(h)) return tr('Queue: sent when {0} finishes this turn (↩)', holdShortName(h!));
  if (s && isBusy(status(s))) return tr('Queue: sent after the current turn');
  return tr('Send (↩) · ⇧↩ or ⌥↩ for a new line');
}

/** A queued chip's text after "Waiting for …": the message, on one line, or how many images it carries. */
export function queuedPreview(q: Pick<QueuedSummary, 'text' | 'images'>): string {
  const t = (q.text ?? '').replaceAll('\n', ' ');
  if (t) return t;
  const n = q.images ?? 0;
  return n === 1 ? tr('1 image') : tr('{0} images', n);
}

/** Status in words (SessionSummary.statusText), for the controls bar's status button. */
export function statusText(s: Summary): string {
  if (s.requiresHandoff) return s.agentSource === 'Binary' ? tr('Interrupted session') : tr('External history');
  const shown = shownState(s);
  const h = holdOf(s);
  if (h) return shown === 'external' ? tr('Working in {0}', holdShortName(h)) : tr('Idle');
  if (shown === 'running' && status(s) === 'idle') {
    const n = agentTasks(s);
    return tr('{0} subagent{1} running', n, n === 1 ? '' : 's');
  }
  return stateWord(status(s));
}

function stateWord(st: string): string {
  switch (st) {
    case 'starting': return tr('Starting');
    case 'running': return tr('Running');
    case 'waiting': return tr('Waiting for approval');
    case 'error': return tr('Error');
    case 'external': return tr('Running elsewhere');
    default: return tr('Idle');
  }
}

/** The controls bar's status label: the state, or the background work of an idle process. */
export function processLabel(s: Summary): string {
  if (shownState(s) !== 'idle') return statusText(s);
  const bg = busyTasks(s).length;
  return bg > 0 ? tr('{0} background task{1}', bg, bg === 1 ? '' : 's') : tr('Process idle');
}

// ---- modes, models, effort ---------------------------------------------------

export const MODE_KEYS = ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions'];

export function modeName(value: string): string | undefined {
  switch (value) {
    case 'default': return tr('Ask every time');
    case 'on-request': return tr('Ask for approval');
    case 'auto-review': return tr('Approve for me');
    case 'full-access': return tr('Full access');
    case 'turbo': return 'Turbo';
    case 'untrusted': return tr('Strict approval');
    case 'read-only': return tr('Read only');
    case 'accept-edits':
    case 'acceptEdits': return tr('Accept edits');
    case 'plan': return tr('Plan mode');
    case 'auto': return tr('Auto-approve (classifier)');
    case 'dontAsk': return tr("Don't ask (deny unless allowed)");
    case 'bypassPermissions': return tr('Bypass permissions');
    default: return undefined;
  }
}

/** Modes that drop every approval: the controls bar shows a warning shield. */
export const unrestricted = (mode: string) => ['bypassPermissions', 'full-access', 'turbo'].includes(mode);

export function modeLabel(value: string | undefined, agent?: AgentId): string {
  if (agent === 'agy' && value === 'default') return tr('Request Review');
  if (agent === 'agy' && value === 'auto') return 'Auto';
  if (!value) return tr('Default');
  return modeName(value) ?? value;
}

/** The modes a session's menu offers: the agent's list, else Claude's. */
export function modesFor(info: ScopedInfo): string[] {
  return info.permissionModes.length ? info.permissionModes : MODE_KEYS;
}

export function modelLabel(value: string | undefined, info: ScopedInfo | undefined): string {
  if (!value || value === 'default') return tr('Default');
  const models = info?.models ?? [];
  const m = models.find((x) => x.value === value) ?? models.find((x) => x.resolvedModel === value && x.value !== 'default');
  if (m) return m.displayName;
  return value.replace('claude-', '');
}

const EFFORT_NAMES: Record<string, string> = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh', max: 'Max', ultra: 'Ultra', persistent: 'Persistent' };

export function effortLabel(value: string | undefined): string {
  if (!value) return tr('Default');
  return EFFORT_NAMES[value] ?? value;
}

/** A setting for display. For Default it says what that came to on the last turn when known: note "Default", value "Medium". */
export interface Setting {
  note?: string;
  value: string;
}

export const settingText = (s: Setting) => (s.note ? `${s.note} · ${s.value}` : s.value);

export function effortSetting(effort: string | undefined, applied: string | undefined): Setting {
  if (effort) return { value: effortLabel(effort) };
  if (applied) return { note: tr('Default'), value: effortLabel(applied) };
  return { value: tr('Default') };
}

export function modelSetting(model: string | undefined, last: string | undefined, info: ScopedInfo | undefined): Setting {
  if (model && model !== 'default') return { value: modelLabel(model, info) };
  if (last) return { note: tr('Default'), value: modelLabel(last, info) };
  return { value: tr('Default') };
}

// ---- numbers -----------------------------------------------------------------

export function cost(usd: number | undefined): string | undefined {
  if (!usd || usd <= 0) return undefined;
  return usd < 0.01 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(2)}`;
}

/** 84k, 1.2M. */
export function tokens(n: number): string {
  return n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.floor(n / 1000)}k` : String(n);
}

/** "42% · 84k / 200k" */
export function contextText(c: { percent: number; tokens: number; max: number }): string {
  return `${Math.round(c.percent)}% · ${tokens(c.tokens)} / ${tokens(c.max)}`;
}

/** "PDF · 1.2 MB" style byte counts (ByteCountFormatter, file style: powers of 1000). */
export function fileSize(bytes: number): string {
  if (bytes < 1000) return `${bytes} bytes`;
  const units = ['KB', 'MB', 'GB'];
  let v = bytes / 1000;
  let i = 0;
  while (v >= 1000 && i < units.length - 1) {
    v /= 1000;
    i++;
  }
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

// ---- what shows where --------------------------------------------------------

export type BottomKind = 'viewOnly' | 'agentUnavailable' | 'handoff' | 'composer';

/** Which bar shows, first match wins. */
export function bottomKind(viewOnly: boolean, canStartAgent: boolean, s: Pick<Summary, 'requiresHandoff'> | undefined): BottomKind {
  if (s && viewOnly) return 'viewOnly';
  if (s && !canStartAgent) return 'agentUnavailable';
  if (s?.requiresHandoff) return 'handoff';
  return 'composer';
}

/** Why the level does what it does, by agent and state. */
export function effortFootnote(o: { level: string; agent: string; live: boolean; applied?: string }): string {
  if (o.level === 'persistent') return tr('Keep working on long-running tasks.');
  if (o.agent !== 'claude') return tr('Applies to the next turn.');
  if (o.live && o.level === 'max') return tr('Restarts the process before the next turn.');
  if (!o.level) return o.applied === undefined ? tr("Uses Claude Code's own setting.") : tr("Claude Code's own setting, as applied on the last turn.");
  const keys = shortcutLabel('lowerEffort', 'raiseEffort');
  return keys ? tr('{0} lower or raise it from anywhere.', keys) : '';
}

