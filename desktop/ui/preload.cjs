// The desktop app's bridge to its own pages. The main process checks who asks: the start buttons answer only the
// start pages (ui/*.html), and updates answer only Bagman's own pages. Bank sign-in windows get no preload at all.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("bagmanDesktop", {
  info: () => ipcRenderer.invoke("desktop:info"),
  startFresh: () => ipcRenderer.invoke("desktop:start-fresh"),
  retry: () => ipcRenderer.invoke("desktop:retry"),
  restore: () => ipcRenderer.invoke("desktop:restore"),
  openLog: () => ipcRenderer.invoke("desktop:open-log"),
  onStatus: (fn) => ipcRenderer.on("desktop:status", (_e, text) => fn(String(text))),
  updates: {
    status: () => ipcRenderer.invoke("desktop:update-status"),
    check: () => ipcRenderer.invoke("desktop:update-check"),
    restart: () => ipcRenderer.invoke("desktop:update-restart"),
    onChange: (fn) => {
      const h = (_e, s) => fn(s);
      ipcRenderer.on("desktop:update", h);
      return () => ipcRenderer.removeListener("desktop:update", h);
    },
  },
});
