// Keyboard and focus for everything that sits above the window's content
// (sheets, prompts, popovers), done once: a stack of layers, the topmost of
// which gets Esc and the default-action key and keeps Tab inside itself.
// Components push a layer while they are shown (ui/sheet.tsx, ui/popover.tsx).

export interface Layer {
  /** The layer's element: Tab cycles inside it; focus returns to where it was when the layer goes. */
  root: HTMLElement;
  /** Esc. */
  onEscape?: () => void;
  /** ↩ (and ⌘↩) outside a multi-line field and outside input-method composition: the default action. */
  onDefault?: () => void;
  /** Only ⌘↩ runs `onDefault` (a form whose Save is ⌘↩, as SwiftUI `.keyboardShortcut(.return, modifiers: .command)`); plain ↩ stays with the field. */
  commandEnterOnly?: boolean;
  /** Keep Tab inside `root` (sheets); popovers let focus leave. */
  trap?: boolean;
}

const stack: { layer: Layer; restore: Element | null }[] = [];
let installed = false;

/** ↩ that confirms an input method's candidate rather than submitting. */
export function isImeEnter(e: KeyboardEvent): boolean {
  return e.isComposing || e.keyCode === 229;
}

/** ↩ with no modifiers, not for an input method. */
export function isPlainEnter(e: KeyboardEvent): boolean {
  return e.key === 'Enter' && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey && !isImeEnter(e);
}

/** ⌘↩ (Ctrl+↩ off macOS). */
export function isCommandEnter(e: KeyboardEvent): boolean {
  return e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.altKey && !isImeEnter(e);
}

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function focusables(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.offsetParent !== null || el === document.activeElement);
}

/** Focuses the first field (else the element marked `data-autofocus`, else the first control) of `root`. */
export function focusFirst(root: HTMLElement): void {
  const el = root.querySelector<HTMLElement>('[data-autofocus]') ?? root.querySelector<HTMLElement>('input:not([disabled]):not([type="checkbox"]):not([type="range"]), textarea:not([disabled])') ?? focusables(root)[0] ?? root;
  if (el === root && !root.hasAttribute('tabindex')) root.tabIndex = -1;
  el.focus({ preventScroll: true });
}

function onKey(e: KeyboardEvent): void {
  const top = stack[stack.length - 1]?.layer;
  if (!top) return;
  if (e.key === 'Escape' && !isImeEnter(e) && top.onEscape) {
    e.preventDefault();
    e.stopPropagation();
    top.onEscape();
    return;
  }
  if (e.key === 'Enter' && top.onDefault && ((isPlainEnter(e) && !top.commandEnterOnly) || isCommandEnter(e))) {
    const t = e.target as HTMLElement | null;
    // A focused button acts on ↩ itself; a multi-line field takes plain ↩ as a new line.
    if (t && t.tagName === 'BUTTON' && !isCommandEnter(e)) return;
    if (t && t.tagName === 'TEXTAREA' && !isCommandEnter(e)) return;
    if (t && !top.root.contains(t) && t !== document.body) return;
    e.preventDefault();
    e.stopPropagation();
    top.onDefault();
    return;
  }
  if (e.key === 'Tab' && top.trap) {
    const els = focusables(top.root);
    if (!els.length) {
      e.preventDefault();
      return;
    }
    const i = els.indexOf(document.activeElement as HTMLElement);
    const next = e.shiftKey ? (i <= 0 ? els.length - 1 : i - 1) : i < 0 || i === els.length - 1 ? 0 : i + 1;
    e.preventDefault();
    els[next].focus();
  }
}

/** Shows a layer on top; returns the function that removes it (and gives focus back). */
export function pushLayer(layer: Layer): () => void {
  if (!installed && typeof window !== 'undefined') {
    // Capture: the top layer hears Esc and ↩ before the views underneath.
    window.addEventListener('keydown', onKey, true);
    installed = true;
  }
  const entry = { layer, restore: document.activeElement };
  stack.push(entry);
  return () => {
    const i = stack.indexOf(entry);
    if (i < 0) return;
    stack.splice(i, 1);
    const r = entry.restore as HTMLElement | null;
    if (i === stack.length && r && r.isConnected && typeof r.focus === 'function') r.focus({ preventScroll: true });
  };
}

/** Whether any layer is shown (shortcut handlers can stay quiet while a sheet is up). */
export function hasLayer(): boolean {
  return stack.length > 0;
}
