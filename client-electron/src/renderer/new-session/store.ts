// The window's project store, on the client files, and (main window only)
// its sync with the servers through their layouts.

import { net } from '../state/servers.ts';
import { bridge, exposeForTests, hasBridge } from '../ui/bridge.ts';
import { MEMORY_FILE, PROJECTS_FILE, ProjectStore, ProjectSync, SYNC_FILE } from './projects.ts';

export const projects = new ProjectStore({
  read: (name) => (hasBridge() ? bridge().readFile(name) : Promise.resolve(undefined)),
  write: (name, value) => (hasBridge() ? bridge().writeFile(name, value) : Promise.resolve()),
});

let started = false;

/** Loads the store and follows other windows' writes; `sync` (the main window) also follows and updates the servers' copies. */
export function startProjects(opts: { sync: boolean }): Promise<void> {
  if (started) return projects.load();
  started = true;
  if (hasBridge()) {
    bridge().onFileChanged((name, value) => {
      if (name === PROJECTS_FILE || name === MEMORY_FILE || name === SYNC_FILE) void projects.load().then(() => projects.adoptFile(name, value));
    });
  }
  if (opts.sync) {
    const sync = new ProjectSync(projects, (server, u) => net.call.putLayout(server, u));
    net.on((m) => {
      if (m.t === 'global' && m.ev.type === 'layout') {
        const l = m.ev.layout;
        void projects.load().then(() => sync.layout(m.server, l));
      }
    });
  }
  return projects.load();
}

// For end-to-end tests (no secrets here).
if (__BINARY_TEST_BUILD__ && typeof window !== 'undefined') exposeForTests({ __binaryProjects: projects, __binaryNet: net });
