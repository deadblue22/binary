// What sits at the bottom of a session: exactly one of the view-only bar
// (SSH, or a missing folder), the agent-unavailable bar, the handoff bar
// (an interrupted session or external history), or the composer
// (SessionDetailView.swift, Agents.swift HandoffBar / AgentUnavailableBar).

import { tr } from '../../shared/i18n.ts';
import type { Summary } from '../../shared/wire.ts';
import type { SessionController } from '../state/session.ts';
import { isViewOnly, servers } from '../state/servers.ts';
import { bridge, hasBridge } from '../ui/bridge.ts';
import { AgentIcon, Button, confirm, Icon, prompt, showMenu } from '../ui/kit.ts';
import { agentName, agentOf, agentStatusLabel, bottomKind, canStart, provider, statusText } from '../composer/format.ts';

export { bottomKind };
import { Composer } from '../composer/composer.tsx';
import type { Attachments } from '../composer/attach-state.ts';
import { confirmFork } from './header.tsx';
import { tildePath } from '../ui/format.ts';

export function BottomBar({ ctl, attachments }: { ctl: SessionController; attachments: Attachments }) {
  const s = ctl.summary.value;
  const info = servers.value.find((x) => x.view.id === ctl.server)?.info;
  const kind = bottomKind(!!s && isViewOnly(ctl.server, s), canStart(info, provider(s)), s);
  switch (kind) {
    case 'viewOnly': return <ViewOnlyBar ctl={ctl} s={s!} home={info?.home} />;
    case 'agentUnavailable': return <AgentUnavailableBar ctl={ctl} />;
    case 'handoff': return <HandoffBar ctl={ctl} s={s!} />;
    default: return <Composer key={ctl.server + "\n" + ctl.id} ctl={ctl} attachments={attachments} />;
  }
}

async function restoreMenu(ctl: SessionController, s: Summary, at: Element) {
  const cwd = s.cwd;
  if (!cwd) return;
  const worktree = /\/\.claude\/worktrees\/([^/]+)$/.exec(cwd);
  const branch = s.gitBranch || 'claude/' + worktree?.[1];
  const choice = await showMenu([
    ...(worktree ? [
      { id: 'original', label: tr('Restore original worktree') },
      { id: 'main', label: tr('Create a new branch from origin/main') },
    ] : []),
    { id: 'directory', label: tr('Use another folder') },
  ], at);
  if (choice === 'directory') {
    const path = await prompt({
      title: tr('Use another folder'), message: tr('Enter an existing absolute path on the server. The session will use this folder for future messages.'),
      placeholder: '/home/…', confirm: tr('Restore session'), valid: v => v.trim().startsWith('/'),
    });
    if (path?.trim()) await ctl.restore(choice, cwd, path.trim());
  } else if (choice === 'original' || choice === 'main') {
    const ok = await confirm({
      message: choice === 'original' ? tr('Restore worktree on {0}?', branch) : tr('Fetch origin/main and create a new branch?'),
      detail: cwd + '\n' + tr('Uncommitted files cannot be recovered.'),
      confirm: tr('Restore session'),
    });
    if (ok) await ctl.restore(choice, cwd);
  }
}

/** Replaces the composer for sessions run over SSH, or whose folder is gone. */
function ViewOnlyBar({ ctl, s, home }: { ctl: SessionController; s: Summary; home?: string }) {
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
        {!host && s.cwd && provider(s) === 'claude' &&
          <Button disabled={ctl.restoring.value} onClick={e => void restoreMenu(ctl, s, e.currentTarget)}>
            {ctl.restoring.value ? tr('Restoring…') : tr('Restore session')}
          </Button>}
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

/** Only imported history needs confirmation that another client stopped. */
function HandoffBar({ ctl, s }: { ctl: SessionController; s: Summary }) {
  const forking = ctl.forking.value;
  const queued = s.queued?.length ?? 0;
  const interrupted = s.agentSource === 'Binary';
  const resume = async () => {
    if (interrupted) return ctl.takeover();
    const ok = await confirm({ message: tr('Has the other client stopped?'), confirm: tr('Stopped, resume here') });
    if (ok) await ctl.takeover();
  };
  return (
    <div class="bottom-bar-wrap">
      <div class="bottom-bar handoff continuous">
        <div class="handoff-title">
          <Icon name={interrupted ? 'pause.circle' : 'clock.arrow.circlepath'} class="bar-icon" />
          <span>{statusText(s)}</span>
        </div>
        <div class="bar-detail">
          {interrupted
            ? tr('The server restarted during the last turn. Resuming won’t resend that turn.')
            : tr('Binary cannot see whether the original client is still running. Stop it before resuming here. A fork shares the working directory.')}
        </div>
        {queued > 0 && <div class="handoff-queued">{tr('Resuming will send {0} queued message(s).', queued)}</div>}
        <div class="handoff-buttons">
          <Button disabled={forking} onClick={() => void resume()}>{interrupted && queued ? tr('Resume and send') : tr('Resume original')}</Button>
          {ctl.canFork() && <Button kind="primary" disabled={forking} onClick={() => void confirmFork(ctl)}>{tr('Continue in a fork')}</Button>}
        </div>
      </div>
    </div>
  );
}
