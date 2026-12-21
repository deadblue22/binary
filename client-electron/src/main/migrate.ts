// The settings folder at first launch of the app named "Binary" (it was
// "Binary Electron" before it replaced the native macOS app, whose folder,
// ~/Library/Application Support/Binary, it now uses).
//
// The folder this app owns holds a marker, client.json
// ({ "app": "electron", "version": …, "created": … }). Before anything opens
// a file in it (Chromium's profile data included), migrateSettings() brings
// <appData>/Binary to a folder with that marker, one atomic rename at a time,
// re-reading the state after each step:
//
//   1. <appData>/Binary has the marker: done.
//   2. <appData>/Binary exists without it (the native app's data): renamed to
//      "Binary (macOS app backup YYYY-MM-DD)" (" 2", " 3"… when taken). Never
//      deleted. An empty folder is removed instead (it holds nothing).
//   3. No <appData>/Binary and <appData>/Binary Electron exists: the marker is
//      written into "Binary Electron" first, then that folder is renamed to
//      "Binary". The rename is the commit: a crash before it leaves "Binary
//      Electron" to be moved next time; after it, the marker is already there,
//      so the folder is never taken for the native app's.
//   4. Neither: an empty "Binary" with the marker (first run: This Mac is
//      discovered from ~/.binary/server.json as before).
//
// Every step is a rename (or a new folder) of whole folders on one volume, so
// a crash at any point leaves both data sets intact under one of their names,
// and the next launch resumes from what it finds. A second launch racing the
// first sees its renames fail (ENOENT, ENOTEMPTY) and re-reads the state.
//
// Moving folders under a running app would let it write into the wrong one
// (the native app would rewrite servers.json in its own format), so main.ts
// first asks runningBlockers() and, while the native Binary or Binary Electron
// runs, asks the user to quit them instead of migrating.

import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';

export const MARKER = 'client.json';
/** The name the app had before it was "Binary", the folder it migrates from: "Binary Electron" ("Binary Electron Test" for the test bundle). */
export function legacyName(name: string): string | undefined {
  return name.startsWith('Binary') ? name.replace(/^Binary/, 'Binary Electron') : undefined;
}
/** "Binary (macOS app backup 2026-12-21)", "… 2026-12-21 2)". */
export const BACKUP_PATTERN = /^(.+) \(macOS app backup (\d{4}-\d{2}-\d{2})(?: (\d+))?\)$/;

export interface Marker {
  app: 'electron';
  version: string;
  created: string;
  /** The folder this one was moved from, when it was. */
  migratedFrom?: string;
}

export interface MigrateOptions {
  appData: string;
  /** The folder's name: "Binary" ("Binary Test" for the test bundle). */
  name: string;
  /** The legacy folder's name; default legacyName(name). */
  legacy?: string;
  version: string;
  now?: () => Date;
  /** Called before each step with its name ('backup', 'mark-legacy', 'move-legacy', 'remove-empty', 'create'): tests throw here to stop midway. */
  beforeStep?: (step: string) => void;
}

export interface MigrateResult {
  dir: string;
  /** What was done, in order, as log lines. Empty when the folder was already this app's. */
  actions: string[];
  /** The native app's folder, renamed, when this run renamed it. */
  backup?: string;
  /** The legacy folder this run moved into place. */
  movedFrom?: string;
}

/** Whether `dir` holds this app's marker. */
export function hasMarker(dir: string): boolean {
  try {
    const m = JSON.parse(readFileSync(join(dir, MARKER), 'utf8')) as Partial<Marker>;
    return !!m && m.app === 'electron';
  } catch {
    return false;
  }
}

export function writeMarker(dir: string, version: string, now: Date, migratedFrom?: string): void {
  const m: Marker = { app: 'electron', version, created: now.toISOString(), ...(migratedFrom ? { migratedFrom } : {}) };
  const file = join(dir, MARKER);
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(m, null, 2) + '\n', { mode: 0o644 });
  chmodSync(tmp, 0o644);
  renameSync(tmp, file);
}

type State = 'marked' | 'foreign' | 'empty' | 'missing';

function stateOf(dir: string): State {
  let st;
  try {
    st = lstatSync(dir);
  } catch {
    return 'missing';
  }
  if (!st.isDirectory()) return 'foreign';
  if (hasMarker(dir)) return 'marked';
  try {
    if (readdirSync(dir).length === 0) return 'empty';
  } catch {}
  return 'foreign';
}

function day(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** A backup name under appData nothing has yet. */
export function backupName(appData: string, name: string, now: Date): string {
  const base = `${name} (macOS app backup ${day(now)}`;
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? `${base})` : `${base} ${n})`;
    if (!existsSync(join(appData, candidate))) return candidate;
  }
}

