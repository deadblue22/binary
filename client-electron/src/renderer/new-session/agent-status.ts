// What an agent's row in Agent settings shows (Agents.swift AgentSettings.row):
// "version · status", the update badge, which buttons, the hints and the log.
// Pure, for the view and the tests.

import { tr } from '../../shared/i18n.ts';
import type { AgentId, AgentInfo } from '../../shared/wire.ts';
import { agentStatusLabel } from '../composer/format.ts';

export { agentStatusLabel };

/** Lines of the update log shown. */
export const LOG_LINES = 5;

export interface AgentRow {
  /** "1.2.3 · Available". */
  detail: string;
  /** "→ 1.3.0", or "Update available" without a version; undefined: no badge. */
  badge?: string;
  upgrading: boolean;
  /** The Update button: undefined, or whether it is the prominent one (an update is available). */
  update?: { prominent: boolean };
  refresh: boolean;
  enabled: boolean;
  /** The switch can't change now (upgrading). */
  toggleLocked: boolean;
  /** The sign-in or install command to run on the server. */
  command?: { text: string; command: string };
  /** The server's reason updates aren't supported. */
  reason?: string;
  /** After an update: "Updated to X" / "Already up to date". */
  done?: string;
  error?: string;
  /** The log can be shown (upgrading, or failed, with output). */
  log: boolean;
}

export function agentRow(kind: AgentId, a: AgentInfo): AgentRow {
  const u = a.upgrade;
  const upgrading = u?.status === 'upgrading';
  const out: AgentRow = {
    detail: [a.version, agentStatusLabel(a)].filter((x) => !!x).join(' · '),
    upgrading,
    refresh: kind !== 'claude' && a.status !== 'disabled' && !upgrading,
    enabled: a.status !== 'disabled',
    toggleLocked: upgrading,
    log: (upgrading || u?.status === 'error') && !!(u?.output ?? '').trim(),
  };
  if (u?.updateAvailable) out.badge = u.latestVersion ? `→ ${u.latestVersion}` : tr('Update available');
  if (!upgrading && u?.supported && a.status !== 'disabled' && a.status !== 'missing') out.update = { prominent: !!u.updateAvailable };
  if (a.status === 'login' || a.status === 'missing') {
    const command = a.status === 'missing' ? kind : kind === 'agy' ? 'agy login --no-browser' : 'codex login';
    out.command = { command, text: a.status === 'missing' ? tr('Install {0} on this server and refresh.', command) : tr('Run {0} on this server and refresh.', command) };
  }
  if (u?.supported === false && u.reason) out.reason = u.reason;
  if (u?.status === 'done') out.done = u.toVersion && u.toVersion !== u.fromVersion ? tr('Updated to {0}', u.toVersion) : tr('Already up to date');
  if (u?.status === 'error' && u.error) out.error = u.error;
  return out;
}

/** The last lines of the update output. */
export function logTail(output: string | undefined, n = LOG_LINES): string {
  return (output ?? '').trim().split('\n').slice(-n).join('\n');
}

/** Checking for updates: one started here, or any agent the server is checking. */
export function anyChecking(agents: AgentInfo[] | undefined, checkingHere: boolean): boolean {
  return checkingHere || !!agents?.some((a) => a.upgrade?.status === 'checking');
}

/** AgentKind.hint: what each agent's sessions are. */
export function agentHint(kind: AgentId): string {
  switch (kind) {
    case 'codex': return tr('External threads open as history until you confirm the other client has stopped.');
    case 'agy': return tr('Only CLI and ACP sessions are available. App and IDE conversations stay in their original app.');
    default: return tr('Includes Claude Code sessions from the terminal, IDE and desktop.');
  }
}
