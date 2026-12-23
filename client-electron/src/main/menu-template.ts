// The application menu as data (App/BinaryApp.swift AppCommands plus the
// standard menus). Pure, so tests check it per language, per platform and
// per enabled state; menu.ts turns it into an Electron Menu.
//
// Items that run an action carry `action` (an ActionId, or an AppCommand) and
// the id `action:<id>` (`action:<id>:2` for a second key's item), so the
// enabled state can change in place. Accelerators of configurable shortcuts
// are display-only where Electron allows it (Windows, Linux): the page reads
// those keys itself (renderer/app/shortcuts.ts). On macOS the menu may still
// see a key the page left alone; the page drops the doubled run.

import { tr } from '../shared/i18n.ts';
import { ACTION_TITLES, chordAccelerator, type ActionId, type ShortcutSet } from '../shared/shortcuts.ts';

/** Menu items the main process runs itself: Settings, and Help → Show Log in Finder (log.ts). */
export type AppCommand = 'settings' | 'revealLog';

export interface MenuItemData {
  id?: string;
  label?: string;
  role?: string;
  type?: 'separator' | 'submenu' | 'normal' | 'checkbox';
  /** A checkbox item's state (type 'checkbox'). */
  checked?: boolean;
  accelerator?: string;
  /** false: shown, but the key is left to the page (Windows, Linux). */
  registerAccelerator?: boolean;
  enabled?: boolean;
  /** Run on click: an action id, or an AppCommand. */
  action?: ActionId | AppCommand;
  submenu?: MenuItemData[];
}

export interface MenuInput {
  platform: string;
  appName: string;
  keys: ShortcutSet;
  /** Whether an action can run now (a handler is registered and enabled). */
  enabled(id: ActionId): boolean;
  /** false while Settings records a shortcut: no configurable key reaches the menu. */
  accelerators: boolean;
  /** Whether a toggle action is on now (Show Performance: the performanceHUD setting). */
  checked?(id: ActionId): boolean;
}

const SEP: MenuItemData = { type: 'separator' };

export function menuTemplate(m: MenuInput): MenuItemData[] {
  const mac = m.platform === 'darwin';
  /** The item for an action's key number `n` (0: first). */
  const item = (id: ActionId, label: string, n = 0): MenuItemData | null => {
    const k = m.keys.keys(id)[n];
    if (n > 0 && !k) return null;
    const out: MenuItemData = { id: n ? `action:${id}:${n + 1}` : `action:${id}`, label, action: id, enabled: m.enabled(id) };
    // Plain letters belong to the page: a native accelerator would steal them from text fields.
    if (k && k.mods !== 0 && m.accelerators) {
      out.accelerator = chordAccelerator(k, m.platform);
      if (!mac) out.registerAccelerator = false;
    }
    return out;
  };
  /** Another item for an action's second key, if it has one (AppCommands.second). */
  const second = (id: ActionId) => item(id, tr(ACTION_TITLES[id]), 1);
  const settings: MenuItemData = { id: 'settings', label: mac ? tr('Settings') + '…' : tr('Settings'), accelerator: mac ? 'Command+,' : 'Control+,', action: 'settings', enabled: true };

  const app: MenuItemData = {
    label: m.appName,
    submenu: [
      { role: 'about' }, SEP, settings, SEP, { role: 'services' }, SEP,
      { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, SEP, { role: 'quit' },
    ],
  };
  const file: MenuItemData = {
    label: tr('File'),
    submenu: mac
      ? [item('newSession', tr('New Session'))!, SEP, { role: 'close' }]
      : [item('newSession', tr('New Session'))!, SEP, settings, SEP, { role: 'close' }, { role: 'quit' }],
  };
  const edit: MenuItemData = {
    label: tr('Edit'),
    submenu: [
      { role: 'undo' }, { role: 'redo' }, SEP, { role: 'cut' }, { role: 'copy' }, { role: 'paste' },
      ...(mac ? [{ role: 'pasteAndMatchStyle' }] : []), { role: 'delete' }, { role: 'selectAll' },
    ],
  };
  const view: MenuItemData = {
    label: tr('View'),
    submenu: [
      item('biggerText', tr('Bigger Text'))!,
      item('smallerText', tr('Smaller Text'))!,
      item('defaultTextSize', tr('Default Text Size'))!,
      SEP,
      { ...item('performanceHUD', tr('Show Performance'))!, type: 'checkbox', checked: !!m.checked?.('performanceHUD') },
      SEP,
      { role: 'togglefullscreen' },
    ],
  };
  const session: MenuItemData = {
    label: tr('Session'),
    submenu: [
      item('find', tr('Find in Conversation…'))!,
      item('searchSessions', tr('Search Sessions'))!,
      SEP,
      item('previousSession', tr('Previous'))!,
      item('nextSession', tr('Next'))!,
      item('togglePin', tr('Pin or Unpin Session'))!,
      SEP,
      item('lowerEffort', tr('Lower Effort'))!,
      item('raiseEffort', tr('Raise Effort'))!,
      second('lowerEffort'),
      second('raiseEffort'),
      SEP,
      item('previousModel', tr('Previous Model'))!,
      item('nextModel', tr('Next Model'))!,
      second('previousModel'),
      second('nextModel'),
    ].filter((x): x is MenuItemData => !!x),
  };
  const window: MenuItemData = mac
    ? { role: 'windowMenu', label: tr('Window') }
    : { label: tr('Window'), submenu: [{ role: 'minimize' }, { role: 'zoom' }] };
  const help: MenuItemData = { role: 'help', label: tr('Help'), submenu: [{ id: 'revealLog', label: tr('Show Log in Finder'), action: 'revealLog', enabled: true }] };
  return mac ? [app, file, edit, view, session, window, help] : [file, edit, view, session, window];
}

/** Every item with an id, depth first (tests, and in-place enabled updates). */
export function flatItems(items: MenuItemData[]): MenuItemData[] {
  const out: MenuItemData[] = [];
  for (const it of items) {
    if (it.id) out.push(it);
    if (it.submenu) out.push(...flatItems(it.submenu));
  }
  return out;
}
