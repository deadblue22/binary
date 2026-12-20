// Sheets: modal panels inside the window (SwiftUI `.sheet`), and the text
// prompt (SwiftUI `.alert` with a text field). Esc cancels; ↩ (and ⌘↩)
// runs the default action; Tab stays inside; focus goes back where it was.
//
//   <Sheet open={open} onCancel={close} onDefault={save} title={tr('Edit Project')} width={460}>
//     …fields…
//     <SheetButtons><Button onClick={close}>{tr('Cancel')}</Button><Button kind="primary" onClick={save}>{tr('Save')}</Button></SheetButtons>
//   </Sheet>
//
//   const name = await prompt({ title: tr('Rename Session'), value: s.title, confirm: tr('Rename') });  // null when cancelled

import { createPortal, render, type ComponentChildren, type CSSProperties } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { tr } from '../../shared/i18n.ts';
import { focusFirst, pushLayer } from './layers.ts';
import { Button, cx, TextField } from './controls.tsx';

export interface SheetProps {
  open: boolean;
  /** Esc, and a click on the dimmed window around it when `dismissOnBackdrop`. */
  onCancel: () => void;
  /** ↩ / ⌘↩: the default button's action. */
  onDefault?: () => void;
  /** Only ⌘↩ runs `onDefault`, not plain ↩. */
  commandEnterOnly?: boolean;
  title?: ComponentChildren;
  /** px (default 420). */
  width?: number;
  children: ComponentChildren;
  class?: string;
  dismissOnBackdrop?: boolean;
}

export function Sheet(p: SheetProps) {
  if (!p.open) return null;
  return createPortal(<SheetBody {...p} />, document.body);
}

function SheetBody({ onCancel, onDefault, commandEnterOnly, title, width = 420, children, class: c, dismissOnBackdrop }: SheetProps) {
  const ref = useRef<HTMLDivElement>(null);
  const handlers = useRef({ onCancel, onDefault });
  handlers.current = { onCancel, onDefault };
  useLayoutEffect(() => {
    const el = ref.current!;
    const pop = pushLayer({
      root: el,
      trap: true,
      onEscape: () => handlers.current.onCancel(),
      onDefault: () => handlers.current.onDefault?.(),
      commandEnterOnly,
    });
    focusFirst(el);
    return pop;
  }, []);
  return (
    <div class="k-sheet-backdrop" onPointerDown={(e) => dismissOnBackdrop && e.target === e.currentTarget && onCancel()}>
      <div ref={ref} class={cx('k-sheet continuous', c)} role="dialog" aria-modal="true" style={{ width: width + 'px' } as CSSProperties}>
        {title && <div class="k-sheet-title">{title}</div>}
        {children}
      </div>
    </div>
  );
}

/** The button row at the bottom of a sheet: right-aligned, the default (primary) button last. */
export function SheetButtons({ children, leading }: { children: ComponentChildren; leading?: ComponentChildren }) {
  return (
    <div class="k-sheet-buttons">
      {leading && <div class="k-sheet-leading">{leading}</div>}
      {children}
    </div>
  );
}

export interface PromptOptions {
  title: string;
  message?: string;
  /** Initial text. */
  value?: string;
  placeholder?: string;
  /** The confirming button's title (default "OK"). */
  confirm?: string;
  cancel?: string;
  secure?: boolean;
  /** Whether the text can be confirmed (default: not empty after trimming). */
  valid?: (text: string) => boolean;
}

/** An alert with a text field; resolves to the text (untrimmed), or null when cancelled. */
export function prompt(o: PromptOptions): Promise<string | null> {
  return new Promise((resolve) => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const done = (v: string | null) => {
      render(null, host);
      host.remove();
      resolve(v);
    };
    render(<TextPrompt {...o} onDone={done} />, host);
  });
}

/** The prompt as a component, for views that keep it in their tree. */
export function TextPrompt({ title, message, value = '', placeholder, confirm, cancel, secure, valid, onDone }: PromptOptions & { onDone: (v: string | null) => void }) {
  const [text, setText] = useState(value);
  const field = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => field.current?.select(), []);
  const ok = valid ? valid(text) : !!text.trim();
  return (
    <Sheet open onCancel={() => onDone(null)} onDefault={() => ok && onDone(text)} width={300} class="k-alert">
      <div class="k-alert-title">{title}</div>
      {message && <div class="k-alert-message">{message}</div>}
      <TextField ref={field} value={text} onValue={setText} placeholder={placeholder} secure={secure} data-autofocus />
      <div class="k-alert-buttons">
        <Button onClick={() => onDone(null)}>{cancel ?? tr('Cancel')}</Button>
        <Button kind="primary" disabled={!ok} onClick={() => onDone(text)}>{confirm ?? tr('OK')}</Button>
      </div>
    </Sheet>
  );
}
