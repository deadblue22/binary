// "Show in Sidebar" per server (SessionOrganizer.hiddenServers): stored as
// `hiddenServers` in sidebar.json, shared by the Settings window and the
// sidebar's own menu. The last visible server can't be hidden. Hidden
// servers stay connected; only the sidebar leaves them out.
//
// sidebar.json has many other keys (the sidebar package's); this module only
// merges its own key (bridge.patchFile), and anything that rewrites the
// whole file must carry `hiddenServers` over (or patch its keys too).

import { signal } from '@preact/signals';
import { bridge, hasBridge } from '../ui/bridge.ts';

export const hiddenServers = signal<ReadonlySet<string>>(new Set());

function adopt(file: unknown): void {
  const list = (file as { hiddenServers?: unknown } | undefined)?.hiddenServers;
  const next = new Set(Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : []);
  const cur = hiddenServers.peek();
  if (next.size !== cur.size || [...next].some((x) => !cur.has(x))) hiddenServers.value = next;
}

/** Reads sidebar.json and follows changes other windows make. */
export async function initServerVisibility(): Promise<void> {
  if (!hasBridge()) return;
  const b = bridge();
  b.onFileChanged((name, value) => name === 'sidebar.json' && adopt(value));
  adopt(await b.readFile('sidebar.json'));
}

export function isServerHidden(id: string): boolean {
  return hiddenServers.value.has(id);
}

/** Whether `id` may be hidden: it is shown, and another server among `all` stays shown. */
export function canHideServer(id: string, all: readonly string[], hidden: ReadonlySet<string> = hiddenServers.value): boolean {
  return !hidden.has(id) && all.some((x) => x !== id && !hidden.has(x));
}

/** The hidden set after showing or hiding `id`; unchanged when that would hide the last visible server. */
export function nextHidden(hidden: ReadonlySet<string>, id: string, hide: boolean, all: readonly string[]): ReadonlySet<string> {
  if (hide) {
    if (!all.some((x) => x !== id && !hidden.has(x))) return hidden;
    return new Set([...hidden, id]);
  }
  if (!hidden.has(id)) return hidden;
  const out = new Set(hidden);
  out.delete(id);
  return out;
}

export function setServerHidden(id: string, hide: boolean, all: readonly string[]): void {
  const next = nextHidden(hiddenServers.peek(), id, hide, all);
  if (next === hiddenServers.peek()) return;
  hiddenServers.value = next;
  // As the Swift client stores it: sorted, and no key when nothing is hidden.
  if (hasBridge()) void bridge().patchFile('sidebar.json', { hiddenServers: next.size ? [...next].sort() : undefined });
}
