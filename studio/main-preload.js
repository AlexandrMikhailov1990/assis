const {contextBridge,ipcRenderer}=require('electron');
contextBridge.exposeInMainWorld('lumaRecording',{
  start:()=>ipcRenderer.invoke('luma:record-start'),
  append:buffer=>ipcRenderer.invoke('luma:record-append',buffer),
  finish:()=>ipcRenderer.invoke('luma:record-finish')
});

contextBridge.exposeInMainWorld('lumaWindows',{openScenes:token=>ipcRenderer.invoke('luma:open-scene-panel',token)});

// A small, read-only platform identifier; never expose Node APIs to the page.
contextBridge.exposeInMainWorld('lumaPlatform', process.platform);
