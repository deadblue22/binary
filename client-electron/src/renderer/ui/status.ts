// Session status as the sidebar and the header show it (Models/Wire.swift
// shownState, Views/SidebarRows.swift status slot, Views/Format.swift
// StatusDot). One copy: every view that shows a status uses these.

import type { Holder, SessionState, Summary } from '../../shared/wire.ts';
import { tr } from '../../shared/i18n.ts';
import { esc } from './html.ts';

// A Claude transcript imported from another process is still writable. Its
// origin is independent of live holders and of the other agents' handoff flag.
export const externalClaude = (s: Summary) => (!s.agent || s.agent === 'claude') && s.agentSource === 'External';

/** The raw state; read-only history that older servers marked external counts as idle. */
export function status(s: Summary): SessionState {
  if (s.state === 'external' && s.requiresHandoff && !s.external) return 'idle';
  const known: SessionState[] = ['idle', 'starting', 'running', 'waiting', 'error', 'external'];
  return known.includes(s.state as SessionState) ? (s.state as SessionState) : 'idle';
}

export const isBusy = (st: SessionState) => st === 'running' || st === 'starting' || st === 'waiting';

/** Background tasks that are real work, not housekeeping. */
export function busyTasks(s: Summary) {
  return (s.tasks ?? []).filter((t) => !t.ambient);
}

/** Subagents and workflows still running in the background. */
export function agentTasks(s: Summary): number {
  return busyTasks(s).filter((t) => t.type === 'subagent' || t.type === 'workflow').length;
}

/** The state as shown: held elsewhere looks idle unless a turn runs there; running subagents count as running. */
export function shownState(s: Summary): SessionState {
  let st = status(s);
  if (st === 'external' && s.external) st = s.external.busy && !s.external.background ? 'external' : 'idle';
  if (st !== 'idle' || agentTasks(s) === 0) return st;
  return status(s) === 'external' && s.external ? 'external' : 'running';
}

export const isUnseen = (s: Summary) => !!s.seenAt && Date.parse(s.updatedAt) > Date.parse(s.seenAt);

/** What the status slot at the end of a sidebar row shows, first match wins. */
export type Indicator =
  | { kind: 'pending'; count: number; unseen: boolean }
  | { kind: 'unseen' }
  | { kind: 'handoff'; interrupted: boolean }
  | { kind: 'dot'; dot: Dot }
  | null;

/** running/external pulse; waiting/error solid; background solid green; live a hollow green ring. */
export type Dot = 'running' | 'external' | 'waiting' | 'error' | 'background' | 'live' | 'idle';

export function indicator(s: Summary, pending = s.pending, viewOnly = false): Indicator {
  const st = shownState(s);
  const unseenDone = isUnseen(s) && !isBusy(st);
  if (pending > 0) return { kind: 'pending', count: pending, unseen: unseenDone };
  if (unseenDone) return { kind: 'unseen' };
  if (s.requiresHandoff && !viewOnly) return { kind: 'handoff', interrupted: s.agentSource === 'Binary' };
  if (st !== 'idle' || s.live || busyTasks(s).length) return { kind: 'dot', dot: dotFor(st, s) };
  return null;
}

function dotFor(st: SessionState, s: Summary): Dot {
  switch (st) {
    case 'running':
    case 'starting':
      return 'running';
    case 'external':
      return 'external';
    case 'waiting':
      return 'waiting';
    case 'error':
      return 'error';
    default:
      return busyTasks(s).length ? 'background' : 'live';
  }
}

/** "Running", "Waiting for approval"… (SessionState.label). */
export function stateLabel(st: SessionState): string {
  switch (st) {
    case 'idle': return tr('Idle');
    case 'starting': return tr('Starting');
    case 'running': return tr('Running');
    case 'waiting': return tr('Waiting for approval');
    case 'error': return tr('Error');
    case 'external': return tr('Running elsewhere');
  }
}

/** The markup of a status indicator (CSS in styles/app.css: .ind, .dot-*). */
export function indicatorHtml(ind: Indicator): string {
  if (!ind) return '';
  switch (ind.kind) {
    case 'pending':
      return (ind.unseen ? '<span class="ind unseen"></span>' : '') + `<span class="ind badge">${ind.count}</span>`;
    case 'unseen':
      return '<span class="ind unseen"></span>';
    case 'handoff':
      return `<span class="ind ${ind.interrupted ? 'paused' : 'history'}"></span>`;
    case 'dot':
      return `<span class="ind dot dot-${ind.dot}"></span>`;
  }
}

