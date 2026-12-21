// The message box (Views/MessageInput.swift and the box of ComposerView):
// the "+" button, the text field, trailing buttons and send; the slash
// command popup (or the MCP list) above it; the attachment strip. Shared by
// an open session's composer and the new-session screen, which give it a
// buffer, attachments, a placeholder and what ↩ does.
//
// The field is a plain <textarea> that holds the text (uncontrolled);
// typing re-renders nothing here unless what a view draws changes (empty or
// not, sendable, the slash command). It grows from 1 to 12 lines with
// `field-sizing: content` (no measuring per keystroke) and then scrolls,
// keeping the caret in view. ↩ and keypad Enter send; ⇧↩ and ⌥↩ insert a
// line break; while an input method composes, ↩ confirms its candidate and
// never sends.

import type { ComponentChildren, Ref } from 'preact';
import { useEffect, useLayoutEffect, useMemo, useRef } from 'preact/hooks';
import { signal, useComputed, useSignal, type ReadonlySignal, type Signal } from '@preact/signals';
import { tr } from '../../shared/i18n.ts';
import type { SlashCommand } from '../../shared/wire.ts';
import { cx, Icon, IconButton, RoundButton } from '../ui/kit.ts';
import type { ComposerBuffer } from './drafts.ts';
import type { Attachments } from './attach-state.ts';
import { acceptCommand, matchCommands, MCP_POLL, mcpSettling, slashKey, SlashSuggestions, type SlashAction } from './slash.ts';
import { McpMenu, McpModel, SlashMenu } from './slash-menu.tsx';
import { fileSize } from './format.ts';
import { MAX_PER_MESSAGE } from './attachments.ts';
import { listBreak, listHint } from './list-break.ts';

/** Focus is taken this long after the box appears (sessions only passed through don't pay for it). */
export const FOCUS_DELAY = 250;

/**
 * A mousedown handler that leaves the keyboard in `field` when a button
 * around it is clicked (send, stop, attach, the controls below), as the
 * Swift composer's keepsKeyboard does: a clicked button would take focus,
 * and send's goes nowhere once the button is disabled.
 */
export function keepKeyboard(field: { current: HTMLTextAreaElement | null }) {
  return (e: MouseEvent) => {
    if (field.current && document.activeElement === field.current && (e.target as Element).closest?.('button')) e.preventDefault();
  };
}

export interface SlashSource {
  /** Changes when the session or folder changes (the list is read again). */
  key: string;
  load: () => Promise<SlashCommand[] | null>;
  /** A session (not the new-session screen): /mcp opens the MCP list. */
  inSession: boolean;
}

export interface MessageBoxProps {
  buffer: ComposerBuffer;
  attachments: Attachments;
  placeholder: string;
  sendHelp: string;
  /** Something can be sent now (text or an attachment, no send in flight). */
  canSend: ReadonlySignal<boolean>;
  onSubmit: () => void;
  slash?: SlashSource;
  /** The MCP list, while open (sessions). */
  mcp?: Signal<McpModel | null>;
  /** /mcp was picked: open the MCP list. */
  onMcp?: () => void;
  /** Buttons between the field and send (stop, the fork menu). */
  trailing?: ComponentChildren;
  /** Focus moves to the field FOCUS_DELAY (or `focusDelay`) ms after this changes. */
  focusKey?: unknown;
  focusDelay?: number;
  fieldRef?: Ref<HTMLTextAreaElement>;
  /** Shows as focused (tests, and the box's look). */
  focused?: Signal<boolean>;
}

interface ListPreview {
  before: string;
  next: string;
  last: boolean;
}

