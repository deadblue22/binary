// An open session's composer (Views/ComposerView.swift): the banner above
// the box, queued messages, attachments, the message box with stop and
// "Fork and Continue Here", the controls bar and the step HUD. Sends with
// steer for Codex and Antigravity mid-turn; the box clears at once and the
// text comes back if the send fails. Registers the actions it owns:
// interrupt, lowerEffort, raiseEffort, previousModel, nextModel.

import { useEffect, useLayoutEffect, useMemo, useRef } from 'preact/hooks';
import { signal, useComputed, type ReadonlySignal } from '@preact/signals';
import { tr } from '../../shared/i18n.ts';
import type { QueuedSummary } from '../../shared/wire.ts';
import type { SessionController } from '../state/session.ts';
import { select } from '../state/navigation.ts';
import { openSession } from '../state/open-session.ts';
import { registerAction, withShortcut } from '../state/actions.ts';
import { setAppearance } from '../state/appearance.ts';
import { onFlush } from '../app/lifecycle.ts';
import { isBusy, status } from '../ui/status.ts';
import { exposeForTests } from '../ui/bridge.ts';
import { cx, Icon, IconButton, RoundButton, showMenu } from '../ui/kit.ts';
import { banner, holdOf, holdShortName, placeholder, provider, queuedPreview, sendHelp } from './format.ts';
import { hasThumbnail, toWire, type PendingAttachment } from './attachments.ts';
import { Attachments, setClipboardFiles } from './attach-state.ts';
import { ComposerBuffer, draftKey, drafts, flushDrafts } from './drafts.ts';
import { AttachmentStrip, keepKeyboard, MessageBox } from './input.tsx';
import { McpModel } from './slash-menu.tsx';
import { ControlsBar, type ControlsModel } from './controls.tsx';
import { StepHudView } from './effort.tsx';
import { StepHud } from './steps.ts';

// Drafts are written before the window closes or the app quits (the main process waits for each window).
onFlush(flushDrafts);

// For end-to-end tests: where a paste looks for Finder files, and the drafts as they would be saved (no secrets here).
if (__BINARY_TEST_BUILD__ && typeof window !== 'undefined') exposeForTests({ __binaryComposer: { setClipboardFiles, drafts: () => drafts.snapshot() } });

/** A queued message stays shown this long until the summary lists it (or it has been sent). */
export const JUST_QUEUED_MS = 5000;

/** The attachments of an open session, kept per session for this run of the app. */
export function sessionAttachments(server: string, session: string): Attachments {
  const key = draftKey(server, session);
  return new Attachments(drafts.images(key), (list) => drafts.setImages(key, list));
}

