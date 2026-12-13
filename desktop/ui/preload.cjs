// Only for the app's own start and help pages (ui/*.html), never for Bagman's pages or any website.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("bagmanDesktop", {
  info: () => ipcRenderer.invoke("desktop:info"),
  startFresh: () => ipcRenderer.invoke("desktop:start-fresh"),
  retry: () => ipcRenderer.invoke("desktop:retry"),
  openLog: () => ipcRenderer.invoke("desktop:open-log"),
  onStatus: (fn) => ipcRenderer.on("desktop:status", (_e, text) => fn(String(text))),
});
