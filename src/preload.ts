import { contextBridge, ipcRenderer } from 'electron';

/**
 * The window's preload (sandboxed): a narrow bridge, nothing else. Forge's page learns it runs in the desktop app;
 * the crash page gets Retry and Copy log. D2/D5 add update, folder dialogs and reveal here (.plans/forge-desktop.md
 * §4.11: a minimal preload).
 */
contextBridge.exposeInMainWorld('forgeDesktop', {
    host: 'desktop',
    platform: process.platform,
    /** Starts the server again after the crash page. */
    retry: () => ipcRenderer.invoke('forge:retry'),
    /** Copies the failure and the server's last output. */
    copyLog: () => ipcRenderer.invoke('forge:copy-log'),
});