export function MessageBox(p: MessageBoxProps) {
  const field = useRef<HTMLTextAreaElement>(null);
  const ownFocus = useSignal(false);
  const focused = p.focused ?? ownFocus;
  const composing = useSignal(false);
  const hint = useSignal<ListPreview | null>(null);
  const props = useRef(p);
  props.current = p;
  const slash = useMemo(() => ({ s: new SlashSuggestions(), selected: signal(0), dismissed: signal<string | null>(null) }), []);

  useLayoutEffect(() => {
    const el = field.current!;
    p.buffer.attach(el);
    if (typeof p.fieldRef === 'function') p.fieldRef(el);
    else if (p.fieldRef) p.fieldRef.current = el;
    return () => p.buffer.detach(el);
  }, [p.buffer]);

  useLayoutEffect(() => {
    const el = field.current!;
    const update = () => {
      const caret = el.selectionStart;
      const next = document.activeElement === el && !composing.peek() && caret === el.selectionEnd
        ? listHint(el.value, caret) : null;
      if (!next) hint.value = null;
      else {
        // On the last line only the marker needs measuring, even in a long draft.
        const last = caret === el.value.length;
        const before = el.value.slice(last ? el.value.lastIndexOf('\n', caret - 1) + 1 : 0, caret);
        if (hint.peek()?.before !== before || hint.peek()?.last !== last) hint.value = { before, next, last };
      }
    };
    const events = ['input', 'selectionchange', 'focus', 'blur', 'compositionstart', 'compositionend'];
    for (const event of events) el.addEventListener(event, update);
    update();
    return () => { for (const event of events) el.removeEventListener(event, update); };
  }, [p.buffer]);

  useEffect(() => {
    // Not from another text field (⌘F's find field, opened right after the session).
    const t = setTimeout(() => {
      const a = document.activeElement;
      if (a && a !== field.current && a.matches('input, textarea, select, [contenteditable=""], [contenteditable="true"]')) return;
      field.current?.focus({ preventScroll: true });
    }, p.focusDelay ?? FOCUS_DELAY);
    return () => clearTimeout(t);
  }, [p.focusKey]);

  // A new command name: the first row, and Esc's dismissal ends.
  useEffect(() => p.buffer.slashQuery.subscribe(() => {
    slash.selected.value = 0;
    slash.dismissed.value = null;
  }), [p.buffer]);

  const open = useComputed(() => focused.value && p.buffer.slashQuery.value !== null && slash.dismissed.value !== p.buffer.slashQuery.value && !!props.current.slash);
  const shown = useComputed(() => (open.value ? matchCommands(slash.s.commands.value, p.buffer.slashQuery.value ?? '') : []));

  useEffect(() => open.subscribe((o) => {
    const src = props.current.slash;
    if (o && src) void slash.s.load('', { session: src.key }, src.load);
  }), []);

  // The MCP list: read on opening, then every 2 s while a server is still connecting.
  const mcp = p.mcp?.value ?? null;
  useEffect(() => {
    if (!mcp) return;
    let live = true;
    let t: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      await mcp.load();
      if (!live) return;
      t = setTimeout(function again() {
        if (!live) return;
        if (mcpSettling(mcp.servers.peek())) void mcp.load().then(() => live && (t = setTimeout(again, MCP_POLL)));
        else t = setTimeout(again, MCP_POLL);
      }, MCP_POLL);
    };
    void poll();
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [mcp]);
  // Typing a message closes the list.
  useEffect(() => p.buffer.isEmpty.subscribe((empty) => {
    if (!empty && props.current.mcp?.peek()) props.current.mcp.value = null;
  }), [p.buffer]);

  const apply = (a: SlashAction) => {
    const pp = props.current;
    switch (a.type) {
      case 'dismiss': slash.dismissed.value = pp.buffer.slashQuery.peek(); break;
      case 'select': slash.selected.value = a.index; break;
      case 'replace': pp.buffer.replace(a.text); break;
      case 'openMcp': openMcp(); break;
      case 'closeMcp': if (pp.mcp) pp.mcp.value = null; break;
      case 'mcpSelect': if (pp.mcp?.peek()) pp.mcp.peek()!.selected.value = a.index; break;
      case 'mcpReconnect': {
        const m = pp.mcp?.peek();
        if (m) void m.reconnect(m.servers.peek()[a.index].name);
        break;
      }
    }
  };

  const openMcp = () => {
    const pp = props.current;
    pp.buffer.replace('');
    pp.onMcp?.();
  };

  const pick = (c: SlashCommand) => {
    const r = acceptCommand(c, !!props.current.slash?.inSession);
    if ('mcp' in r) openMcp();
    else props.current.buffer.replace(r.text);
    field.current?.focus({ preventScroll: true });
  };

  const onKeyDown = (e: KeyboardEvent) => {
    const pp = props.current;
    const ime = composing.peek() || e.isComposing || e.keyCode === 229;
    const m = pp.mcp?.peek();
    const action = slashKey(
      { key: e.key, shift: e.shiftKey, alt: e.altKey, meta: e.metaKey, ctrl: e.ctrlKey, composing: ime },
      {
        open: open.peek(), shown: shown.peek(), selected: slash.selected.peek(), query: pp.buffer.slashQuery.peek(), inSession: !!pp.slash?.inSession,
        mcp: m ? { servers: m.servers.peek(), selected: m.selected.peek(), boxEmpty: pp.buffer.isEmpty.peek() } : undefined,
      },
    );
    if (action.type !== 'none') {
      e.preventDefault();
      e.stopPropagation();
      apply(action);
      return;
    }
    if (e.key !== 'Enter' || ime || e.metaKey || e.ctrlKey) return;
    if (!e.shiftKey && !e.altKey) {
      e.preventDefault();
      pp.onSubmit();
      return;
    }
    const el = field.current!;
    const caret = el.selectionStart;
    if (caret !== el.selectionEnd) return;
    const edit = listBreak(el.value, caret);
    if (!edit) return;
    // Keep native undo, caret scrolling and the input event that updates the draft.
    if (edit.from !== caret) el.setSelectionRange(edit.from, caret);
    const applied = edit.insert ? document.execCommand('insertText', false, edit.insert) : document.execCommand('delete');
    if (applied) e.preventDefault();
    else el.setSelectionRange(caret, caret);
  };

  return (
    <div class="composer-box-wrap" onMouseDown={keepKeyboard(field)}>
      <PopupAnchor open={open} shown={shown} slash={slash} pick={pick} mcp={p.mcp} />
      <div class={cx('composer-box continuous', focused.value && 'focused')} onClick={(e) => {
        if ((e.target as HTMLElement).closest('button, textarea')) return;
        field.current?.focus({ preventScroll: true });
      }}>
        <IconButton icon="plus" size={26} iconSize={14} class="attach" help={tr('Attach files (or paste / drop them)')} aria-label={tr('Attach Files')} onClick={() => void p.attachments.pick()} />
        <div class="composer-field">
          <Placeholder buffer={p.buffer} composing={composing} text={p.placeholder} />
          <textarea
            ref={field}
            rows={1}
            spellcheck={false}
            aria-label={p.placeholder}
            onInput={() => props.current.buffer.changed()}
            onKeyDown={onKeyDown}
            onCompositionStart={() => (composing.value = true)}
            onCompositionEnd={() => (composing.value = false)}
            onFocus={() => (focused.value = true)}
            onBlur={() => {
              focused.value = false;
              composing.value = false;
            }}
            onPaste={(e) => {
              props.current.attachments.paste(e, field.current!);
            }}
          />
          {hint.value && <ListHint field={field} {...hint.value} />}
        </div>
        {p.trailing}
        <SendButton canSend={p.canSend} help={p.sendHelp} onSubmit={() => props.current.onSubmit()} />
      </div>
    </div>
  );
}

