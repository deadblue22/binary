// What a page writes before its window closes or the app quits
// (AppDelegate.applicationWillTerminate: ComposerDrafts.save and the like).
// A view that holds unsaved state registers a flush; the main process waits
// for all of them (src/main/lifecycle.ts flushWindow) before closing.
//
//   const off = onFlush(() => saveDrafts());   // may return a promise

import { bridge, hasBridge } from '../ui/bridge.ts';

const flushers = new Set<() => void | Promise<void>>();

export function onFlush(fn: () => void | Promise<void>): () => void {
  flushers.add(fn);
  return () => flushers.delete(fn);
}

export async function flushAll(): Promise<void> {
  await Promise.allSettled([...flushers].map(async (fn) => fn()));
}

let installed = false;

/** Answers the main process's flush requests. Call once per window. */
export function installFlush(): void {
  if (installed || !hasBridge()) return;
  installed = true;
  bridge().onFlush(flushAll);
}
