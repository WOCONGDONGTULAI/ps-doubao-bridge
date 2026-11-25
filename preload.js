const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('dy', {
  ping: () => ipcRenderer.invoke('ps:ping'),
  exportSelection: () => ipcRenderer.invoke('ps:export'),
  place: (payload) => ipcRenderer.invoke('ps:place', payload),
  runFlow: (payload) => ipcRenderer.invoke('flow:run', payload),
  onStep: (cb) => {
    const h = (_e, msg) => cb(msg);
    ipcRenderer.on('flow:step', h);
    return () => ipcRenderer.removeListener('flow:step', h);
  },
  writeDebug: (name, content) => ipcRenderer.invoke('debug:write', name, content),
  log: (msg) => ipcRenderer.invoke('debug:log', msg),
  // Electron 32+ 移除了 File.path，改由 webUtils 取真实路径
  pathForFile: (file) => {
    try { return webUtils.getPathForFile(file); } catch (e) { return ''; }
  },
});