/** Mirror the text up to the caret only for an empty list item. The hint
 * follows wrapping and scrolling without changing the editable text. */
function ListHint({ field, before, next, last }: ListPreview & { field: { current: HTMLTextAreaElement | null } }) {
  const mirror = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = field.current!;
    const layer = mirror.current!;
    const sync = () => {
      const offset = last ? el.scrollHeight - el.clientHeight : 0;
      layer.style.transform = `translateY(${offset - el.scrollTop}px)`;
    };
    const resize = new ResizeObserver(() => {
      // Match the textarea's wrapping width, excluding its scrollbar.
      layer.style.width = el.clientWidth + 'px';
      sync();
    });
    resize.observe(el);
    sync();
    el.addEventListener('scroll', sync);
    return () => { resize.disconnect(); el.removeEventListener('scroll', sync); };
  }, [before, last]);
  return (
    <div class="composer-list-guide">
      <div ref={mirror} style={last ? { position: 'absolute', bottom: 0 } : undefined}>
        <span class="composer-list-prefix" aria-hidden="true">{before}</span>
        <span class="composer-list-hint" role="status">
          {/^[0-9]/.test(next) ? tr('Automatic numbering') : tr('Automatic bullets')}
          <Icon name="arrow.turn.down.right" size={12} />
          <b>{next}</b>
        </span>
      </div>
    </div>
  );
}

