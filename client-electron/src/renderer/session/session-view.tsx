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
import { isBusy, shownState, stateLabel, status } from '../ui/status.ts';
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
    const idle = (d: IdleDeadline) => {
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
      {!ctl && <div class="placeholder">{tr('Select a session')}</div>}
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
        {s && (st !== 'idle' || s.live) && <span class={`ind dot dot-${st === 'starting' ? 'running' : st === 'idle' ? 'live' : st}`} />}
        {s && (busy ? (s.activity || stateLabel(st)) : stateLabel(st))}
      </div>
      {s?.live && (
        <button class="secondary no-drag" title={tr('Stop the process (the session stays)')} onClick={() => void ctl.stop()}>
          {tr('Stop Process')}
        </button>
      )}
    </header>
  );
}

function Notice({ ctl }: { ctl: SessionController }) {
  const text = ctl.notice.value;
  if (!text) return null;
  return (
    <div class="notice" role="status">
      <span>{text}</span>
      <button class="mini" onClick={() => (ctl.notice.value = null)}>×</button>
    </div>
  );
}

/** Over a transcript shown from the local cache until the server answers (Swift SavedCopyHint). */
function SavedCopyHint({ ctl }: { ctl: SessionController }) {
  if (!ctl.refreshing.value) return null;
  const offline = servers.value.find((x) => x.view.id === ctl.server)?.status.kind !== 'online';
  return (
    <div class="saved-copy" role="status">
      <span class={offline ? 'ic-offline' : 'spinner'} />
      {offline ? tr('Offline · saved copy') : tr('Updating…')}
    </div>
  );
}
