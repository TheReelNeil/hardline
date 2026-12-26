'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('hardline', {
  platform: process.platform,
  state: () => ipcRenderer.invoke('state'),
  onState: (fn) => ipcRenderer.on('state', (_e, s) => fn(s)),
  onToast: (fn) => ipcRenderer.on('toast', (_e, t) => fn(t)),
  addDialog: () => ipcRenderer.invoke('add-dialog'),
  addFiles: (files) => ipcRenderer.invoke('add-paths', Array.from(files).map((f) => webUtils.getPathForFile(f)).filter(Boolean)),
  remove: (name) => ipcRenderer.invoke('remove', name),
  restore: (id) => ipcRenderer.invoke('restore', id),
  binDelete: (id) => ipcRenderer.invoke('bin-delete', id),
  open: (name) => ipcRenderer.invoke('open', name),
  openFolder: () => ipcRenderer.invoke('open-folder'),
  moveOut: (name) => ipcRenderer.invoke('move-out', name),
  dragOut: (name) => ipcRenderer.send('drag-out', name),
  set: (key, value) => ipcRenderer.invoke('set', key, value),
  setLocal: (key, value) => ipcRenderer.invoke('set-local', key, value),
  setMini: (on) => ipcRenderer.invoke('set-mini', on),
  pair: (accept) => ipcRenderer.invoke('pair', accept),
  unpair: () => ipcRenderer.invoke('unpair'),
  thumb: (name) => ipcRenderer.invoke('thumb', name),
  undo: (id) => ipcRenderer.invoke('restore', id),
});
