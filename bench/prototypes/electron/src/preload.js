// Bridge between the page and the benchmark host in the main process.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("host", {
  config: () => ipcRenderer.invoke("bench:config"),
  metrics: () => ipcRenderer.invoke("bench:metrics"),
  clock: () => ipcRenderer.invoke("bench:clock"),
  glass: () => ipcRenderer.invoke("bench:glass"),
  click: (x, y) => ipcRenderer.invoke("bench:click", x, y),
  scrollGesture: (x, y, dy, speed) => ipcRenderer.invoke("bench:scrollGesture", x, y, dy, speed),
  resize: (dw) => ipcRenderer.invoke("bench:resize", dw),
  shot: (name) => ipcRenderer.invoke("bench:shot", name),
  done: (result) => ipcRenderer.invoke("bench:done", result),
  log: (...args) => ipcRenderer.send("bench:log", args.map(String).join(" ")),
});
