const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('loopback', {
  pcm: (buf) => ipcRenderer.send('loopback:pcm', buf),
  state: (s) => ipcRenderer.send('loopback:state', s)
});
