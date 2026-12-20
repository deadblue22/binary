// The appearance settings, owned by the main process because they span
// processes: Mode sets nativeTheme.themeSource (pages, menus and dialogs all
// follow it), Language switches the main process's own strings (menus,
// dialogs, "This Mac") and the network process's Accept-Language. Every
// window gets the new value through the `appearance` IPC event; renderers
// change it with `appearance:set`. Persisted to appearance.json in the
// Swift client's format.

import { BrowserWindow, ipcMain, nativeTheme } from 'electron';
import { readFileSync } from 'node:fs';
import { DEFAULT_APPEARANCE, normalizeAppearance, storedAppearance, type Appearance } from '../shared/appearance.ts';
import { setLanguage } from '../shared/i18n.ts';
import type { ClientFiles } from './files.ts';

export class AppearanceStore {
  value: Appearance = DEFAULT_APPEARANCE;
  private readonly listeners = new Set<(a: Appearance, old: Appearance) => void>();
  private zh: Record<string, string> | undefined;

  private readonly files: ClientFiles;
  private readonly zhFile: string;

  constructor(files: ClientFiles, zhFile: string) {
    this.files = files;
    this.zhFile = zhFile;
  }

  load(): void {
    this.value = normalizeAppearance(this.files.read('appearance.json'));
    this.apply(undefined);
  }

  /** Changes some settings; saves, applies and tells every window. */
  set(patch: Partial<Appearance>): Appearance {
    const old = this.value;
    const next = normalizeAppearance({ ...old, ...patch });
    if (JSON.stringify(next) === JSON.stringify(old)) return old;
    this.value = next;
    this.files.write('appearance.json', storedAppearance(next));
    this.apply(old);
    for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send('appearance', next);
    for (const fn of this.listeners) fn(next, old);
    return next;
  }

  /** Runs after every change (menus rebuild on language, the network process reconnects). */
  onChange(fn: (a: Appearance, old: Appearance) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** The Chinese table (zh-Hans.json, copied into the build), loaded once. */
  zhTable(): Record<string, string> {
    if (!this.zh) {
      try {
        this.zh = JSON.parse(readFileSync(this.zhFile, 'utf8')) as Record<string, string>;
      } catch {
        this.zh = {};
      }
    }
    return this.zh;
  }

  private apply(old: Appearance | undefined): void {
    const a = this.value;
    nativeTheme.themeSource = a.mode;
    if (!old || old.language !== a.language) setLanguage(a.language, a.language === 'zh' ? this.zhTable() : undefined);
  }

  /** The IPC calls renderers use (preload: getAppearance, setAppearance, onAppearance). */
  install(): void {
    ipcMain.handle('appearance:get', () => this.value);
    ipcMain.handle('appearance:set', (_e, patch: Partial<Appearance>) => this.set(patch));
  }
}
