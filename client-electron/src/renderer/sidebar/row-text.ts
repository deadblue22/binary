// Words for session rows and their tooltips (Models/Wire.swift statusText,
// holdText; Views/SidebarRows.swift SessionRow.tooltip).

import { tr, locale } from '../../shared/i18n.ts';
import type { SessionState, Summary } from '../../shared/wire.ts';
import { agentTasks, externalClaude, shownState, stateLabel, status } from '../ui/status.ts';
import { relative } from '../ui/format.ts';
import { providerName, providerOf, type SubagentInfo } from '../state/session-list.ts';
import type { Activity } from '../state/session-list.ts';

const shortHolder = (h: string) => (h === 'desktop' ? tr('Claude desktop') : h === 'tmux' ? 'tmux' : h === 'terminal' ? tr('Terminal') : h === 'ide' ? 'IDE' : tr('another app'));

/** Held by another program (newer servers say which). */
const hold = (s: Summary) => (status(s) === 'external' ? s.external : undefined);

/** Status in words; a turn running elsewhere names the program. */
export function statusText(s: Summary): string {
  if (s.requiresHandoff) return s.agentSource === 'Binary' ? tr('Interrupted session') : tr('External history');
  const shown = shownState(s);
  const x = hold(s);
  if (x) return shown === 'external' ? tr('Working in {0}', shortHolder(x.holder)) : stateLabel('idle');
  if (shown === 'running' && status(s) === 'idle') {
    const n = agentTasks(s);
    return tr('{0} subagent{1} running', n, n === 1 ? '' : 's');
  }
  return stateLabel(status(s));
}

/** "Held by Claude desktop · idle". */
export function holdText(s: Summary): string | undefined {
  const x = hold(s);
  if (!x) return undefined;
  const working = x.busy && !x.background;
  return tr('Held by {0} · {1}', shortHolder(x.holder), working ? tr('working') : x.background ? tr('background task') : tr('idle'));
}

/** A path with the home folder as ~ (Format.path; the home is the client's, unknown here, so the server's). */
function path(p: string, home?: string): string {
  return home && p.startsWith(home + '/') ? '~/' + p.slice(home.length + 1) : p;
}

export function viewOnlyText(s: Summary): string {
  return s.sshHost ? tr('View only · SSH on {0}', s.sshHost) : tr('View only · folder no longer exists');
}

/** The session row's tooltip: details that no longer take a line in the row. */
export function sessionTooltip(s: Summary, o: { viewOnly: boolean; children: number; home?: string }): string {
  const lines = [s.title, providerName(providerOf(s)), path(s.cwd, o.home)];
  if (o.viewOnly) lines.push(viewOnlyText(s));
  const held = holdText(s);
  if (held) lines.push(held);
  else if (externalClaude(s)) lines.push(tr('Source') + ' · ' + tr('another app'));
  if (s.activity) lines.push(s.activity);
  else if (s.requiresHandoff || (status(s) === 'external' && !hold(s))) lines.push(statusText(s));
  if (status(s) === 'error' && s.error) lines.push(s.error);
  if ((s.subagentCount ?? 0) > 0) lines.push(tr('{0} subagents', s.subagentCount));
  if (o.children) lines.push(tr('{0} child sessions', o.children));
  lines.push(relative(s.updatedAt, Date.now(), true));
  return lines.join('\n');
}

const dateTime = (iso: string) => new Date(iso).toLocaleString(locale(), { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

export function subagentTooltip(a: SubagentInfo): string {
  return [a.title, tr('{0} entries', a.entries), a.startedAt ? tr('Started ') + dateTime(a.startedAt) : undefined, tr('Subagent · read-only')].filter(Boolean).join('\n');
}

export function snippetTooltip(time?: string): string {
  return time ? dateTime(time) : '';
}

/** The status filter's labels and symbols (SessionActivity). */
export function activityLabel(a: Activity): string {
  switch (a) {
    case 'running': return stateLabel('running');
    case 'starting': return stateLabel('starting');
    case 'waiting': return stateLabel('waiting');
    case 'error': return stateLabel('error');
    case 'liveIdle': return tr('Idle · process running');
    case 'background': return tr('Idle · background tasks running');
    case 'idle': return stateLabel('idle');
    case 'history': return tr('External history');
    case 'interrupted': return tr('Interrupted session');
  }
}

export const ACTIVITY_SYMBOL: Record<Activity, string> = {
  running: 'play.fill', starting: 'hourglass', waiting: 'hand.raised', error: 'exclamationmark.circle', liveIdle: 'circle',
  background: 'circle.fill', idle: 'moon', history: 'clock.arrow.circlepath', interrupted: 'pause.circle',
};

/** A state's tint (SessionState.color), for the agent icon when it carries the status. */
export function stateTint(st: SessionState, live: boolean, background: boolean): string | undefined {
  switch (st) {
    case 'running':
    case 'starting':
      return 'var(--running)';
    case 'external':
      return 'var(--external)';
    case 'waiting':
      return 'var(--warning)';
    case 'error':
      return 'var(--danger)';
    default:
      return background ? 'var(--success)' : live ? 'color-mix(in srgb, var(--success) 60%, transparent)' : undefined;
  }
}
