// The detail column: header, transcript, permission cards and composer for
// the selected session. The Transcript instance lives as long as the window;
// each selection gets a SessionController that feeds it.

import { useEffect, useRef, useState } from 'preact/hooks';
import { effect, untracked } from '@preact/signals';
import { tr } from '../../shared/i18n.ts';
import { selection } from '../state/navigation.ts';
import { servers } from '../state/servers.ts';
import { SessionController } from '../state/session.ts';
import { Transcript } from '../transcript/transcript.ts';
import { busyTasks, isBusy, shownState, stateLabel, status } from '../ui/status.ts';
import { Button, IconTile, NoticeBar, Spinner, StatusDot } from '../ui/kit.ts';
import { runAction, actionEnabled, shortcutLabel } from '../state/actions.ts';
import { bridge, hasBridge } from '../ui/bridge.ts';
import { tildePath } from '../ui/format.ts';
import { Composer } from '../composer/composer.tsx';
import { PermissionCards } from '../composer/permission-card.tsx';

/** The open session (tests and other views read it). */
export let current: SessionController | null = null;
export let transcript: Transcript | null = null;

export function SessionView() {
  const host = useRef<HTMLDivElement>(null);
  const [ctl, setCtl] = useState<SessionController | null>(null);

  useEffect(() => {
    const tr0 = new Transcript(host.current!);
    transcript = tr0;
    tr0.autoFrames();
    const onResize = () => tr0.markResized();
    window.addEventListener('resize', onResize);
    new ResizeObserver(onResize).observe(host.current!);
    let live = true;
    const idle = (d: IdleDeadline) => {
      if (!live) return;
      tr0.premeasure(d);
      requestIdleCallback(idle, { timeout: 1000 });
    };
    requestIdleCallback(idle);
    // A new controller per selection.
    let prev: SessionController | null = null;
    const stop = effect(() => {
      const ref = selection.value;
      // Only the selection drives this effect, not what the controller reads.
      untracked(() => {
      prev?.close();
      prev = null;
      if (!ref) {
        tr0.clear();
        current = null;
        setCtl(null);
        return;
      }
      const home = servers.peek().find((s) => s.view.id === ref.server)?.info?.home;
      const c = new SessionController(ref.server, ref.session, tr0, { home });
      prev = c;
      current = c;
      setCtl(c);
      void c.open();
      });
    });
    return () => {
      // The view is rebuilt on a language switch: this transcript stops for good.
      live = false;
      stop();
      prev?.close();
      window.removeEventListener('resize', onResize);
    };
  }, []);

  return (
    <main class="detail">
      {ctl ? <Header ctl={ctl} /> : <div class="toolbar drag" />}
      <div class={'transcript' + (ctl ? '' : ' invisible')} ref={host}>
        <div class="column" />
      </div>
      {ctl && <SavedCopyHint ctl={ctl} />}
      {!ctl && <EmptyDetail />}
      {ctl && <Notice ctl={ctl} />}
      {ctl && <PermissionCards ctl={ctl} />}
      {ctl && <Composer ctl={ctl} />}
    </main>
  );
}

function Header({ ctl }: { ctl: SessionController }) {
  const s = ctl.summary.value;
  const server = servers.value.find((x) => x.view.id === ctl.server);
  const st = s ? shownState(s) : 'idle';
  const busy = s ? isBusy(status(s)) : false;
  return (
    <header class="toolbar drag">
      <div class="heading">
        <div class="title" title={s?.title}>{s?.title ?? ''}</div>
        <div class="sub">
          {server && (server.view.name || server.info?.name)}
          {s?.cwd ? ' · ' + tildePath(s.cwd, server?.info?.home) : ''}
        </div>
      </div>
      {!ctl.connected.value && ctl.loaded.value && (
        <span class="link-lost" role="img" title={tr('Lost the live connection to the server; reconnecting')} aria-label={tr('Lost the live connection to the server; reconnecting')} />
      )}
      <div class={'state ' + st}>
        {s && (st !== 'idle' || s.live) && <StatusDot state={st} live={s.live} background={busyTasks(s).length > 0} />}
        {s && (busy ? (s.activity || stateLabel(st)) : stateLabel(st))}
      </div>
      {s?.live && (
        <Button compact class="no-drag" help={tr('Stop the process (the session stays)')} onClick={() => void ctl.stop()}>
          {tr('Stop Process')}
        </Button>
      )}
    </header>
  );
}

function Notice({ ctl }: { ctl: SessionController }) {
  const text = ctl.notice.value;
  if (!text) return null;
  return <NoticeBar text={text} onDismiss={() => (ctl.notice.value = null)} />;
}

/** Nothing selected (EmptyDetail), or no server yet (WelcomeView). */
function EmptyDetail() {
  if (!servers.value.length) return <Welcome />;
  const key = shortcutLabel('newSession');
  return (
    <div class="placeholder empty-detail">
      <IconTile icon="rectangle.stack" tint="focus" size={54} />
      <div class="empty-title">{tr('Select a Session')}</div>
      <div class="empty-text">
        {key ? tr('Pick a session on the left to follow it live, or press {0} to start a new one.', key) : tr('Pick a session on the left to follow it live, or start a new one.')}
      </div>
      <Button kind="primary" disabled={!actionEnabled('newSession').value} onClick={() => runAction('newSession')}>{tr('New Session')}</Button>
    </div>
  );
}

function Welcome() {
  return (
    <div class="placeholder welcome">
      <div class="welcome-body">
        <div class="welcome-title">{tr('Welcome to Binary')}</div>
        <div class="welcome-text">{tr('Binary manages Claude Code sessions on this Mac or on remote servers through binaryd.')}</div>
        <div class="welcome-step">{tr('1. Run the server on the machine you want to manage:')}</div>
        <pre class="welcome-mono continuous">{tr('binaryd serve\nbinaryd token   # shows the address and token')}</pre>
        <div class="welcome-step">{tr('2. A server on this Mac is found automatically; add remote servers in Settings.')}</div>
        <div class="welcome-buttons">
          <Button kind="primary" onClick={() => hasBridge() && void bridge().importLocalServer()}>{tr('Detect Local Server')}</Button>
          <Button onClick={() => hasBridge() && void bridge().openSettings('servers')}>{tr('Open Settings…')}</Button>
        </div>
      </div>
    </div>
  );
}

/** Over a transcript shown from the local cache until the server answers (Swift SavedCopyHint). */
function SavedCopyHint({ ctl }: { ctl: SessionController }) {
  if (!ctl.refreshing.value) return null;
  const offline = servers.value.find((x) => x.view.id === ctl.server)?.status.kind !== 'online';
  return (
    <div class="saved-copy" role="status">
      {offline ? <span class="ic-offline" /> : <Spinner mini />}
      {offline ? tr('Offline · saved copy') : tr('Updating…')}
    </div>
  );
}
