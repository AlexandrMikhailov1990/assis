const {contextBridge,ipcRenderer}=require('electron');
contextBridge.exposeInMainWorld('lumaRecording',{
  start:()=>ipcRenderer.invoke('luma:record-start'),
  append:buffer=>ipcRenderer.invoke('luma:record-append',buffer),
  finish:()=>ipcRenderer.invoke('luma:record-finish')
});

contextBridge.exposeInMainWorld('lumaWindows',{openScenes:token=>ipcRenderer.invoke('luma:open-scene-panel',token)});
