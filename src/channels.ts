/**
 * The IPC channel names between the main process and the window's preload (after the reference app's
 * ipc/channels.ts), in one place so the two sides can't drift.
 */
export const IPC = {
    /** Crash page: start the server again. */
    retry: 'forge:retry',
    /** Crash page: copy the failure and the server's last output. */
    copyLog: 'forge:copy-log',
    /** Crash page / Help: open the logs folder. */
    openLogs: 'forge:open-logs',
    /** Crash page / Help: open the releases page in the browser. */
    openReleases: 'forge:open-releases',
    /** Main → page: an application menu action (`open-settings`, `open-about`). */
    menuAction: 'forge:menu-action',
    /** Page → main: the theme Forge shows (`light`, `dark`, `system`), for the native window controls. */
    setTheme: 'forge:set-theme',
    /** Page → main (sync): whether the window is full screen (macOS: the traffic-light inset). */
    getFullscreenState: 'forge:get-fullscreen-state',
    /** Main → page: the window entered or left full screen (macOS). */
    fullscreenState: 'forge:fullscreen-state',
    /** Main → page: the updater's state, on every change (updates/desktop-updates.ts). */
    updateState: 'forge:update-state',
    /** Page → main: the updater's state now. */
    updateGetState: 'forge:update-get-state',
    /** Page → main: check for an update. */
    updateCheck: 'forge:update-check',
    /** Page → main: download the offered update. */
    updateDownload: 'forge:update-download',
    /** Page → main: install the downloaded update and restart (optionally only a given version). */
    updateInstall: 'forge:update-install',
} as const;
