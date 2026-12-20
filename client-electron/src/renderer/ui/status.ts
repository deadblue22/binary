// Session status as the sidebar and the header show it (Models/Wire.swift
// shownState, Views/SidebarRows.swift status slot, Views/Format.swift
// StatusDot). One copy: every view that shows a status uses these.

import type { SessionState, Summary } from '../../shared/wire.ts';
import { tr } from '../../shared/i18n.ts';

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
export type Dot = 'running' | 'external' | 'waiting' | 'error' | 'background' | 'live';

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
