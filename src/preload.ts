import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import { IPC } from './channels.ts';

/**
 * The window's preload (sandboxed): a narrow bridge, nothing else (.plans/forge-desktop.md §4.11). Forge's page learns
 * it runs in the desktop app (forge-app's lib/desktop.ts) and receives the menu's actions; the crash page gets its
 * buttons; the updater's state and commands (D5, the reference app's getUpdateState / checkForUpdate / downloadUpdate /
 * installUpdate / onUpdateState) drive Forge's update button and Settings › About.
 */
contextBridge.exposeInMainWorld('forgeDesktop', {
    host: 'desktop',
    platform: process.platform,
    /** Starts the server again after the crash page. */
    retry: () => ipcRenderer.invoke(IPC.retry),
    /** Copies the failure and the server's last output. */
    copyLog: () => ipcRenderer.invoke(IPC.copyLog),
    /** Opens the logs folder. */
    openLogs: () => ipcRenderer.invoke(IPC.openLogs),
    /** Opens the releases page in the browser. */
    openReleases: () => ipcRenderer.invoke(IPC.openReleases),
    /**
     * Tells the app which theme the page shows, so the window controls and background match.
     * @param theme light, dark or system
     */
    setTheme: (theme: string) => ipcRenderer.invoke(IPC.setTheme, theme),
    /** Whether the window is full screen (macOS hides the traffic lights then). */
    getWindowFullscreenState: () => ipcRenderer.sendSync(IPC.getFullscreenState) === true,
    /**
     * Subscribes to full-screen changes (macOS).
     * @param listener called with the new state
     * @returns the unsubscribe
     */
    onWindowFullscreenStateChange: (listener: (fullscreen: boolean) => void) => {
        const wrapped = (_e: IpcRendererEvent, fullscreen: unknown) => {
            if (typeof fullscreen === 'boolean') listener(fullscreen);
        };
        ipcRenderer.on(IPC.fullscreenState, wrapped);
        return () => ipcRenderer.removeListener(IPC.fullscreenState, wrapped);
    },
    /** The updater's state now. */
    getUpdateState: () => ipcRenderer.invoke(IPC.updateGetState),
    /** Checks for an update; resolves with whether a check ran and the state after it. */
    checkForUpdate: () => ipcRenderer.invoke(IPC.updateCheck),
    /** Downloads the offered update (progress arrives through onUpdateState). */
    downloadUpdate: () => ipcRenderer.invoke(IPC.updateDownload),
    /**
     * Installs the downloaded update and restarts the app.
     * @param expectedVersion install only this downloaded version
     */
    installUpdate: (expectedVersion?: string) => ipcRenderer.invoke(IPC.updateInstall, expectedVersion),
    /**
     * Subscribes to the updater's state.
     * @param listener called with each new state
     * @returns the unsubscribe
     */
    onUpdateState: (listener: (state: unknown) => void) => {
        const wrapped = (_e: IpcRendererEvent, state: unknown) => {
            if (typeof state === 'object' && state !== null) listener(state);
        };
        ipcRenderer.on(IPC.updateState, wrapped);
        return () => ipcRenderer.removeListener(IPC.updateState, wrapped);
    },
    /**
     * Subscribes to the application menu's actions.
     * @param listener called with the action name
     * @returns the unsubscribe
     */
    onMenuAction: (listener: (action: string) => void) => {
        const wrapped = (_e: IpcRendererEvent, action: unknown) => {
            if (typeof action === 'string') listener(action);
        };
        ipcRenderer.on(IPC.menuAction, wrapped);
        return () => ipcRenderer.removeListener(IPC.menuAction, wrapped);
    },
});
