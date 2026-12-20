// IPC for the renderer UI kit: native menus (context menus and dropdown
// "menu buttons"), native message boxes attached to the asking window, and
// client-file changes broadcast to every window (so a setting changed in the
// Settings window reaches the main window).

import { BrowserWindow, dialog, ipcMain, Menu, shell, type IpcMainInvokeEvent, type MenuItemConstructorOptions } from 'electron';
import { toTemplate, type MenuItemSpec, type MessageBoxResult, type MessageBoxSpec } from '../shared/menu.ts';
import { MAIN_OWNED_FILES, type ClientFiles } from './files.ts';

const owner = (e: IpcMainInvokeEvent) => BrowserWindow.fromWebContents(e.sender) ?? undefined;

/** Tells every window but `except` that a client file changed (preload: onFileChanged). */
export function broadcastFile(name: string, value: unknown, except?: Electron.WebContents): void {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed() && w.webContents !== except) w.webContents.send('files:changed', name, value);
  }
}

export function installUiIpc(files: ClientFiles): void {
  ipcMain.handle('ui:menu', (e, items: MenuItemSpec[], at?: { x: number; y: number }) => {
    const win = owner(e);
    return new Promise<string | null>((resolve) => {
      let chosen: string | null = null;
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve(chosen);
      };
      const template = toTemplate(items, (id) => {
        chosen = id;
        finish();
      }, process.platform) as MenuItemConstructorOptions[];
      if (!template.length) return resolve(null);
      const menu = Menu.buildFromTemplate(template);
      menu.popup({
        window: win,
        ...(at ? { x: Math.round(at.x), y: Math.round(at.y) } : {}),
        // The item's click can arrive just after the menu closes.
        callback: () => setTimeout(finish, 50),
      });
    });
  });

  ipcMain.handle('ui:message-box', async (e, spec: MessageBoxSpec): Promise<MessageBoxResult> => {
    const win = owner(e);
    const opts = {
      type: spec.type ?? 'none',
      message: spec.message,
      detail: spec.detail,
      buttons: spec.buttons,
      defaultId: spec.defaultId ?? 0,
      cancelId: spec.cancelId ?? Math.max(0, spec.buttons.length - 1),
      checkboxLabel: spec.checkboxLabel,
      checkboxChecked: spec.checkboxChecked,
      noLink: true,
    };
    const r = win ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts);
    return { response: r.response, checkboxChecked: r.checkboxChecked };
  });

  ipcMain.handle('ui:show-in-folder', (_e, path: string) => {
    if (typeof path === 'string' && path) shell.showItemInFolder(path);
  });

  // Client files: a write or a merge of top-level keys, then every other window hears of it.
  ipcMain.handle('files:read', (_e, name: string) => files.read(name));
  // appearance.json and shortcuts.json have one writer, the main process, whose copy would overwrite a renderer's write.
  const writable = (name: string) => {
    if (MAIN_OWNED_FILES.has(name)) throw new Error(`written by the main process only: ${name}`);
  };
  ipcMain.handle('files:write', (e, name: string, value: unknown) => {
    writable(name);
    files.write(name, value);
    broadcastFile(name, value, e.sender);
  });
  ipcMain.handle('files:patch', (e, name: string, patch: Record<string, unknown>) => {
    writable(name);
    const cur = files.read(name);
    const next = { ...(cur && typeof cur === 'object' && !Array.isArray(cur) ? (cur as Record<string, unknown>) : {}), ...patch };
    for (const [k, v] of Object.entries(patch)) if (v === undefined) delete next[k];
    files.write(name, next);
    broadcastFile(name, next, e.sender);
    return next;
  });
}
