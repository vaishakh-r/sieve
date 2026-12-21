import { contextBridge, ipcRenderer } from 'electron';
import type { SieveApi } from '../shared/api';

const api: SieveApi = {
  invoke: (channel, ...args) => ipcRenderer.invoke(channel, ...args),
  onFlows: (cb) => {
    const listener = (_e: unknown, flows: Parameters<typeof cb>[0]) => cb(flows);
    ipcRenderer.on('flows', listener);
    return () => ipcRenderer.off('flows', listener);
  },
  onBreakpoints: (cb) => {
    const listener = (_e: unknown, list: Parameters<typeof cb>[0]) => cb(list);
    ipcRenderer.on('breakpoints', listener);
    return () => ipcRenderer.off('breakpoints', listener);
  },
  onAccess: (cb) => {
    const listener = (_e: unknown, list: Parameters<typeof cb>[0]) => cb(list);
    ipcRenderer.on('access', listener);
    return () => ipcRenderer.off('access', listener);
  },
  onMenu: (cb) => {
    const listener = (_e: unknown, action: string) => cb(action);
    ipcRenderer.on('menu', listener);
    return () => ipcRenderer.off('menu', listener);
  },
};

contextBridge.exposeInMainWorld('sieve', api);
