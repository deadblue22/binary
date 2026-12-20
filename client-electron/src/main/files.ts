// Files in the client's settings folder (BINARY_ELECTRON_DIR or
// ~/Library/Application Support/Binary Electron): JSON read and atomic write,
// private (0600) where the Swift client keeps them so. Renderers reach these
// only through the `files:*` IPC calls, and only for the names listed here.

import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** File name -> whether it is private (0600). servers.json is not here: tokens never go to a renderer. */
export const CLIENT_FILES: Record<string, boolean> = {
  'appearance.json': false,
  'sidebar.json': false,
  'shortcuts.json': false,
  'drafts.json': true,
  'projects.json': false,
  'projects-sync.json': false,
  'new-session.json': false,
};

/** Files the main process owns and writes itself (appearance.ts, shortcuts.ts): renderers change them through their own IPC calls, never `files:write`. */
export const MAIN_OWNED_FILES: ReadonlySet<string> = new Set(['appearance.json', 'shortcuts.json']);

export function writeAtomic(path: string, data: string, mode = 0o644): void {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, data, { mode });
  chmodSync(tmp, mode);
  renameSync(tmp, path);
}

export class ClientFiles {
  readonly dir: string;
  constructor(dir: string) {
    this.dir = dir;
  }

  private path(name: string): string {
    if (!(name in CLIENT_FILES)) throw new Error(`not a client file: ${name}`);
    return join(this.dir, name);
  }

  /** The parsed JSON, or undefined when missing or unreadable. */
  read(name: string): unknown {
    const p = this.path(name);
    try {
      return JSON.parse(readFileSync(p, 'utf8'));
    } catch {
      return undefined;
    }
  }

  write(name: string, value: unknown): void {
    const p = this.path(name);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    writeAtomic(p, JSON.stringify(value, null, 2) + '\n', CLIENT_FILES[name] ? 0o600 : 0o644);
  }
}
