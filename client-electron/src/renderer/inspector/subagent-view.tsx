// The detail column for a subagent (Views/SubagentDetailView.swift): its
// conversation read-only in the session view's transcript, a toolbar with
// Refresh (⌘R, the `refreshSubagent` action) and the inspector toggle, and a
// footer saying who drives it, with the way back to the parent session.
// session/session-view.tsx shows these when the selection names an agent.

import { signal } from '@preact/signals';
import { useEffect } from 'preact/hooks';
import { tr } from '../../shared/i18n.ts';
import { registerAction, withShortcut } from '../state/actions.ts';
import { appearance } from '../state/appearance.ts';
import { select } from '../state/navigation.ts';
import { toggleInspector } from '../session/header.tsx';
import { Button, Icon, IconButton, NoticeBar } from '../ui/kit.ts';
import type { SubagentController } from './subagent-controller.ts';

/** The subagent shown in the detail column (its inspector reads the loaded conversation's facts). */
export const shownSubagent = signal<SubagentController | null>(null);

/** The footer's text: who drives it, and the 3 s note while the parent runs. */
export function footerText(parentBusy: boolean): string {
  return tr('Read-only: subagents are driven by their parent session.') + (parentBusy ? tr(' Parent is running, refreshing every 3 s.') : '');
}

export function SubagentHeader({ ctl }: { ctl: SubagentController }) {
  const title = ctl.title.value;
  const parent = ctl.parent.value;
  useEffect(() => {
    document.title = ctl.title.peek();
  }, [title]);
  useEffect(() => () => void (document.title = 'Binary'), []);
  useEffect(() => registerAction('refreshSubagent', { run: () => void ctl.reload(), enabled: () => !ctl.refreshing.value }), [ctl]);
  const inspector = appearance.value.inspector;
  const subtitle = tr('Subagent') + ' · ' + (parent?.title ?? '');
  const back = tr('Back to Parent Session');
  return (
    <header class="toolbar drag">
      <Button kind="secondary" compact icon="chevron.right" class="subagent-back no-drag"
        aria-label={back} help={parent?.title ? back + '\n' + parent.title : back}
        onClick={() => select({ server: ctl.server, session: ctl.session })}>
        {tr('Back')}
      </Button>
      <div class="heading">
        <div class="title" title={title}>{title}</div>
        <div class="sub" title={subtitle}>{subtitle}</div>
      </div>
      <IconButton icon="arrow.clockwise" class="no-drag subagent-refresh" disabled={ctl.refreshing.value}
        help={withShortcut(tr("Reload the subagent's conversation"), 'refreshSubagent')} aria-label={tr('Refresh')} onClick={() => void ctl.reload()} />
      <IconButton icon="sidebar.trailing" class="no-drag inspector-toggle" active={inspector}
        help={withShortcut(inspector ? tr('Hide session info') : tr('Show session info'), 'sessionInfo')} aria-label={tr('Session Info')} onClick={toggleInspector} />
    </header>
  );
}

export function SubagentNotice({ ctl }: { ctl: SubagentController }) {
  const text = ctl.notice.value;
  if (!text) return null;
  return <NoticeBar text={text} onDismiss={() => (ctl.notice.value = null)} />;
}

export function SubagentFooter({ ctl }: { ctl: SubagentController }) {
  const parent = ctl.parent.value;
  return (
    <div class="subagent-footer">
      <div class="subagent-footer-in">
        <Icon name="eye" />
        <span class="subagent-footer-text">{footerText(ctl.parentBusy.value)}</span>
        {parent && (
          <Button kind="secondary" compact icon="arrow.turn.left.up" onClick={() => select({ server: ctl.server, session: ctl.session })}>
            {tr('Back to Parent Session')}
          </Button>
        )}
      </div>
    </div>
  );
}
