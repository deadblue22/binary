// Preload (sandboxed, context-isolated). Exposes a few main-process calls
// for the server list and forwards the network process's MessagePort to the
// page. No tokens are ever readable from the page: they go in once when the
// user adds a server and stay in the main and network processes.

import { contextBridge, ipcRenderer } from 'electron';

ipcRenderer.on('net-port', (e) => {
  // MessagePorts cross from the isolated world to the page through postMessage.
  window.postMessage('binary:net-port', window.location.origin, e.ports);
});

contextBridge.exposeInMainWorld('binary', {
  platform: process.platform,
  addServer: (s: { name: string; url: string; token: string }) => ipcRenderer.invoke('servers:add', s),
  testServer: (s: { url: string; token: string }) => ipcRenderer.invoke('servers:test', s),
  removeServer: (id: string) => ipcRenderer.invoke('servers:remove', id),
  readFile: (name: string) => ipcRenderer.invoke('files:read', name),
  writeFile: (name: string, value: unknown) => ipcRenderer.invoke('files:write', name, value),
});