export function Composer({ ctl, attachments }: { ctl: SessionController; attachments: Attachments }) {
  const key = draftKey(ctl.server, ctl.id);
  const st = useMemo(() => ({
    buffer: new ComposerBuffer(),
    sending: signal(false),
    mcp: signal<McpModel | null>(null),
    justQueued: signal<QueuedSummary[]>([]),
    hud: new StepHud(),
    /** Messages queued from here: the full text and attachments, for Edit. */
    local: new Map<string, { text: string; files: PendingAttachment[] }>(),
  }), [ctl]);
  const field = useRef<HTMLTextAreaElement>(null);
  const canSend = useComputed(() => (st.buffer.hasVisibleText.value || attachments.list.value.length > 0) && !st.sending.value);

  // Unsent text survives switching sessions and restarts.
  useLayoutEffect(() => {
    let live = true;
    const b = st.buffer;
    const restore = () => {
      if (!live) return;
      const saved = drafts.text(key);
      if (saved && b.isEmpty.peek()) b.replace(saved);
      b.track(drafts, (t) => drafts.setText(key, t));
    };
    // The new-session box was already editable. Hand off its draft and focus
    // before paint so typing can continue through the change of session id.
    if (ctl.outgoing.peek().length) {
      restore();
      if (document.activeElement === document.body) field.current?.focus({ preventScroll: true });
    } else void drafts.load().then(restore);
    return () => {
      live = false;
      b.untrack();
    };
  }, [st]);

  // The actions this view owns; the shortcuts package binds their keys.
  useEffect(() => {
    const offs = [
      registerAction('interrupt', { run: () => void ctl.interrupt(), enabled: () => { const s = ctl.summary.value; return !!s && isBusy(status(s)); } }),
      registerAction('lowerEffort', { run: () => stepEffort(-1), enabled: () => ctl.effortLevels.value.length > 0 }),
      registerAction('raiseEffort', { run: () => stepEffort(1), enabled: () => ctl.effortLevels.value.length > 0 }),
      registerAction('previousModel', { run: () => stepModel(-1) }),
      registerAction('nextModel', { run: () => stepModel(1) }),
    ];
    return () => offs.forEach((f) => f());
  }, [st]);
  const stepEffort = (d: number) => {
    const level = ctl.steps.stepEffort(d);
    if (level !== undefined) st.hud.show({ effort: level });
  };
  const stepModel = (d: number) => {
    const m = ctl.steps.stepModel(d);
    if (m !== undefined) st.hud.show({ model: m });
  };

  // Switching sessions closes the MCP list.
  useEffect(() => () => void (st.mcp.value = null), [st]);

  const s = ctl.summary.value;
  const busy = !!s && isBusy(status(s));
  const hold = holdOf(s);

  const submit = (fork = false) => {
    const msg = st.buffer.text.trim();
    const files = attachments.list.peek();
    if (!s?.agent && msg === '/mcp' && !files.length && !fork) {
      // Binary runs /mcp itself: the session's MCP servers, above the box.
      st.buffer.replace('');
      st.mcp.value = new McpModel(() => ctl.mcpServers(), (n) => ctl.reconnectMcp(n));
      return;
    }
    if ((!msg && !files.length) || st.sending.peek()) return;
    st.sending.value = true;
    const cur = ctl.summary.peek();
    // Codex and Antigravity take a message sent mid-turn into that turn.
    const steer = !!cur?.agent && status(cur) === 'running';
    st.buffer.replace('');
    attachments.clear();
    const wires = files.map(toWire);
    void (async () => {
      try {
        if (fork) {
          const copy = await ctl.fork(msg, wires);
          if (!copy) restore(msg, files);
          else if (openSession.peek() === ctl) select({ server: ctl.server, session: copy.id });
          return;
        }
        const r = await ctl.send(msg, {
          images: wires, steer,
          previews: files.filter(hasThumbnail),
          fileNames: files.filter((f) => f.name !== undefined).map((f) => f.name!),
        });
        if (!r.ok) restore(msg, files);
        else if (r.queued && openSession.peek() === ctl) {
          st.local.set(r.queued, { text: msg, files });
          showQueued({ id: r.queued, text: msg.slice(0, 200), images: files.length, at: new Date().toISOString() });
        }
      } finally {
        st.sending.value = false;
      }
    })();
  };
  const restore = (msg: string, files: PendingAttachment[]) => {
    // A detached buffer no longer saves drafts. Restore to the original
    // session's key and preserve edits made while the request was pending.
    if (openSession.peek() !== ctl) {
      st.buffer.flush();
      drafts.setText(key, [msg, drafts.text(key)].filter(Boolean).join('\n'));
      drafts.setImages(key, [...files, ...drafts.images(key)]);
      return;
    }
    st.buffer.replace([msg, st.buffer.text].filter(Boolean).join('\n'));
    attachments.set([...files, ...attachments.list.peek()]);
  };
  const showQueued = (q: QueuedSummary) => {
    st.justQueued.value = [...st.justQueued.peek(), q];
    setTimeout(() => (st.justQueued.value = st.justQueued.peek().filter((x) => x.id !== q.id)), JUST_QUEUED_MS);
  };
  const cancel = async (q: QueuedSummary) => {
    if (await ctl.cancelQueued(q.id)) st.justQueued.value = st.justQueued.peek().filter((x) => x.id !== q.id);
    st.local.delete(q.id);
  };
  const edit = async (q: QueuedSummary) => {
    const d = st.local.get(q.id);
    if (!d || !(await ctl.cancelQueued(q.id))) return;
    st.justQueued.value = st.justQueued.peek().filter((x) => x.id !== q.id);
    st.local.delete(q.id);
    st.buffer.replace(d.text);
    attachments.set(d.files);
    field.current?.focus({ preventScroll: true });
  };

  // The server's list, plus ones it hasn't reported yet.
  const server = s?.queued ?? [];
  const queued = [...server, ...st.justQueued.value.filter((q) => !server.some((x) => x.id === q.id))];
  const b = banner(s);

  const model: ControlsModel = {
    agent: provider(s),
    info: ctl.info.value,
    summary: s,
    mode: s?.permissionMode ?? '',
    setMode: (permissionMode) => void ctl.update({ permissionMode }),
    lastModel: s?.lastModel,
    setModel: (m) => void ctl.update({ model: m }),
    fastMode: !!s?.fastMode,
    setFastMode: fastMode => void ctl.update({ fastMode }),
    steps: ctl.steps,
    levels: ctl.effortLevels.value,
    live: !!s?.live,
    // The info panel's Process card says what's running.
    onStatus: () => setAppearance({ inspector: true }),
  };

  return (
    <div class="composer" onMouseDown={keepKeyboard(field)}>
      {b && (
        <div class={cx('composer-banner', b.kind)}>
          <Icon name={b.kind === 'hold' ? b.icon : b.kind === 'external' ? 'exclamationmark.triangle' : 'xmark.octagon'} />
          <span>{b.text}</span>
        </div>
      )}
      {queued.map((q) => (
        <QueuedChip key={q.id} q={q} holder={hold ? holdShortName(hold) : undefined} onEdit={st.local.has(q.id) ? () => void edit(q) : undefined} onCancel={() => void cancel(q)} />
      ))}
      <AttachmentStrip attachments={attachments} />
      <MessageBox
        buffer={st.buffer}
        attachments={attachments}
        placeholder={placeholder(s)}
        sendHelp={sendHelp(s)}
        canSend={canSend}
        onSubmit={() => submit(false)}
        slash={{ key: `${ctl.server} ${ctl.id}`, load: () => ctl.commands(), inSession: true }}
        mcp={st.mcp}
        onMcp={() => (st.mcp.value = new McpModel(() => ctl.mcpServers(), (n) => ctl.reconnectMcp(n)))}
        focusKey={ctl}
        fieldRef={field}
        trailing={
          <>
            {busy && (
              <RoundButton kind="stop" icon="stop.fill" class="round stop" help={withShortcut(tr('Interrupt this turn'), 'interrupt')} aria-label={tr('Interrupt')} onClick={() => void ctl.interrupt()} />
            )}
            {hold && <ForkMenu enabled={canSend} onFork={() => submit(true)} />}
          </>
        }
      />
      <ControlsBar m={model} />
      <StepHudView hud={st.hud} levels={ctl.effortLevels.value} info={ctl.info.value} lastModel={s?.lastModel} />
    </div>
  );
}

