const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('sourcePicker', {
  onSources: callback => ipcRenderer.on('luma:source-list', (_event, sources) => callback(sources)),
  select: index => ipcRenderer.send('luma:choose-source', index),
  cancel: () => ipcRenderer.send('luma:cancel-source')
});
