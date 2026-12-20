// Settings → Servers → "Import Servers from Binary…": the native app's
// servers (servers.json in its settings folder, mode 0600:
// [{id, name, url, token}]) added to this app's list. The file is read only
// when the user chooses that action, never at start or in the background.
//
// - The page gets names and addresses only (`preview`); tokens go from that
//   file to this app's servers.json inside the main process.
// - A server already here (the same id, or the same address) is listed and
//   left as it is; the others are added at the end of the list, each with its
//   id from the native app, so anything keyed by server id lines up.
// - Where the native app's folder is: ~/Library/Application Support/Binary;
//   in a development or test build BINARY_ELECTRON_IMPORT_DIR can point
//   elsewhere (main.ts passes no environment in the production bundle).

import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { ServerConfig } from '../shared/protocol.ts';
import type { ImportCandidate, ImportPreview } from '../shared/bridge.ts';
import { tr } from '../shared/i18n.ts';

export interface NativeServer {
  id: string;
  name: string;
  url: string;
  token: string;
}

/** The native app's settings folder. */
export function nativeDir(appData: string, override?: string): string {
  return override ? resolve(override) : join(appData, 'Binary');
}

/** The servers in <dir>/servers.json that have an id, an address and a token (the first of a repeated id). */
export function readNativeServers(dir: string): { ok: true; file: string; servers: NativeServer[] } | { ok: false; error: string } {
  const file = join(dir, 'servers.json');
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return { ok: false, error: code === 'ENOENT' ? tr('Binary has no saved servers on this Mac ({0} is missing).', file) : tr('{0} could not be read ({1}).', file, code ?? String(err)) };
  }
  let list: unknown;
  try {
    list = JSON.parse(raw);
  } catch {
    return { ok: false, error: tr('{0} is not a server list.', file) };
  }
  if (!Array.isArray(list)) return { ok: false, error: tr('{0} is not a server list.', file) };
  const seen = new Set<string>();
  const servers: NativeServer[] = [];
  for (const x of list) {
    if (!x || typeof x !== 'object') continue;
    const s = x as Record<string, unknown>;
    if (typeof s.id !== 'string' || !s.id.trim() || typeof s.url !== 'string' || !s.url.trim() || typeof s.token !== 'string' || !s.token.trim()) continue;
    if (seen.has(s.id)) continue;
    seen.add(s.id);
    servers.push({ id: s.id, name: typeof s.name === 'string' ? s.name.trim() : '', url: s.url.trim(), token: s.token.trim() });
  }
  return { ok: true, file, servers };
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/** An address as compared for "already here": scheme, host (loopback names as one), port, path without a trailing slash. */
export function addressKey(url: string): string {
  try {
    const u = new URL(url.trim());
    const host = LOOPBACK.has(u.hostname) ? 'loopback' : u.hostname.toLowerCase();
    const port = u.port || (u.protocol === 'https:' ? '443' : '80');
    return `${u.protocol}//${host}:${port}${u.pathname.replace(/\/+$/, '')}`;
  } catch {
    return url.trim().toLowerCase();
  }
}

/** Each server found, and whether it is already here (by id, else by address). */
export function planImport(existing: readonly Pick<ServerConfig, 'id' | 'url'>[], found: readonly NativeServer[]): ImportCandidate[] {
  const ids = new Set(existing.map((s) => s.id));
  const addresses = new Set(existing.map((s) => addressKey(s.url)));
  const out: ImportCandidate[] = [];
  for (const s of found) {
    const key = addressKey(s.url);
    const present = ids.has(s.id) ? 'id' : addresses.has(key) ? 'address' : false;
    out.push({ id: s.id, name: s.name, url: s.url, present });
    // Two native entries for one address: the first is the one added.
    if (!present) addresses.add(key);
  }
  return out;
}

/** What the page sees: names and addresses, never a token. */
export function preview(existing: readonly ServerConfig[], dir: string): ImportPreview {
  const r = readNativeServers(dir);
  if (!r.ok) return r;
  return { ok: true, file: r.file, servers: planImport(existing, r.servers) };
}

/** The servers to add for the ids the user confirmed, read again from the file (still not present, still in it). */
export function toImport(existing: readonly ServerConfig[], dir: string, ids: readonly string[]): { ok: true; add: NativeServer[] } | { ok: false; error: string } {
  const r = readNativeServers(dir);
  if (!r.ok) return r;
  const want = new Set(ids);
  const plan = new Map(planImport(existing, r.servers).map((c) => [c.id, c]));
  return { ok: true, add: r.servers.filter((s) => want.has(s.id) && plan.get(s.id)?.present === false) };
}