/** Also open elsewhere: a fork continues here and leaves the original to that program. */
function ForkMenu({ enabled, onFork }: { enabled: ReadonlySignal<boolean>; onFork: () => void }) {
  return (
    <button type="button" class="fork-menu" disabled={!enabled.value} title={tr('More ways to send')} aria-label={tr('More ways to send')} aria-haspopup="menu"
      onClick={async (e) => {
        const id = await showMenu([{ id: 'fork', label: tr('Fork and Continue Here') }], e.currentTarget);
        if (id === 'fork') onFork();
      }}>
      <Icon name="chevron.down" />
    </button>
  );
}

/** A message waiting for the turn (here or in another program) to end. */
function QueuedChip({ q, holder, onEdit, onCancel }: { q: QueuedSummary; holder?: string; onEdit?: () => void; onCancel: () => void }) {
  return (
    <div class="queued-chip continuous">
      <Icon name="clock" class="queued-clock" />
      <span class="queued-text">
        <span class="queued-wait">{holder ? tr('Waiting for {0} to finish', holder) : tr('Waiting for the turn to finish')}</span>
        {' · ' + queuedPreview(q)}
      </span>
      {onEdit && <IconButton icon="pencil" size={20} iconSize={11} help={tr('Edit: take it back into the message box')} onClick={onEdit} />}
      <IconButton icon="xmark" size={20} iconSize={11} help={tr("Don't send")} onClick={onCancel} />
    </div>
  );
}

