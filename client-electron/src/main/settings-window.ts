// The Settings window (Views/SettingsView.swift): one window, fixed at
// 700×600, with the Appearance, Servers, Agents and Shortcuts tabs. It is a
// window of its own, as the Swift Settings scene is, rather than a modal
// inside the main window: it stays open beside the main window while the
// effect of a change shows there, it outlives a closed main window, and ⌘,
// brings the same one forward. It loads the same page as the main window
// with `?view=settings`, and gets its own port to the network process.

import { BrowserWindow, nativeTheme } from 'electron';
import { join } from 'node:path';
import { tr } from '../shared/i18n.ts';

export type SettingsTab = 'appearance' | 'servers' | 'agents' | 'shortcuts';

let win: BrowserWindow | undefined;

export interface SettingsDeps {
  /** dist/ (where main/preload.cjs and renderer/ are). */
  dist: string;
  /** Hands the window a port to the network process (main.ts connectRenderer). */
  connect(w: BrowserWindow): void;
  /** Show without taking focus (tests). */
  background: boolean;
  /** Devtools and test hooks, as the main window has them (hardening.ts). */
  webPreferences?: { devTools: boolean; additionalArguments: string[] };
}

let deps: SettingsDeps | undefined;

export function configureSettings(d: SettingsDeps): void {
  deps = d;
}

export function settingsWindow(): BrowserWindow | undefined {
  return win && !win.isDestroyed() ? win : undefined;
}

/** Opens Settings (or brings it forward), on `tab` when given; `addServer` starts the Servers tab's editor for a new server. */
export function openSettings(tab?: SettingsTab, opts: { addServer?: boolean } = {}): BrowserWindow {
  if (!deps) throw new Error('configureSettings first');
  const existing = settingsWindow();
  if (existing) {
    if (tab) existing.webContents.send('settings:tab', tab, !!opts.addServer);
    if (deps.background) existing.showInactive();
    else existing.show();
    return existing;
  }
  const w = new BrowserWindow({
    width: 700,
    height: 600,
    useContentSize: true,
    resizable: false,
    maximizable: false,
    minimizable: true,
    fullscreenable: false,
    show: false,
    title: tr('Settings'),
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#16181D' : '#F7F8FA',
    webPreferences: {
      preload: join(deps.dist, 'main', 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
      backgroundThrottling: !deps.background,
      ...deps.webPreferences,
    },
  });
  win = w;
  const d = deps;
  w.webContents.on('did-finish-load', () => d.connect(w));
  w.webContents.on('will-navigate', (e) => e.preventDefault());
  w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  w.once('ready-to-show', () => (d.background ? w.showInactive() : w.show()));
  w.on('closed', () => {
    if (win === w) win = undefined;
  });
  const q = new URLSearchParams({ view: 'settings', ...(tab ? { tab } : {}), ...(opts.addServer ? { add: '1' } : {}) });
  void w.loadURL(`app://app/renderer/index.html?${q}`);
  return w;
}