/** The placeholder, in the theme's faint color; hidden while an input method composes. */
function Placeholder({ buffer, composing, text }: { buffer: ComposerBuffer; composing: Signal<boolean>; text: string }) {
  if (!buffer.isEmpty.value || composing.value) return null;
  return <div class="composer-placeholder" aria-hidden="true">{text}</div>;
}

function SendButton({ canSend, help, onSubmit }: { canSend: ReadonlySignal<boolean>; help: string; onSubmit: () => void }) {
  return <RoundButton icon="arrow.up" class={cx('round send', canSend.value && 'ready')} help={help} aria-label={tr('Send')} disabled={!canSend.value} onClick={onSubmit} />;
}

function PopupAnchor({ open, shown, slash, pick, mcp }: {
  open: ReadonlySignal<boolean>;
  shown: ReadonlySignal<SlashCommand[]>;
  slash: { s: SlashSuggestions; selected: Signal<number> };
  pick: (c: SlashCommand) => void;
  mcp?: Signal<McpModel | null>;
}) {
  const m = mcp?.value;
  if (m) return <div class="composer-popup"><McpMenu model={m} close={() => (mcp!.value = null)} /></div>;
  if (!open.value || (!shown.value.length && !slash.s.loading.value)) return null;
  return (
    <div class="composer-popup">
      <SlashMenu commands={shown.value} selected={Math.min(slash.selected.value, Math.max(shown.value.length - 1, 0))} loading={slash.s.loading.value} pick={pick} />
    </div>
  );
}

/** Thumbnails of what is about to be sent, each with a remove button. */
export function AttachmentStrip({ attachments }: { attachments: Attachments }) {
  const list = attachments.list.value;
  const over = attachments.overLimit.value;
  if (!list.length && !over) return null;
  return (
    <>
      {!!list.length && (
        <div class="strip">
          {list.map((a) => (
            <div key={a.id} class={cx('strip-item continuous', !a.thumb && 'doc')} title={`${a.name ?? a.mediaType} · ${fileSize(a.size)}`}>
              {a.thumb ? <img src={a.thumb} alt="" draggable={false} /> : (
                <>
                  <Icon name={a.mediaType === 'application/pdf' ? 'doc.richtext' : 'doc.text'} size={20} />
                  <span class="strip-name">{a.name ?? ''}</span>
                </>
              )}
              <button type="button" class="strip-remove" title={tr('Remove')} aria-label={tr('Remove')} onClick={() => attachments.remove(a.id)}>
                <Icon name="xmark.circle.fill" size={15} />
              </button>
            </div>
          ))}
        </div>
      )}
      {over && <div class="strip-notice">{tr('Up to {0} files per message.', MAX_PER_MESSAGE)}</div>}
    </>
  );
}

