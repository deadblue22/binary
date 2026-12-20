// The shortcut settings, owned by the main process (the menus need them, and
// so does every window): shortcuts.json holds only the changes, in the Swift
// client's format. Renderers read them with `shortcuts:get`, save a new set
// with `shortcuts:set`, and hear every change through the `shortcuts` event.

import { BrowserWindow, ipcMain } from 'electron';
import { ShortcutSet, type ShortcutOverrides } from '../shared/shortcuts.ts';
import type { ClientFiles } from './files.ts';

export class ShortcutStore {
  value = new ShortcutSet();
  /** Settings is recording a key: the menus drop their configurable accelerators meanwhile. */
  recording = false;
  private readonly listeners = new Set<() => void>();
  private readonly files: ClientFiles;

  constructor(files: ClientFiles) {
    this.files = files;
  }

  load(): void {
    this.value = new ShortcutSet(this.files.read('shortcuts.json'));
  }

  /** Replaces the changes (normalized), saves, and tells every window. */
  set(overrides: unknown): ShortcutOverrides {
    const next = new ShortcutSet(overrides);
    const json = next.toJSON();
    if (JSON.stringify(json) === JSON.stringify(this.value.toJSON())) return json;
    this.value = next;
    this.files.write('shortcuts.json', json);
    for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send('shortcuts', json);
    for (const fn of this.listeners) fn();
    return json;
  }

  /** Runs after a change of the keys or of the recording state (the menus rebuild). */
  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  install(): void {
    ipcMain.handle('shortcuts:get', () => this.value.toJSON());
    ipcMain.handle('shortcuts:set', (_e, overrides: unknown) => this.set(overrides));
    ipcMain.handle('shortcuts:recording', (_e, on: boolean) => {
      if (this.recording === !!on) return;
      this.recording = !!on;
      for (const fn of this.listeners) fn();
    });
  }
}
