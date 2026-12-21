// Bridge between the benchmark page and the benchmark host in the main process.
import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('host', {
  config: () => ipcRenderer.invoke('bench:config'),
  metrics: () => ipcRenderer.invoke('bench:metrics'),
  clock: () => ipcRenderer.invoke('bench:clock'),
  glass: () => ipcRenderer.invoke('bench:glass'),
  click: (x: number, y: number) => ipcRenderer.invoke('bench:click', x, y),
  scrollGesture: (x: number, y: number, dy: number, speed: number) => ipcRenderer.invoke('bench:scrollGesture', x, y, dy, speed),
  resize: (dw: number) => ipcRenderer.invoke('bench:resize', dw),
  shot: (name: string) => ipcRenderer.invoke('bench:shot', name),
  done: (result: unknown) => ipcRenderer.invoke('bench:done', result),
  log: (...args: unknown[]) => ipcRenderer.send('bench:log', args.map(String).join(' ')),
  onPerfSample: (fn: (s: unknown) => void) => {
    const h = (_e: unknown, s: unknown) => fn(s);
    ipcRenderer.on('perf:sample', h);
    return () => ipcRenderer.removeListener('perf:sample', h);
  },
});
