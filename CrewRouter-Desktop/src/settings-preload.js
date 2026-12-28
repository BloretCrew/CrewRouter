'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const updatesApi = Object.freeze({
  getUpdateState: () => ipcRenderer.invoke('desktop:get-update-state'),
  setUpdateConfig: (config) => ipcRenderer.invoke('desktop:set-update-config', config),
  checkUpdate: () => ipcRenderer.invoke('desktop:check-update'),
  quitAndInstall: () => ipcRenderer.invoke('desktop:quit-and-install'),
  openUpdateExternal: (url) => ipcRenderer.invoke('desktop:open-update-external', url),
  onUpdateEvent: (callback) => {
    const listener = (_event, updateState) => callback(updateState);
    ipcRenderer.on('desktop:update-event', listener);
    return () => ipcRenderer.removeListener('desktop:update-event', listener);
  },
});

contextBridge.exposeInMainWorld('desktopUpdates', updatesApi);
contextBridge.exposeInMainWorld('crewrouterDesktop', Object.freeze({
  getDesktopSettings: () => ipcRenderer.invoke('desktop:get-settings'),
  saveDesktopSettings: (settings) => ipcRenderer.invoke('desktop:save-settings', settings),
  renameProfile: (id, name) => ipcRenderer.invoke('desktop:rename-profile', id, name),
  deleteProfile: (id) => ipcRenderer.invoke('desktop:delete-profile', id),
  stopLocal: () => ipcRenderer.invoke('desktop:stop-local'),
  restartLocal: () => ipcRenderer.invoke('desktop:restart-local'),
  getDiagnostics: () => ipcRenderer.invoke('desktop:get-diagnostics'),
  ...updatesApi,
}));
