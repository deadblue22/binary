// The session's toolbar (SessionDetailView.swift): the window title is the
// session's title, the subtitle "Provider · project · server". The title
// opens the session menu (the Swift toolbarTitleMenu: a native menu under
// the title here); the toolbar has the offline icon and the inspector toggle.

import { useEffect } from 'preact/hooks';
import { tr } from '../../shared/i18n.ts';
import type { SessionController } from '../state/session.ts';
import { servers } from '../state/servers.ts';
import { select } from '../state/navigation.ts';
import { appearance, setAppearance } from '../state/appearance.ts';
import { registerAction, runAction, withShortcut } from '../state/actions.ts';
import { bridge, hasBridge } from '../ui/bridge.ts';
import { serverHelp } from '../inspector/model.ts';
import { tildePath } from '../ui/format.ts';
import { confirm, Icon, IconButton, prompt, showMenu, type MenuItemSpec } from '../ui/kit.ts';
import { agentName, holdWorking, nativeId, provider, resumeCommand } from '../composer/format.ts';

export function copyText(text: string): void {
  if (hasBridge()) void bridge().copyText(text);
}

/** Continue in a fork, after the confirmation with the folder it shares. */
export async function confirmFork(ctl: SessionController): Promise<void> {
  const ok = await confirm({
    message: tr('Continue in a fork?'),
    detail: tr('The copy shares this working directory. Avoid simultaneous edits.') + '\n' + (ctl.summary.peek()?.cwd ?? ''),
    confirm: tr('Continue in a fork'),
  });
  if (ok) await ctl.openFork((session) => select({ server: ctl.server, session }));
}

export async function renameSession(ctl: SessionController): Promise<void> {
  const title = await prompt({ title: tr('Rename Session'), value: ctl.summary.peek()?.title ?? '', placeholder: tr('Title'), confirm: tr('Save'), valid: () => true });
  if (title !== null) await ctl.update({ title });
}

/** The title menu's items. */
export function sessionMenu(ctl: SessionController): MenuItemSpec[] {
  const s = ctl.summary.peek();
  const items: MenuItemSpec[] = [];
  if (ctl.canFork()) items.push({ id: 'fork', label: tr('Continue in a fork') });
  items.push({ id: 'rename', label: tr('Rename…') }, { id: 'copyId', label: tr('Copy Session ID') }, { id: 'copyResume', label: tr('Copy Resume Command') });
  if (s) items.push({ id: 'copyCwd', label: tr('Copy Working Directory') });
  if (holdWorking(s?.external)) items.push({ type: 'separator' }, { id: 'takeover', label: tr('Take Over and Interrupt') });
  items.push({ type: 'separator' }, { id: 'stop', label: tr('Stop Process'), enabled: !!s?.live });
  return items;
}

export function runSessionMenu(ctl: SessionController, id: string | null): void {
  const s = ctl.summary.peek();
  switch (id) {
    case 'fork': void confirmFork(ctl); break;
    case 'rename': void renameSession(ctl); break;
    case 'copyId': copyText(s ? nativeId(s) : ctl.id); break;
    case 'copyResume': if (s) copyText(resumeCommand(s)); break;
    case 'copyCwd': if (s) copyText(s.cwd); break;
    case 'takeover': void ctl.takeover(); break;
    case 'stop': void ctl.stop(); break;
  }
}

/** Shows or hides the inspector: the sessionInfo action when registered, else the setting itself. */
export function toggleInspector(): void {
  if (!runAction('sessionInfo')) setAppearance({ inspector: !appearance.peek().inspector });
}

export function SessionHeader({ ctl }: { ctl: SessionController }) {
  const s = ctl.summary.value;
  const server = servers.value.find((x) => x.view.id === ctl.server);
  const serverName = server ? server.view.name || server.info?.name || server.view.url : '';
  const subtitle = s ? [agentName(provider(s)), s.project || tildePath(s.cwd, server?.info?.home), serverName].join(' · ') : serverName;
  const title = s?.title || tr('Session');

  useEffect(() => {
    document.title = title;
  }, [title]);
  useEffect(() => () => void (document.title = 'Binary'), []);
  // Rename… from elsewhere (a menu): the same prompt.
  useEffect(() => registerAction('renameSession', { run: () => void renameSession(ctl) }), [ctl]);

  const inspector = appearance.value.inspector;
  const offline = !ctl.connected.value && ctl.loaded.value;
  return (
    <header class="toolbar drag">
      <div class="heading">
        <button type="button" class="title-btn no-drag" title={s?.title} aria-haspopup="menu"
          onClick={async (e) => runSessionMenu(ctl, await showMenu(sessionMenu(ctl), e.currentTarget))}>
          <span class="title">{title}</span>
          <Icon name="chevron.down" class="title-chev" />
        </button>
        <div class="sub" title={server ? subtitle + '\n' + serverHelp(server.view.url, server.info) : subtitle}>{subtitle}</div>
      </div>
      {offline && (
        <span class="link-lost" role="img" title={tr('Lost the live connection to the server; reconnecting')} aria-label={tr('Lost the live connection to the server; reconnecting')} />
      )}
      <IconButton icon="sidebar.trailing" class="no-drag inspector-toggle" active={inspector}
        help={withShortcut(inspector ? tr('Hide session info') : tr('Show session info'), 'sessionInfo')} aria-label={tr('Session Info')} onClick={toggleInspector} />
    </header>
  );
}
