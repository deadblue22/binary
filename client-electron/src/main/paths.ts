// Where the app keeps its files and where it looks for the local binaryd.
// Both are overridable so development and tests never touch real settings:
//   BINARY_ELECTRON_DIR  settings folder (default ~/Library/Application Support/Binary, which
//                        migrate.ts takes over from the native app at first launch; with this
//                        set, nothing is migrated)
//   BINARY_HOME          the local binaryd's state folder holding server.json (default ~/.binary,
//                        the same variable binaryd uses)

import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export function settingsDir(appData: string, appName = 'Binary', env: NodeJS.ProcessEnv = process.env): string {
  return env.BINARY_ELECTRON_DIR ? resolve(env.BINARY_ELECTRON_DIR) : join(appData, appName);
}

export function binaryHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.BINARY_HOME ? resolve(env.BINARY_HOME) : join(homedir(), '.binary');
}
