import type { MenuItemConstructorOptions } from 'electron';

/**
 * The application menu (after the reference app's DesktopApplicationMenu): the macOS app menu, File, Edit, View,
 * Window, Help. Its rules carry over:
 *
 * - Cmd/Ctrl+W never closes the window (in Forge it belongs to the page);
 * - View's reload, DevTools and zoom act on the app's own page, not whatever has focus;
 * - Settings... (Cmd/Ctrl+,) is sent to the page, which opens its Settings modal;
 * - Check for Updates... checks with the app's updater and answers in a native dialog (download, restart, or why
 *   updates are off).
 *
 * The template is built from plain handlers so it can be checked without Electron.
 */

/** What the menu's items do (main.ts wires them). */
export interface MenuHandlers {
    openSettings(): void;
    openAbout(): void;
    checkForUpdates(): void;
    openLogs(): void;
    openReleases(): void;
    /** Reload, force reload, DevTools on the app's page. */
    contents(command: 'reload' | 'forceReload' | 'toggleDevTools'): void;
    zoom(direction: 'in' | 'out' | 'reset'): void;
    pasteAsText(): void;
}

/**
 * Builds the menu template.
 * @param platform the OS (macOS gets the app menu and Close Window; others get Settings and Exit under File)
 * @param appName the product name
 * @param h the handlers
 * @returns the template for Menu.buildFromTemplate
 */
export function buildMenuTemplate(
    platform: NodeJS.Platform,
    appName: string,
    h: MenuHandlers
): MenuItemConstructorOptions[] {
    const mac = platform === 'darwin';
    const template: MenuItemConstructorOptions[] = [];
    if (mac)
        template.push({
            label: appName,
            submenu: [
                { label: `About ${appName}`, click: () => h.openAbout() },
                { label: 'Check for Updates...', click: () => h.checkForUpdates() },
                { type: 'separator' },
                { label: 'Settings...', accelerator: 'CmdOrCtrl+,', click: () => h.openSettings() },
                { type: 'separator' },
                { role: 'services' },
                { type: 'separator' },
                { role: 'hide', label: `Hide ${appName}` },
                { role: 'hideOthers' },
                { role: 'unhide' },
                { type: 'separator' },
                { role: 'quit', label: `Quit ${appName}` },
            ],
        });
    template.push(
        {
            label: 'File',
            submenu: [
                ...(mac
                    ? []
                    : [
                          { label: 'Settings...', accelerator: 'CmdOrCtrl+,', click: () => h.openSettings() },
                          { type: 'separator' as const },
                      ]),
                // Cmd/Ctrl+W belongs to the page; it must never close the window.
                mac
                    ? { label: 'Close Window', click: (_i, w) => w?.close() }
                    : { role: 'quit', label: platform === 'win32' ? 'Exit' : 'Quit' },
            ],
        },
        {
            label: 'Edit',
            submenu: [
                { role: 'undo' },
                { role: 'redo' },
                { type: 'separator' },
                { role: 'cut' },
                { role: 'copy' },
                { role: 'paste' },
                { label: 'Paste as Text', accelerator: 'CmdOrCtrl+Shift+V', click: () => h.pasteAsText() },
                { role: 'delete' },
                { type: 'separator' },
                { role: 'selectAll' },
            ],
        },
        {
            label: 'View',
            submenu: [
                { label: 'Reload', accelerator: 'CmdOrCtrl+R', click: () => h.contents('reload') },
                { label: 'Force Reload', accelerator: 'Shift+CmdOrCtrl+R', click: () => h.contents('forceReload') },
                {
                    label: 'Toggle Developer Tools',
                    accelerator: mac ? 'Alt+Command+I' : 'Ctrl+Shift+I',
                    click: () => h.contents('toggleDevTools'),
                },
                { type: 'separator' },
                { label: 'Actual Size', accelerator: 'CmdOrCtrl+0', click: () => h.zoom('reset') },
                { label: 'Zoom In', accelerator: 'CmdOrCtrl+=', click: () => h.zoom('in') },
                { label: 'Zoom In', accelerator: 'CmdOrCtrl+Plus', visible: false, click: () => h.zoom('in') },
                { label: 'Zoom Out', accelerator: 'CmdOrCtrl+-', click: () => h.zoom('out') },
                // Keypad codes don't match the number-row accelerators.
                { label: 'Actual Size', accelerator: 'CmdOrCtrl+num0', visible: false, click: () => h.zoom('reset') },
                { label: 'Zoom In', accelerator: 'CmdOrCtrl+numadd', visible: false, click: () => h.zoom('in') },
                { label: 'Zoom Out', accelerator: 'CmdOrCtrl+numsub', visible: false, click: () => h.zoom('out') },
                { type: 'separator' },
                { role: 'togglefullscreen' },
            ],
        },
        {
            // Electron's default Window submenu adds a Ctrl+W close off macOS, so it's spelled out.
            role: 'windowMenu',
            submenu: [
                { role: 'minimize' },
                { role: 'zoom' },
                ...(mac ? [{ type: 'separator' as const }, { role: 'front' as const }] : []),
            ],
        },
        {
            role: 'help',
            submenu: [
                { label: 'Check for Updates...', click: () => h.checkForUpdates() },
                { type: 'separator' },
                { label: 'Open Logs Folder', click: () => h.openLogs() },
                { label: 'Releases', click: () => h.openReleases() },
                ...(mac
                    ? []
                    : [{ type: 'separator' as const }, { label: `About ${appName}`, click: () => h.openAbout() }]),
            ],
        }
    );
    return template;
}

/** Zoom steps (Chromium's zoom levels: 0 is 100%, each step about 20%). */
export const ZOOM_STEP = 0.5;
export const ZOOM_LIMITS = { min: -3, max: 3 } as const;

/**
 * The next zoom level.
 * @param level the current level
 * @param direction in, out or reset
 */
export function nextZoomLevel(level: number, direction: 'in' | 'out' | 'reset'): number {
    if (direction === 'reset') return 0;
    const next = level + (direction === 'in' ? ZOOM_STEP : -ZOOM_STEP);
    return Math.min(ZOOM_LIMITS.max, Math.max(ZOOM_LIMITS.min, next));
}
