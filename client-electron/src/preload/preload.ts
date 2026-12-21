// Preload (sandboxed, context-isolated). Exposes a few main-process calls
// (shared/bridge.ts) and forwards the network process's MessagePort to the
// page. No tokens are ever readable from the page: they go in when the user
// adds or edits a server and stay in the main and network processes.

import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type { Bridge } from '../shared/bridge.ts';

ipcRenderer.on('net-port', (e) => {
  // MessagePorts cross from the isolated world to the page through postMessage.
  window.postMessage('binary:net-port', window.location.origin, e.ports);
});

function listen<A extends unknown[]>(channel: string, fn: (...a: A) => void): () => void {
  const h = (_e: IpcRendererEvent, ...a: unknown[]) => fn(...(a as A));
  ipcRenderer.on(channel, h);
  return () => ipcRenderer.removeListener(channel, h);
}

const bridge: Bridge = {
  platform: process.platform,
  // Fixed when built (src/build-flags.d.ts): false in the production bundle.
  testHooks: __BINARY_TEST_BUILD__,
  addServer: (s) => ipcRenderer.invoke('servers:add', s),
  updateServer: (id, s) => ipcRenderer.invoke('servers:update', id, s),
  removeServer: (id) => ipcRenderer.invoke('servers:remove', id),
  moveServer: (id, to) => ipcRenderer.invoke('servers:move', id, to),
  testServer: (s) => ipcRenderer.invoke('servers:test', s),
  localServer: () => ipcRenderer.invoke('servers:local'),
  importLocalServer: () => ipcRenderer.invoke('servers:import-local'),
  hasNativeBackup: () => ipcRenderer.invoke('servers:native-available'),
  previewNativeServers: () => ipcRenderer.invoke('servers:native-preview'),
  importNativeServers: (ids) => ipcRenderer.invoke('servers:native-import', ids),
  readFile: (name) => ipcRenderer.invoke('files:read', name),
  writeFile: (name, value) => ipcRenderer.invoke('files:write', name, value),
  patchFile: (name, patch) => ipcRenderer.invoke('files:patch', name, patch),
  onFileChanged: (fn) => listen('files:changed', fn),
  getAppearance: () => ipcRenderer.invoke('appearance:get'),
  setAppearance: (patch) => ipcRenderer.invoke('appearance:set', patch),
  onAppearance: (fn) => listen('appearance', fn),
  onPerformanceSample: (fn) => listen('perf:sample', fn),
  showMenu: (items, at) => ipcRenderer.invoke('ui:menu', items, at),
  messageBox: (spec) => ipcRenderer.invoke('ui:message-box', spec),
  openSettings: (tab, addServer) => ipcRenderer.invoke('settings:open', tab, addServer),
  onSettingsTab: (fn) => listen('settings:tab', fn),
  getShortcuts: () => ipcRenderer.invoke('shortcuts:get'),
  setShortcuts: (o) => ipcRenderer.invoke('shortcuts:set', o),
  onShortcuts: (fn) => listen('shortcuts', fn),
  setRecording: (on) => ipcRenderer.invoke('shortcuts:recording', on),
  reportActions: (states) => ipcRenderer.send('actions:states', states),
  forwardAction: (id) => ipcRenderer.send('actions:forward', id),
  onMenuAction: (fn) => listen('menu:action', fn),
  reportSelection: (ref) => ipcRenderer.send('shell:selection', ref),
  initialSelection: () => ipcRenderer.invoke('shell:initial-selection'),
  onSelect: (fn) => listen('shell:select', fn),
  onFlush: (fn) =>
    listen('shell:flush', (id: number) => {
      void fn().finally(() => ipcRenderer.send('shell:flushed', id));
    }),
  pickFiles: (extensions) => ipcRenderer.invoke('composer:pick', extensions),
  readFiles: (paths) => ipcRenderer.invoke('composer:read', paths),
  clipboardFilePaths: () => ipcRenderer.invoke('composer:clipboard-paths'),
  decodeImage: (bytes) => ipcRenderer.invoke('composer:decode-image', bytes),
  copyText: (text) => ipcRenderer.invoke('composer:copy', text),
  showInFolder: (path) => ipcRenderer.invoke('ui:show-in-folder', path),
  copyImage: (data) => ipcRenderer.invoke('image:copy', data),
  openImage: (data, ext) => ipcRenderer.invoke('image:open', data, ext),
  openExternal: (url) => ipcRenderer.invoke('links:open-external', url),
  openPreview: (server, session, path, cwd) => ipcRenderer.invoke('preview:open', server, session, path, cwd),
  closePreview: (grant) => ipcRenderer.invoke('preview:close', grant),
  previewExternal: (grant, how) => ipcRenderer.invoke('preview:external', grant, how),
  githubIssue: (repository, number, pull) => ipcRenderer.invoke('github:issue', repository, number, pull),
};

contextBridge.exposeInMainWorld('binary', bridge);
