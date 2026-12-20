// What sits at the bottom of a session: exactly one of the view-only bar
// (SSH, or a missing folder), the agent-unavailable bar, the handoff bar
// (an interrupted session or external history), or the composer
// (SessionDetailView.swift, Agents.swift HandoffBar / AgentUnavailableBar).

import { tr } from '../../shared/i18n.ts';
import type { Summary } from '../../shared/wire.ts';
import type { SessionController } from '../state/session.ts';
import { isViewOnly, servers } from '../state/servers.ts';
import { bridge, hasBridge } from '../ui/bridge.ts';
import { AgentIcon, Button, confirm, Icon } from '../ui/kit.ts';
import { agentName, agentOf, agentStatusLabel, canStart, provider, statusText } from '../composer/format.ts';
import { Composer } from '../composer/composer.tsx';
import type { Attachments } from '../composer/attach-state.ts';
import { confirmFork } from './header.tsx';
import { tildePath } from '../ui/format.ts';

export type BottomKind = 'viewOnly' | 'agentUnavailable' | 'handoff' | 'composer';

/** Which bar shows, first match wins. */
export function bottomKind(viewOnly: boolean, canStartAgent: boolean, s: Pick<Summary, 'requiresHandoff'> | undefined): BottomKind {
  if (s && viewOnly) return 'viewOnly';
  if (s && !canStartAgent) return 'agentUnavailable';
  if (s?.requiresHandoff) return 'handoff';
  return 'composer';
}

export function BottomBar({ ctl, attachments }: { ctl: SessionController; attachments: Attachments }) {
  const s = ctl.summary.value;
  const info = servers.value.find((x) => x.view.id === ctl.server)?.info;
  const kind = bottomKind(!!s && isViewOnly(ctl.server, s), canStart(info, provider(s)), s);
  switch (kind) {
    case 'viewOnly': return <ViewOnlyBar s={s!} home={info?.home} />;
    case 'agentUnavailable': return <AgentUnavailableBar ctl={ctl} />;
    case 'handoff': return <HandoffBar ctl={ctl} s={s!} />;
    default: return <Composer key={ctl.server + "\n" + ctl.id} ctl={ctl} attachments={attachments} />;
  }
}

/** Replaces the composer for sessions run over SSH, or whose folder is gone. */
function ViewOnlyBar({ s, home }: { s: Summary; home?: string }) {
  const host = s.sshHost;
  return (
    <div class="bottom-bar-wrap">
      <div class="bottom-bar view-only continuous">
        <Icon name="eye" class="bar-icon" />
        <div class="bar-text">
          <div class="bar-title">{host ? tr('View only · ran over SSH on {0}', host) : tr('View only · folder no longer exists')}</div>
          <div class="bar-detail">
            {host
              ? tr("It runs on {0} through Claude desktop's SSH environment, so Binary can show it but can't send to it. Continue it in Claude desktop, or add {1}'s binaryd as a server.", host, host)
              : tr("Its folder {0} no longer exists (for example, a removed worktree), so it can't be resumed here.", tildePath(s.cwd, home))}
          </div>
        </div>
      </div>
    </div>
  );
}

function AgentUnavailableBar({ ctl }: { ctl: SessionController }) {
  const kind = provider(ctl.summary.value);
  const info = servers.value.find((x) => x.view.id === ctl.server)?.info;
  return (
    <div class="bottom-bar agent-unavailable">
      <AgentIcon kind={kind} />
      <span>{agentName(kind)}</span>
      <span class="dim">{agentStatusLabel(agentOf(info, kind))}</span>
      <span class="bar-gap" />
      <Button onClick={() => hasBridge() && void bridge().openSettings('agents')}>{tr('Agent settings')}</Button>
    </div>
  );
}

/** An interrupted session or another client's history: resume it here (after confirming the other client stopped) or fork it. */
function HandoffBar({ ctl, s }: { ctl: SessionController; s: Summary }) {
  const forking = ctl.forking.value;
  const queued = s.queued?.length ?? 0;
  const resume = async () => {
    const ok = await confirm({ message: tr('Has the other client stopped?'), confirm: tr('Stopped, resume here') });
    if (ok) await ctl.takeover();
  };
  return (
    <div class="bottom-bar-wrap">
      <div class="bottom-bar handoff continuous">
        <div class="handoff-title">
          <Icon name={s.agentSource === 'Binary' ? 'pause.circle' : 'clock.arrow.circlepath'} class="bar-icon" />
          <span>{statusText(s)}</span>
        </div>
        <div class="bar-detail">{tr('Binary cannot see whether the original client is still running. Stop it before resuming here. A fork shares the working directory.')}</div>
        {queued > 0 && <div class="handoff-queued">{tr('Resuming will send {0} queued message(s).', queued)}</div>}
        <div class="handoff-buttons">
          <Button disabled={forking} onClick={() => void resume()}>{tr('Resume original')}</Button>
          {ctl.canFork() && <Button kind="primary" disabled={forking} onClick={() => void confirmFork(ctl)}>{tr('Continue in a fork')}</Button>}
        </div>
      </div>
    </div>
  );
}
