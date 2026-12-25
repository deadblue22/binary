// Key dispatch for the configurable shortcuts. The page reads the keys
// itself rather than leaving them to menu accelerators, so that:
// - chords work on the Latin layout whatever layout is active (chordFromKey);
// - nothing fires while an input method composes;
// - a key whose action can't run now is left alone (⌘← still moves the
//   cursor when no effort control is there, as a disabled menu item lets it).
// The menus show the same keys. On Windows and Linux their accelerators are
// display-only; on macOS the menu may still see a press, and RunDeduper keeps
// it to one run. In the main window an action runs through the registry
// (state/actions.ts); other windows (Settings) forward the key to it.
//
// The main window also reports which actions can run, for the menus'
// enabled states, and runs what the menus send (`menu:action`).

import { effect } from '@preact/signals';
import { ACTION_IDS, chordFromKey, chordText, RunDeduper } from '../../shared/shortcuts.ts';
import type { ActionSource } from '../../shared/bridge.ts';
import { actionEnabled, isActionEnabled, runAction } from '../state/actions.ts';
import { chordIndex, platform } from '../state/shortcuts.ts';
import { bridge, hasBridge } from '../ui/bridge.ts';
import { hasLayer } from '../ui/layers.ts';

let recording = false;

/** Settings records a key: dispatch stands aside (the recorder takes the press). */
export function setRecording(on: boolean): void {
  recording = on;
  if (hasBridge()) void bridge().setRecording(on);
}

export function isRecording(): boolean {
  return recording;
}

const dedupe = new RunDeduper();

/** Runs an action of this window once per press (see RunDeduper). Returns whether it ran. */
export function dispatch(id: string, source: ActionSource, now = performance.now()): boolean {
  if (!dedupe.shouldRun(id, source, now)) return false;
  return runAction(id);
}

/** Test hook: actions run by keys and menus, latest last. */
export const dispatched: { id: string; source: ActionSource; ran: boolean }[] = [];

function record(id: string, source: ActionSource, ran: boolean): void {
  dispatched.push({ id, source, ran });
  if (dispatched.length > 50) dispatched.shift();
}

let installed = false;

/** Installs key dispatch in this window: `main` runs actions here, otherwise they go to the main window. */
export function installShortcuts(opts: { main: boolean }): () => void {
  if (installed) return () => {};
  installed = true;
  const p = platform();
  const onKey = (e: KeyboardEvent) => {
    if (recording || e.defaultPrevented || hasLayer()) return;
    if (e.isComposing || e.keyCode === 229) return;
    const c = chordFromKey(e, p);
    if (!c) return;
    if (c.mods === 0) {
      if (!opts.main || e.repeat) return;
      const target = e.target;
      if (target instanceof HTMLElement && (target.isContentEditable || target.closest('input, textarea, select, [role="textbox"]'))) return;
    }
    const id = chordIndex.value.get(chordText(c));
    if (!id) return;
    if (id === 'togglePin' && e.repeat) {
      e.preventDefault();
      return;
    }
    if (opts.main) {
      if (!isActionEnabled(id)) return;
      e.preventDefault();
      e.stopPropagation();
      record(id, 'page', dispatch(id, 'page'));
    } else if (hasBridge()) {
      e.preventDefault();
      e.stopPropagation();
      bridge().forwardAction(id);
    }
  };
  // Capture: before views underneath (a text field would take ⌘←).
  window.addEventListener('keydown', onKey, true);
  const offs: (() => void)[] = [() => window.removeEventListener('keydown', onKey, true)];
  if (opts.main && hasBridge()) {
    const b = bridge();
    offs.push(
      b.onMenuAction((id, source) => {
        record(id, source, dispatch(id, source));
      }),
    );
    // The menus' enabled states: one message when any action's state changes.
    let queued = false;
    offs.push(
      effect(() => {
        const states: Record<string, boolean> = {};
        for (const id of ACTION_IDS) states[id] = actionEnabled(id).value;
        if (queued) return;
        queued = true;
        queueMicrotask(() => {
          queued = false;
          const now: Record<string, boolean> = {};
          for (const id of ACTION_IDS) now[id] = actionEnabled(id).peek();
          b.reportActions(now);
        });
        void states;
      }),
    );
  }
  return () => {
    installed = false;
    for (const f of offs) f();
  };
}
