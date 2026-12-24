// The detail column: header, transcript, permission cards and the bottom
// bar (the composer, or the bar that replaces it) for the selected session.
// The Transcript instance lives as long as the window; each selection gets a
// SessionController that feeds it. Files dropped anywhere on the view attach
// to the message (a dashed overlay says so while they are dragged over it).

import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { effect, untracked } from '@preact/signals';
import { tr } from '../../shared/i18n.ts';
import { draft, jump, selection } from '../state/navigation.ts';
import { isViewOnly, servers, summaryOf } from '../state/servers.ts';
import { SessionController } from '../state/session.ts';
import { TranscriptPane } from '../transcript/pane.ts';
import type { Transcript } from '../transcript/transcript.ts';
import { Button, Icon, IconTile, NoticeBar } from '../ui/kit.ts';
import { runAction, actionEnabled, shortcutLabel } from '../state/actions.ts';
import { bridge, hasBridge } from '../ui/bridge.ts';
import { PermissionCards } from '../composer/permission-card.tsx';
import { sessionAttachments } from '../composer/composer.tsx';
import type { Attachments } from '../composer/attach-state.ts';
import { canStart, provider } from '../composer/format.ts';
import { SessionHeader } from './header.tsx';
import { BottomBar, bottomKind } from './bars.tsx';
import { NewSessionView, takeFirstMessage } from '../new-session/new-session.tsx';
import { SidebarProjectEditor } from '../new-session/sidebar-provider.tsx';
import { SubagentController } from '../inspector/subagent-controller.ts';
import { shownSubagent, SubagentFooter, SubagentHeader, SubagentNotice } from '../inspector/subagent-view.tsx';
import { installTranscriptHooks } from '../inspector/install.ts';
import { openSession } from '../state/open-session.ts';
import { installLinkHook } from '../transcript/tools/links.ts';
import { installSubagentHooks } from '../transcript/tools/subagents.ts';

/** The open session (tests and other views read it). */
export let current: SessionController | null = null;
export let transcript: Transcript | null = null;
export let pane: TranscriptPane | null = null;

