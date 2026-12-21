// The application menu (App/BinaryApp.swift AppCommands): built natively
// from menu-template.ts, rebuilt when the shortcuts, the language or the
// recording state change, and its items enabled in place as the main
// window's actions register and change (`actions:states`). A chosen item
// runs the action in the main window (`menu:action`); the text size items
// and Show Performance (checked while the overlay shows) also work with no
// window open, as the main process owns the appearance.

import { app, BrowserWindow, ipcMain, Menu, type MenuItemConstructorOptions } from 'electron';
import { canStepFontSize, stepFontSize, type Appearance } from '../shared/appearance.ts';
import { isActionId, type ActionId } from '../shared/shortcuts.ts';
import { flatItems, menuTemplate, type AppCommand, type MenuItemData } from './menu-template.ts';
import type { AppearanceStore } from './appearance.ts';
import type { ShortcutStore } from './shortcuts.ts';

export interface MenuDeps {
  shortcuts: ShortcutStore;
  appearance: AppearanceStore;
  /** The main window, if one is open. */
  mainWindow(): BrowserWindow | undefined;
  openSettings(): void;
  /** Help → Show Log in Finder. */
  revealLog?(): void;
}

const TEXT_SIZE: ReadonlySet<string> = new Set(['biggerText', 'smallerText', 'defaultTextSize']);
/** Checkbox items: an action that flips an appearance setting, and that setting. */
const TOGGLES = { performanceHUD: 'performanceHUD' } as const satisfies Partial<Record<ActionId, keyof Appearance>>;
const isToggle = (id: string): id is keyof typeof TOGGLES => id in TOGGLES;

export class AppMenu {
  /** What the main window says about each action (registered and enabled). */
  private states: Record<string, boolean> = {};
  private menu: Menu | undefined;
  private template: MenuItemData[] = [];
  private readonly deps: MenuDeps;
  /** Test hook: the last runs, oldest first. */
  readonly log: { action: string; viaKey: boolean }[] = [];

  constructor(deps: MenuDeps) {
    this.deps = deps;
  }

  install(): void {
    ipcMain.on('actions:states', (e, states: Record<string, boolean>) => {
      if (e.sender !== this.deps.mainWindow()?.webContents) return;
      this.setStates(states);
    });
    // A key pressed in another window (Settings) for an action of the main window.
    ipcMain.on('actions:forward', (_e, id: string) => {
      if (isActionId(id)) this.run(id, 'forward');
    });
    this.deps.shortcuts.onChange(() => this.rebuild());
    this.deps.appearance.onChange((a, old) => {
      if (a.language !== old.language) this.rebuild();
      else if (a.fontSize !== old.fontSize || a.performanceHUD !== old.performanceHUD) this.refresh();
    });
    this.rebuild();
  }

  /** The main window closed: its actions are gone with it. */
  windowClosed(): void {
    this.setStates({});
  }

  enabled(id: ActionId): boolean {
    if (TEXT_SIZE.has(id) && !this.deps.mainWindow()) return this.textSizeEnabled(id);
    if (isToggle(id) && !this.deps.mainWindow()) return true;
    return !!this.states[id];
  }

  /** Runs an action as its menu item does (tests: `run(id)`). */
  run(id: ActionId | AppCommand, source: 'menu' | 'key' | 'forward' = 'menu'): void {
    this.log.push({ action: id, viaKey: source !== 'menu' });
    if (this.log.length > 50) this.log.shift();
    if (id === 'settings') return this.deps.openSettings();
    if (id === 'revealLog') return this.deps.revealLog?.();
    const w = this.deps.mainWindow();
    if (!w) {
      if (TEXT_SIZE.has(id) && this.textSizeEnabled(id)) this.runTextSize(id);
      if (isToggle(id)) this.deps.appearance.set({ [TOGGLES[id]]: !this.deps.appearance.value[TOGGLES[id]] });
      return;
    }
    // `key`: the menu saw a key press the page may have run already; the page drops the second run.
    w.webContents.send('menu:action', id, source);
  }

  /** The built template (tests). */
  current(): MenuItemData[] {
    return this.template;
  }

  rebuild(): void {
    const s = this.deps.shortcuts;
    this.template = menuTemplate({
      platform: process.platform,
      appName: app.getName(),
      keys: s.value,
      enabled: (id) => this.enabled(id),
      accelerators: !s.recording,
      checked: (id) => this.checked(id),
    });
    this.menu = Menu.buildFromTemplate(this.toElectron(this.template));
    Menu.setApplicationMenu(this.menu);
  }

  private setStates(states: Record<string, boolean>): void {
    this.states = { ...states };
    this.refresh();
  }

  /** Whether a checkbox item is checked (its setting is on). */
  checked(id: ActionId): boolean {
    return isToggle(id) && !!this.deps.appearance.value[TOGGLES[id]];
  }

  /** Enabled and checked states in place, without rebuilding the menu. */
  private refresh(): void {
    if (!this.menu) return;
    for (const it of flatItems(this.template)) {
      if (!it.action || !isActionId(it.action)) continue;
      const on = this.enabled(it.action);
      it.enabled = on;
      const mi = this.menu.getMenuItemById(it.id!);
      if (mi && mi.enabled !== on) mi.enabled = on;
      if (it.type === 'checkbox') {
        it.checked = this.checked(it.action);
        if (mi && mi.checked !== it.checked) mi.checked = it.checked;
      }
    }
  }

  private textSizeEnabled(id: ActionId): boolean {
    const size = this.deps.appearance.value.fontSize;
    if (id === 'biggerText') return canStepFontSize(size, 1);
    if (id === 'smallerText') return canStepFontSize(size, -1);
    return true;
  }

  private runTextSize(id: ActionId): void {
    const a = this.deps.appearance;
    const fontSize = id === 'biggerText' ? stepFontSize(a.value.fontSize, 1) : id === 'smallerText' ? stepFontSize(a.value.fontSize, -1) : 'medium';
    a.set({ fontSize });
  }

  private toElectron(items: MenuItemData[]): MenuItemConstructorOptions[] {
    return items.map((it) => {
      const o: MenuItemConstructorOptions = {};
      if (it.id) o.id = it.id;
      if (it.label !== undefined) o.label = it.label;
      if (it.role) o.role = it.role as MenuItemConstructorOptions['role'];
      if (it.type) o.type = it.type;
      if (it.accelerator) o.accelerator = it.accelerator;
      if (it.registerAccelerator === false) o.registerAccelerator = false;
      if (it.enabled !== undefined) o.enabled = it.enabled;
      if (it.checked !== undefined) o.checked = it.checked;
      if (it.submenu) o.submenu = this.toElectron(it.submenu);
      const action = it.action;
      if (action) {
        o.click = (item, _win, event) => {
          // A checkbox flips itself when chosen; it shows the setting, which changes (or not) when the action runs.
          if (it.type === 'checkbox' && isActionId(action)) item.checked = this.checked(action);
          this.run(action, (event as { triggeredByAccelerator?: boolean })?.triggeredByAccelerator ? 'key' : 'menu');
        };
      }
      return o;
    });
  }
}
