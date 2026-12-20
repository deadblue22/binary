// The keyboard shortcuts in a renderer: a signal mirroring the main
// process's copy (src/main/shortcuts.ts, shortcuts.json), the chord index the
// key dispatch looks up, and the labeler that names an action's key in
// captions and tooltips (state/actions.ts shortcutLabel / withShortcut).
//
//   shortcuts.value.keys('find')       the chords of an action
//   saveShortcuts(next)                a changed copy (ShortcutSet.clone()), saved for every window

import { computed, signal } from '@preact/signals';
import { chordLabel, isActionId, ShortcutSet, type ShortcutOverrides } from '../../shared/shortcuts.ts';
import { setShortcutLabeler } from './actions.ts';
import { bridge, hasBridge } from '../ui/bridge.ts';

export const shortcuts = signal(new ShortcutSet());

/** chord text -> action. */
export const chordIndex = computed(() => shortcuts.value.index());

export function platform(): string {
  if (hasBridge()) return bridge().platform;
  return typeof navigator !== 'undefined' && /Mac/.test(navigator.platform) ? 'darwin' : 'linux';
}

function adopt(o: ShortcutOverrides): void {
  shortcuts.value = new ShortcutSet(o);
}

/** Loads the shortcuts and follows changes; installs the labeler. Call once, before the first render. */
export async function initShortcuts(): Promise<void> {
  const p = platform();
  setShortcutLabeler((id) => {
    if (!isActionId(id)) return undefined;
    const k = shortcuts.value.keys(id)[0];
    return k ? chordLabel(k, p) : undefined;
  });
  if (!hasBridge()) return;
  const b = bridge();
  b.onShortcuts(adopt);
  adopt(await b.getShortcuts());
}

/** Applies a changed set here at once and saves it (every window and the menus follow). */
export function saveShortcuts(next: ShortcutSet): void {
  shortcuts.value = next;
  if (hasBridge()) void bridge().setShortcuts(next.toJSON());
}
