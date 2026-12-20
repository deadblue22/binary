// Where the port keeps its files and where it looks for the local binaryd.
// Both are overridable so development and tests never touch real settings:
//   BINARY_ELECTRON_DIR  settings folder (default ~/Library/Application Support/Binary Electron;
//                        never the Swift client's ~/Library/Application Support/Binary)
//   BINARY_HOME          the local binaryd's state folder holding server.json (default ~/.binary,
//                        the same variable binaryd and the Swift client use)

import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export function settingsDir(appData: string, appName = 'Binary Electron', env: NodeJS.ProcessEnv = process.env): string {
  return env.BINARY_ELECTRON_DIR ? resolve(env.BINARY_ELECTRON_DIR) : join(appData, appName);
}

export function binaryHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.BINARY_HOME ? resolve(env.BINARY_HOME) : join(homedir(), '.binary');
}
