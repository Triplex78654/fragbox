// Pont sécurisé entre l'interface et le processus principal.
const { contextBridge, ipcRenderer } = require('electron');

const call = async (ch, ...args) => {
  const r = await ipcRenderer.invoke(ch, ...args);
  if (!r.ok) throw new Error(r.error);
  return r.data;
};

const ON = ['rec:status', 'rec:clip', 'rec:error', 'rec:clipping', 'lib:item', 'cs2:log', 'cs2:matches', 'cs2:guard', 'progress', 'update:state', 'cs2:qr', 'cs2:ranks', 'map3d:progress'];

contextBridge.exposeInMainWorld('fragbox', {
  call,
  on(ch, fn) {
    if (!ON.includes(ch)) return () => {};
    const h = (_e, data) => fn(data);
    ipcRenderer.on(ch, h);
    return () => ipcRenderer.removeListener(ch, h);
  }
});