/** The classes of a StatusDot (Format.swift): `ind dot dot-<kind>`; idle is a hollow ring, green when its process runs. */
export function statusDotClass(st: SessionState, live: boolean, background: boolean): string {
  switch (st) {
    case 'running':
    case 'starting':
      return 'ind dot dot-running';
    case 'external':
      return 'ind dot dot-external';
    case 'waiting':
      return 'ind dot dot-waiting';
    case 'error':
      return 'ind dot dot-error';
    default:
      return background ? 'ind dot dot-background' : live ? 'ind dot dot-live' : 'ind dot dot-idle';
  }
}

/** A StatusDot's tooltip: the state, and for idle whether the process or background tasks still run. */
export function statusDotHelp(st: SessionState, live: boolean, background: boolean): string {
  if (st !== 'idle') return stateLabel(st);
  if (background) return stateLabel(st) + tr(' · background tasks running');
  return stateLabel(st) + (live ? tr(' · process running') : '');
}

/** A StatusDot as markup, for plain-class views. */
export function statusDotHtml(st: SessionState, live: boolean, background: boolean): string {
  return `<span class="${statusDotClass(st, live, background)}" title="${escAttr(statusDotHelp(st, live, background))}"></span>`;
}

/** A server's connection dot (Settings list, sidebar headers): `sdot online|connecting|offline`. */
export function serverDotClass(s: { kind: 'connecting' | 'online' | 'offline' }): string {
  return 'sdot ' + s.kind;
}

/** The text of a `[status]` chip: short enough that the subject still shows; the tooltip has it all. */
export function statusChipText(status: string): string {
  const chars = [...status];
  return chars.length > 18 ? chars.slice(0, 17).join('') + '…' : status;
}

export function statusChipHelp(status: string, done: boolean): string {
  return done ? tr('Status: {0}', status) : tr('Open status: {0}. Show → Follow-up lists every session like this.', status);
}

/** A StatusChip as markup (classes `k-status-chip`, `k-done`, `k-lit`). */
export function statusChipHtml(status: string, done: boolean, lit = false): string {
  return `<span class="k-status-chip continuous${done ? ' k-done' : ''}${lit ? ' k-lit' : ''}" title="${escAttr(statusChipHelp(status, done))}">${escAttr(statusChipText(status))}</span>`;
}

function escAttr(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

// ---- StatusDot, PulseRing, StatusPill (Views/Format.swift) ------------------------
// CSS in styles/status.css: an 8 pt dot in a 14 pt frame; running, starting and
// external pulse (a compositor-only ring); idle is a hollow ring, green when a
// process is open; idle with background work is solid green.

/** Idle, but background tasks still run (SessionSummary.hasBackgroundWork). */
export const hasBackgroundWork = (s: Summary) => busyTasks(s).length > 0;

/** The dot's look for a shown state. */
export function dotKind(state: SessionState, live: boolean, background = false): Dot {
  switch (state) {
    case 'running':
    case 'starting':
      return 'running';
    case 'external':
      return 'external';
    case 'waiting':
      return 'waiting';
    case 'error':
      return 'error';
    case 'idle':
      return background ? 'background' : live ? 'live' : 'idle';
  }
}

/** The dot's tooltip: the state, plus " · background tasks running" or " · process running" when idle. */
export function dotTitle(state: SessionState, live: boolean, background = false): string {
  if (state !== 'idle') return stateLabel(state);
  if (background) return stateLabel(state) + tr(' · background tasks running');
  return stateLabel(state) + (live ? tr(' · process running') : '');
}

/** A session held by another program, by its holder (ExternalHold.shortName). */
export function holderName(holder: Holder | string): string {
  switch (holder) {
    case 'desktop': return tr('Claude desktop');
    case 'tmux': return 'tmux';
    case 'terminal': return tr('Terminal');
    case 'ide': return 'IDE';
    default: return tr('another app');
  }
}

export interface PillOptions {
  state: SessionState;
  live: boolean;
  /** The program a turn is running in, named in the pill. */
  holder?: Holder | string;
  background?: boolean;
  /** Replaces the state's own label (SessionSummary.statusText). */
  text?: string;
}

/** StatusPill's label. */
export function pillLabel(o: PillOptions): string {
  if (o.text && (o.state !== 'idle' || (!o.live && !o.background))) return o.text;
  if (o.state === 'external' && o.holder) return tr('Working in {0}', holderName(o.holder));
  if (o.state !== 'idle') return stateLabel(o.state);
  if (o.background) return tr('Idle · background tasks running');
  return o.live ? tr('Idle · process running') : stateLabel(o.state);
}

/** StatusPill as markup: the dot and the label on a 13% tint of the state's color. */
export function statusPillHtml(o: PillOptions): string {
  return `<span class="status-pill pill-${o.state === 'starting' ? 'running' : o.state}">${statusDotHtml(o.state, o.live, !!o.background)}<span>${esc(pillLabel(o))}</span></span>`;
}
