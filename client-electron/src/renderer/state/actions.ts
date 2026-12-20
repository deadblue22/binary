// The actions menus and keyboard shortcuts drive (Stores/Shortcuts.swift
// ShortcutAction). A feature registers what it can do; the menu and the
// shortcut layer run it by id and read whether it is enabled, without
// knowing the feature. One registration per id at a time: registering again
// replaces it (a view that remounts), and the returned function removes it
// only if it is still the current one.
//
//   const off = registerAction('find', { run: () => openFindBar(), enabled: () => !!selection.value });
//   runAction('find');                 // false when unregistered or disabled
//   actionEnabled('find').value        // a signal, for menus

import { computed, signal, type ReadonlySignal } from '@preact/signals';

/** The configurable shortcuts' actions, as shortcuts.json names them. */
export const ACTION_IDS = [
  'newSession', 'find', 'searchSessions', 'previousSession', 'nextSession', 'interrupt',
  'lowerEffort', 'raiseEffort', 'previousModel', 'nextModel',
  'toggleSidebar', 'sessionInfo', 'biggerText', 'smallerText', 'defaultTextSize',
  'previousMatch', 'nextMatch', 'refreshSubagent',
] as const;

export type ActionId = (typeof ACTION_IDS)[number];

export interface Action {
  run(): void;
  /** Read inside a computed, so signals it reads keep the enabled state current. Default: always enabled. */
  enabled?: () => boolean;
}

const registry = signal(new Map<string, Action>());
const enabledSignals = new Map<string, ReadonlySignal<boolean>>();

export function registerAction(id: ActionId | (string & {}), action: Action): () => void {
  const next = new Map(registry.peek());
  next.set(id, action);
  registry.value = next;
  return () => {
    if (registry.peek().get(id) !== action) return;
    const m = new Map(registry.peek());
    m.delete(id);
    registry.value = m;
  };
}

/** Whether `id` is registered and enabled, as a signal (one per id). */
export function actionEnabled(id: ActionId | (string & {})): ReadonlySignal<boolean> {
  let s = enabledSignals.get(id);
  if (!s) {
    s = computed(() => {
      const a = registry.value.get(id);
      return !!a && (a.enabled ? a.enabled() : true);
    });
    enabledSignals.set(id, s);
  }
  return s;
}

export function isActionEnabled(id: ActionId | (string & {})): boolean {
  return actionEnabled(id).value;
}

/** Runs `id` when it is registered and enabled; returns whether it ran. */
export function runAction(id: ActionId | (string & {})): boolean {
  const a = registry.peek().get(id);
  if (!a || (a.enabled && !a.enabled())) return false;
  a.run();
  return true;
}

/** The ids registered now (for a menu builder that wants to know). */
export function registeredActions(): string[] {
  return [...registry.value.keys()];
}

// ---- Shortcut labels ---------------------------------------------------------
// Text that names an action's key ("Also in the View menu: ⌘+ / ⌘- / ⌘0",
// "New Session (⌘N)"). The shortcuts package owns the real bindings and
// replaces the labeler; until then the defaults of Stores/Shortcuts.swift apply.

const DEFAULT_KEYS: Record<ActionId, string> = {
  newSession: '⌘N', find: '⌘F', searchSessions: '⌘K', previousSession: '⌥⌘↑', nextSession: '⌥⌘↓', interrupt: '⌘.',
  lowerEffort: '⌘[', raiseEffort: '⌘]', previousModel: '⌘↑', nextModel: '⌘↓',
  toggleSidebar: '⌘B', sessionInfo: '⌥⌘I', biggerText: '⌘+', smallerText: '⌘-', defaultTextSize: '⌘0',
  previousMatch: '⇧⌘G', nextMatch: '⌘G', refreshSubagent: '⌘R',
};

const labeler = signal<(id: string) => string | undefined>((id) => DEFAULT_KEYS[id as ActionId]);

/** The shortcuts package installs the function that labels an action's first key (undefined: no key). */
export function setShortcutLabeler(fn: (id: string) => string | undefined): void {
  labeler.value = fn;
}

/** The actions' first keys joined with " / ", or undefined when any has none (ShortcutStore.label). Reads a signal. */
export function shortcutLabel(...ids: (ActionId | (string & {}))[]): string | undefined {
  const f = labeler.value;
  const keys = ids.map((id) => f(id));
  return keys.every((k) => !!k) ? keys.join(' / ') : undefined;
}

/** `text` with the action's key after it: "New Session (⌘N)" (ShortcutStore.help). */
export function withShortcut(text: string, id: ActionId | (string & {})): string {
  const k = shortcutLabel(id);
  return k ? `${text} (${k})` : text;
}