export function SessionView() {
  const host = useRef<HTMLDivElement>(null);
  const [ctl, setCtl] = useState<SessionController | null>(null);
  const [sub, setSub] = useState<SubagentController | null>(null);

  useEffect(() => {
    const p = new TranscriptPane(host.current!);
    pane = p;
    const tr0 = p.transcript;
    transcript = tr0;
    installTranscriptHooks(tr0);
    // Links open the file preview or the system's apps; in a subagent's conversation they resolve against its session.
    installLinkHook(tr0, () => {
      const r = selection.peek();
      return r ? { server: r.server, session: r.session, cwd: summaryOf(r.server, r.session)?.cwd } : null;
    });
    // Task / Agent cards open their subagent (state/subagents.ts lists them).
    const stopSubagents = installSubagentHooks(tr0, () => {
      const r = selection.value;
      return r ? { server: r.server, session: r.session } : null;
    });
    // A new controller per selection: a subagent's (read-only, polled) or a session's.
    let prev: SessionController | null = null;
    let prevSub: SubagentController | null = null;
    const stop = effect(() => {
      const ref = selection.value;
      // Only the selection drives this effect, not what the controller reads.
      untracked(() => {
      prev?.close();
      prev = null;
      prevSub?.close();
      prevSub = null;
      if (!ref) {
        p.setSource(null);
        tr0.clear();
        current = null;
        openSession.value = null;
        shownSubagent.value = null;
        setCtl(null);
        setSub(null);
        return;
      }
      const home = servers.peek().find((s) => s.view.id === ref.server)?.info?.home;
      if (ref.agent) {
        const a = new SubagentController({ server: ref.server, session: ref.session, agent: ref.agent }, tr0, { home });
        p.setSource(a.source, ref);
        prevSub = a;
        current = null;
        openSession.value = null;
        shownSubagent.value = a;
        setCtl(null);
        setSub(a);
        a.start();
        return;
      }
      const c = new SessionController(ref.server, ref.session, tr0, { home });
      const first = takeFirstMessage(ref);
      if (first) c.showOutgoing(first);
      p.setSource(c.source, ref);
      prev = c;
      current = c;
      openSession.value = c;
      shownSubagent.value = null;
      setSub(null);
      setCtl(c);
      void c.open();
      });
    });
    // Jump to a message (nav.jump: a search snippet): once its session is shown and
    // loaded, find the row (loading older pages), center it, flash it; then clear the request.
    let jumping = 0;
    const stopJump = effect(() => {
      const j = jump.value;
      const ref = selection.value;
      if (!j || !ref || j.serial === jumping || ref.server !== j.ref.server || ref.session !== j.ref.session) return;
      jumping = j.serial;
      untracked(() => {
        const c = current;
        const alive = () => current === c && jump.peek() === j;
        void (async () => {
          for (let i = 0; i < 300 && alive() && !c?.loaded.peek(); i++) await new Promise((r) => setTimeout(r, 50));
          if (alive()) await tr0.jump(j.uuid, { isCurrent: alive });
        })().finally(() => {
          if (jump.peek() === j) jump.value = null;
        });
      });
    });
    return () => {
      stop();
      stopJump();
      stopSubagents();
      prev?.close();
      prevSub?.close();
      p.destroy();
    };
  }, []);

  const attachments = useMemo(() => (ctl ? sessionAttachments(ctl.server, ctl.id) : null), [ctl]);
  const drop = useDrop(ctl, attachments);
  const loading = ctl ? !ctl.loaded.value && !ctl.outgoing.value.length : !!sub && !sub.loaded.value;

  return (
    <main class="detail" {...drop.handlers}>
      {ctl ? <SessionHeader ctl={ctl} /> : sub ? <SubagentHeader ctl={sub} /> : <div class="toolbar drag" />}
      {/* Keyed: the transcript lives in this element, and an unkeyed diff reused it for the header's placeholder when a session gave way to the new-session screen (the transcript was left detached, empty for every later session). */}
      <div key="transcript-pane" class={'transcript-pane' + (!ctl && !sub ? ' invisible' : loading ? ' is-loading' : '')} ref={host} />
      {loading ? <LoadingView /> : ctl && <SavedCopyHint ctl={ctl} />}
      {/* What the column shows, first match: a new session being set up (a fresh screen for each draft), a subagent, a session, Welcome, nothing selected. */}
      {!ctl && !sub && draft.value && <NewSessionView key={draft.value.serial} draft={draft.value} />}
      {!ctl && !sub && !draft.value && <EmptyDetail />}
      <SidebarProjectEditor />
      {sub && <SubagentNotice ctl={sub} />}
      {sub && <SubagentFooter ctl={sub} />}
      {ctl && <Notice ctl={ctl} />}
      {ctl && <PermissionCards ctl={ctl} />}
      {ctl && attachments && <BottomBar ctl={ctl} attachments={attachments} />}
      {drop.over && (
        <div class="drop-overlay continuous">
          <span><Icon name="doc.on.doc" />{tr('Drop files to attach')}</span>
        </div>
      )}
    </main>
  );
}

/** Drops on the whole view go to the composer's attachments (when the composer is the bottom bar). */
function useDrop(ctl: SessionController | null, attachments: Attachments | null) {
  const [over, setOver] = useState(false);
  const depth = useRef(0);
  const target = useRef({ ctl, attachments });
  target.current = { ctl, attachments };
  const accepts = (e: DragEvent) => {
    const { ctl: c, attachments: a } = target.current;
    if (!c || !a || !e.dataTransfer) return false;
    const s = c.summary.peek();
    const info = servers.peek().find((x) => x.view.id === c.server)?.info;
    if (bottomKind(!!s && isViewOnly(c.server, s), canStart(info, provider(s)), s) !== 'composer') return false;
    const types = [...e.dataTransfer.types];
    return types.includes('Files') || [...e.dataTransfer.items].some((i) => i.kind === 'file');
  };
  useEffect(() => {
    depth.current = 0;
    setOver(false);
  }, [ctl]);
  return {
    over,
    handlers: {
      onDragEnter: (e: DragEvent) => {
        if (!accepts(e)) return;
        e.preventDefault();
        depth.current++;
        setOver(true);
      },
      onDragOver: (e: DragEvent) => {
        if (!accepts(e)) return;
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
      },
      onDragLeave: () => {
        depth.current = Math.max(0, depth.current - 1);
        if (!depth.current) setOver(false);
      },
      onDrop: (e: DragEvent) => {
        depth.current = 0;
        setOver(false);
        if (!accepts(e)) return;
        e.preventDefault();
        void target.current.attachments!.drop(e.dataTransfer!);
      },
    },
  };
}

function LoadingView() {
  return (
    <div class="loading-view" role="status">
      <span class="shimmer">{tr('Loading…')}</span>
    </div>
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
      {offline ? <><span class="ic-offline" />{tr('Offline · saved copy')}</> : <span class="shimmer">{tr('Updating…')}</span>}
    </div>
  );
}
