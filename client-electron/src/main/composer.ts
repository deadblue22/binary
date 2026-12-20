// Main-process help for the message box: the "+" file picker, files copied
// in the Finder (paste), images Chromium can't decode (HEIC, TIFF) through
// the system's decoders, and the clipboard for "Copy …" items.

import { BrowserWindow, clipboard, dialog, ipcMain, nativeImage, type IpcMainInvokeEvent } from 'electron';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FileBytes } from '../shared/bridge.ts';
import { tr } from '../shared/i18n.ts';

/** Files larger than this are listed without their bytes (nothing that big can be sent). */
const MAX_READ = 64 << 20;

function readFiles(paths: string[]): FileBytes[] {
  const out: FileBytes[] = [];
  for (const path of paths) {
    try {
      const st = statSync(path);
      if (!st.isFile()) continue;
      out.push({ name: basename(path), path, size: st.size, bytes: st.size <= MAX_READ ? new Uint8Array(readFileSync(path)) : undefined });
    } catch {}
  }
  return out;
}

/** File paths on the clipboard (files copied in the Finder): its file URLs. */
export async function clipboardFilePaths(): Promise<string[]> {
  const out: string[] = [];
  try {
    for (const item of await clipboard.read()) {
      const type = item.types.find((t) => t === 'text/uri-list') ?? item.types.find((t) => t.includes('public.file-url'));
      if (!type) continue;
      const text = await ((await item.getType(type)) as Blob).text();
      for (const line of text.split(/\r?\n/)) {
        const l = line.trim();
        if (l.startsWith('file:')) out.push(fileURLToPath(l));
      }
    }
  } catch {}
  return out;
}

/** PNG bytes of an image the system can decode (HEIC, TIFF, …), or null. */
function decodeImage(bytes: Uint8Array): Uint8Array | null {
  let img = nativeImage.createFromBuffer(Buffer.from(bytes));
  if (img.isEmpty()) {
    // The path route reaches every decoder the system has.
    const dir = mkdtempSync(join(tmpdir(), 'binary-img-'));
    try {
      const file = join(dir, 'image');
      writeFileSync(file, bytes);
      img = nativeImage.createFromPath(file);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  return img.isEmpty() ? null : new Uint8Array(img.toPNG());
}

const owner = (e: IpcMainInvokeEvent) => BrowserWindow.fromWebContents(e.sender) ?? undefined;

export function installComposerIpc(): void {
  ipcMain.handle('composer:pick', async (e, extensions: string[]) => {
    const win = owner(e);
    const opts: Electron.OpenDialogOptions = {
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: tr('Images and documents'), extensions }],
      buttonLabel: tr('Attach'),
    };
    const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
    return r.canceled ? [] : readFiles(r.filePaths);
  });
  ipcMain.handle('composer:read', (_e, paths: string[]) => readFiles(paths));
  ipcMain.handle('composer:clipboard-paths', () => clipboardFilePaths());
  ipcMain.handle('composer:decode-image', (_e, bytes: Uint8Array) => decodeImage(bytes));
  ipcMain.handle('composer:copy', (_e, text: string) => clipboard.writeText(text));
}
