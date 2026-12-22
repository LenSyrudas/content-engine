const { contextBridge, ipcRenderer } = require('electron');

// Narrow desktop bridge for the models install-location picker only. The page can
// ask the main process to show the native folder dialog and nothing else — no
// free-form channel access. contextIsolation, sandbox, and nodeIntegration stay
// exactly as configured in desktop/main.cjs; browser development without Electron
// simply has no window.contentEngine and the UI disables its picker there.
contextBridge.exposeInMainWorld('contentEngine', {
  selectLocalServicesFolder: () => ipcRenderer.invoke('content-engine:select-local-services-folder'),
});