/** Whether migrateSettings() has anything to move (so whether running apps matter). */
export function migrationPending(appData: string, name: string, legacy = legacyName(name)): boolean {
  const s = stateOf(join(appData, name));
  if (s === 'marked') return false;
  return s === 'foreign' || (!!legacy && existsSync(join(appData, legacy)));
}

const RACE = new Set(['ENOENT', 'ENOTEMPTY', 'EEXIST']);

export function migrateSettings(o: MigrateOptions): MigrateResult {
  const legacy = o.legacy ?? legacyName(o.name);
  const now = (o.now ?? (() => new Date()))();
  const dir = join(o.appData, o.name);
  const legacyDir = legacy ? join(o.appData, legacy) : undefined;
  const result: MigrateResult = { dir, actions: [] };
  const step = (s: string) => o.beforeStep?.(s);
  // Each turn makes one change; a lost race costs a turn.
  for (let turn = 0; turn < 16; turn++) {
    const s = stateOf(dir);
    try {
      if (s === 'marked') return result;
      if (s === 'foreign') {
        const name = backupName(o.appData, o.name, now);
        step('backup');
        renameSync(dir, join(o.appData, name));
        result.backup = join(o.appData, name);
        result.actions.push(`renamed the macOS app's "${o.name}" folder to "${name}"`);
        continue;
      }
      if (s === 'empty') {
        step('remove-empty');
        rmdirSync(dir);
        continue;
      }
      // Missing.
      if (legacyDir && stateOf(legacyDir) !== 'missing' && lstatSync(legacyDir).isDirectory()) {
        step('mark-legacy');
        writeMarker(legacyDir, o.version, now, legacy);
        step('move-legacy');
        renameSync(legacyDir, dir);
        result.movedFrom = legacyDir;
        result.actions.push(`moved "${legacy}" to "${o.name}"`);
        continue;
      }
      step('create');
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (!hasMarker(dir)) writeMarker(dir, o.version, now);
      result.actions.push(`created "${o.name}"`);
      return result;
    } catch (err) {
      if (RACE.has((err as NodeJS.ErrnoException).code ?? '')) continue;
      throw err;
    }
  }
  throw new Error(`the settings folder ${dir} kept changing during migration`);
}

/** The newest "Binary (macOS app backup …)" folder under appData, or undefined. */
export function latestBackup(appData: string, name = 'Binary'): string | undefined {
  let names: string[];
  try {
    names = readdirSync(appData);
  } catch {
    return undefined;
  }
  const found = names
    .map((n) => ({ n, m: BACKUP_PATTERN.exec(n) }))
    .filter((x) => x.m && x.m[1] === name)
    .map((x) => ({ n: x.n, key: `${x.m![2]} ${String(Number(x.m![3] ?? 1)).padStart(6, '0')}` }))
    .sort((a, b) => (a.key < b.key ? 1 : a.key > b.key ? -1 : 0));
  for (const f of found) {
    const p = join(appData, f.n);
    try {
      if (lstatSync(p).isDirectory()) return p;
    } catch {}
  }
  return undefined;
}

export interface Blocker {
  pid: number;
  /** 'native': the Swift Binary.app; 'legacy': Binary Electron.app. */
  kind: 'native' | 'legacy';
  path: string;
}

/**
 * Apps that would still write to the folders being moved, from
 * `ps -axww -o pid=,ppid=,comm=` output: a Binary Electron main process, or
 * another ".app/Contents/MacOS/Binary" that is not an Electron app, told by
 * the process itself rather than the bundle on disk (a native app still
 * running from dist/Binary.app after `make app` put this app's bundle there):
 * an Electron main process has helper children from its bundle's Frameworks.
 */
export function runningBlockers(ps: string, self: number): Blocker[] {
  const procs: { pid: number; ppid: number; path: string }[] = [];
  for (const line of ps.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (m) procs.push({ pid: Number(m[1]), ppid: Number(m[2]), path: m[3] });
  }
  const out: Blocker[] = [];
  for (const { pid, path } of procs) {
    if (pid === self) continue;
    if (path.endsWith('.app/Contents/MacOS/Binary Electron')) {
      out.push({ pid, kind: 'legacy', path });
      continue;
    }
    if (!path.endsWith('.app/Contents/MacOS/Binary')) continue;
    const frameworks = path.slice(0, -'MacOS/Binary'.length) + 'Frameworks/';
    const electron = procs.some((c) => c.ppid === pid && c.path.startsWith(frameworks) && c.path.includes(' Helper'));
    if (!electron) out.push({ pid, kind: 'native', path });
  }
  return out;
}
