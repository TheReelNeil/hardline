'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('hardline', {
  platform: process.platform,
  state: () => ipcRenderer.invoke('state'),
  onState: (fn) => ipcRenderer.on('state', (_e, s) => fn(s)),
  onToast: (fn) => ipcRenderer.on('toast', (_e, t) => fn(t)),
  addDialog: () => ipcRenderer.invoke('add-dialog'),
  // One file at a time: a whole list of dropped files does not survive being handed across to this side.
  pathFor: (file) => { try { return webUtils.getPathForFile(file) || ''; } catch (e) { return ''; } },
  addPaths: (paths) => ipcRenderer.invoke('add-paths', paths),
  remove: (name) => ipcRenderer.invoke('remove', name),
  restore: (id) => ipcRenderer.invoke('restore', id),
  binDelete: (id) => ipcRenderer.invoke('bin-delete', id),
  open: (name) => ipcRenderer.invoke('open', name),
  openFolder: () => ipcRenderer.invoke('open-folder'),
  moveOut: (name) => ipcRenderer.invoke('move-out', name),
  dragOut: (name) => ipcRenderer.send('drag-out', name),
  set: (key, value) => ipcRenderer.invoke('set', key, value),
  setLocal: (key, value) => ipcRenderer.invoke('set-local', key, value),
  testSpeed: () => ipcRenderer.invoke('test-speed'),
  setMini: (on) => ipcRenderer.invoke('set-mini', on),
  pair: (accept) => ipcRenderer.invoke('pair', accept),
  unpair: () => ipcRenderer.invoke('unpair'),
  thumb: (name) => ipcRenderer.invoke('thumb', name),
  undo: (id) => ipcRenderer.invoke('restore', id),
});
