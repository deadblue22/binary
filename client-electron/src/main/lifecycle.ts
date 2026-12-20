// Quit and close: what has to be written before the app or a window goes
// (AppDelegate.applicationWillTerminate: LocalCache.flushAll and
// ComposerDrafts.save). A renderer writes its own state (drafts, …) when the
// main process sends `shell:flush` (renderer/app/lifecycle.ts onFlush); main
// process modules that keep state register with onQuit(). main.ts runs the
// renderers, then these hooks, then the network process's cache flush.

import { ipcMain, type BrowserWindow } from 'electron';

const hooks = new Set<() => void | Promise<void>>();

/** Runs before the app quits (after the windows wrote their state, before the cache flush). Returns an unregister function. */
export function onQuit(fn: () => void | Promise<void>): () => void {
  hooks.add(fn);
  return () => hooks.delete(fn);
}

export async function runQuitHooks(timeoutMs = 3000): Promise<void> {
  await withTimeout(Promise.allSettled([...hooks].map(async (fn) => fn())), timeoutMs);
}

let nextFlush = 1;
const waiting = new Map<number, () => void>();
let installed = false;

/** Asks a window's page to write what it holds (renderer/app/lifecycle.ts); resolves when done or after `timeoutMs`. */
export function flushWindow(w: BrowserWindow, timeoutMs = 1500): Promise<void> {
  if (!installed) {
    installed = true;
    ipcMain.on('shell:flushed', (_e, id: number) => {
      waiting.get(id)?.();
      waiting.delete(id);
    });
  }
  if (w.isDestroyed() || w.webContents.isLoading()) return Promise.resolve();
  const id = nextFlush++;
  return withTimeout(
    new Promise<void>((resolve) => {
      waiting.set(id, resolve);
      w.webContents.send('shell:flush', id);
    }),
    timeoutMs,
  ).finally(() => waiting.delete(id));
}

function withTimeout(p: Promise<unknown>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    void p.then(() => {
      clearTimeout(t);
      resolve();
    });
  });
}
