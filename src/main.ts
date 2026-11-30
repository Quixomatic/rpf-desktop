import {
    app,
    BrowserWindow,
    clipboard,
    dialog,
    ipcMain,
    Menu,
    nativeTheme,
    screen,
    shell,
    session,
    type IpcMainInvokeEvent,
} from 'electron';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { confirmHolder, readForgeLock, type ForgeLock } from '@quixomatic/forge-core/forge-lock.ts';
import { askHandoff, describeHolder, enterLink, readForgeKeys } from '../../rpforge/src/commands/forge-host.ts';
import { DeepLinkQueue, findDeepLinkArg, type DeepLink } from './activation.ts';
import { BackendManager, type ConflictHolder, type ReadyInfo } from './backend.ts';
import { IPC } from './channels.ts';
import { APP_IDENTITY, RELEASES_URL } from './config.ts';
import { runProbe } from './dev-probe.ts';
import { resolveLayout } from './environment.ts';
import { openDesktopLog } from './logs.ts';
import { buildMenuTemplate, nextZoomLevel } from './menu.ts';
import { errorPage, loadingPage, windowTitle } from './pages.ts';
import { discoverShellEnv } from './shell-env.ts';
import {
    getInitialWindowBackgroundColor,
    getWindowTitleBarOptions,
    isDesktopTheme,
    macosWindowButtonPosition,
} from './window-chrome.ts';
import {
    initialBounds,
    MIN_WINDOW_SIZE,
    normalizeBounds,
    readWindowState,
    writeWindowState,
    type WindowState,
} from './window-state.ts';

/**
 * The Forge desktop app's main process (.plans/forge-desktop.md §4.2, D2), after the reference app's desktop main:
 * one instance, one window (state remembered), the application menu, `rpforge://` deep links, the shell environment
 * for GUI launches, external links in the system browser, the desktop log, and a crash page. The Forge server runs as
 * a child of this same binary (backend.ts): rpf's own `rpf forge` startup, so the app and npm `rpf forge` share one
 * code path, one rpf home and one lock. D5 adds the updater.
 */

/** The rpf home shared with npm rpf (RPFORGE_HOME overrides, as everywhere in rpf). */
const HOME = process.env.RPFORGE_HOME || join(homedir(), '.rpforge');

// Tests and side-by-side runs can keep Electron's own profile (window state, caches) out of the user's AppData.
if (process.env.FORGE_DESKTOP_USER_DATA) app.setPath('userData', resolve(process.env.FORGE_DESKTOP_USER_DATA));
app.setName(APP_IDENTITY.productName);
if (process.platform === 'win32') app.setAppUserModelId(APP_IDENTITY.appId);

const log = openDesktopLog(join(HOME, 'logs'), !app.isPackaged);
process.on('uncaughtException', (e) => log.write(`main: uncaught ${e.stack || e}`));
process.on('unhandledRejection', (e) => log.write(`main: unhandled rejection ${(e as Error)?.stack || e}`));

/** Where rpf and its native parts are (environment.ts). */
const layout = resolveLayout({
    packaged: app.isPackaged,
    platform: process.platform,
    arch: process.arch,
    resourcesPath: process.resourcesPath,
    appPath: app.getAppPath(),
    devDir: __dirname,
    rpfOverride: process.env.FORGE_DESKTOP_RPF,
});

/** The bundled rpf's version (About, the log). */
const RPF_VERSION = (() => {
    try {
        return String(JSON.parse(readFileSync(join(layout.rpfRoot, 'package.json'), 'utf8')).version || '');
    } catch {
        return '';
    }
})();

let win: BrowserWindow | null = null;
let backend: BackendManager | null = null;
let current: ReadyInfo | null = null;
let quitting = false;
/** The last failure's text, for the crash page's Copy log button. */
let lastFailure = '';

/** Links that arrive before the server is ready wait here (macOS sends the launch link before `ready`). */
const deepLinks = new DeepLinkQueue();
const launchLink = findDeepLinkArg(process.argv);
if (launchLink) deepLinks.push(launchLink);
app.on('open-url', (e, url) => {
    if (deepLinks.push(url)) e.preventDefault();
    focusWindow();
});

/* ================================ Window ================================ */

/** The saved window state's file (the app's own userData, not the shared rpf home). */
const windowStateFile = () => join(app.getPath('userData'), 'window-state.json');

/**
 * Creates the one window: the saved frame when it still fits a display, sandboxed, no Node in the page, navigation
 * locked to Forge's origin, every other link in the system browser.
 * @returns the window
 */
function createWindow(): BrowserWindow {
    const saved = readWindowState(windowStateFile());
    const displays = (() => {
        try {
            return screen.getAllDisplays().map((d) => d.bounds);
        } catch {
            return [];
        }
    })();
    const bounds = initialBounds(saved.bounds, displays);
    const w = new BrowserWindow({
        ...bounds,
        minWidth: MIN_WINDOW_SIZE.width,
        minHeight: MIN_WINDOW_SIZE.height,
        title: APP_IDENTITY.productName,
        show: false,
        autoHideMenuBar: true,
        ...(process.platform === 'darwin' ? { disableAutoHideCursor: true } : {}),
        backgroundColor: getInitialWindowBackgroundColor(nativeTheme.shouldUseDarkColors),
        // The packaged app's executable carries the icon; an unpackaged run shows the brand mark instead of Electron's.
        ...(app.isPackaged || process.platform === 'darwin'
            ? {}
            : { icon: join(__dirname, '..', 'resources', 'icon.png') }),
        // No system title bar (window-chrome.ts): the page's header is the title bar.
        ...getWindowTitleBarOptions(nativeTheme.shouldUseDarkColors, process.platform),
        webPreferences: {
            contextIsolation: true,
            sandbox: true,
            nodeIntegration: false,
            // A hidden window's throttled renderer stalls its first paint.
            backgroundThrottling: false,
            preload: join(__dirname, 'preload.cjs'),
        },
    });
    if (saved.maximized && saved.bounds === bounds) w.maximize();
    if (process.platform === 'darwin') {
        w.on('enter-full-screen', () => w.webContents.send(IPC.fullscreenState, true));
        w.on('leave-full-screen', () => {
            syncMacosWindowButtons(w);
            w.webContents.send(IPC.fullscreenState, false);
        });
    }
    w.once('ready-to-show', () => w.show());
    trackWindowState(w, saved);

    // Only Forge's own pages in this window; every other link opens in the system browser.
    w.webContents.on('will-navigate', (e, url) => {
        if (current && sameOrigin(url, current.url)) return;
        e.preventDefault();
        openExternal(url);
    });
    w.webContents.setWindowOpenHandler(({ url }) => {
        openExternal(url);
        return { action: 'deny' };
    });
    // Chromium asks before handing a link to an OS protocol handler, and allows it when nothing answers: external
    // links go through openExternal only.
    w.webContents.session.setPermissionRequestHandler((_c, permission, cb) => cb(permission !== 'openExternal'));
    w.webContents.on('render-process-gone', (_e, details) => {
        log.write(`window: the page's process ended (${details.reason}); reloading`);
        if (details.reason !== 'clean-exit' && !w.isDestroyed()) w.webContents.reload();
    });
    // The page titles itself for a browser tab ("rpf forge · <project>"); the window says the app's name instead.
    w.on('page-title-updated', (e, title) => {
        e.preventDefault();
        w.setTitle(windowTitle(title));
    });
    w.on('closed', () => {
        if (win === w) win = null;
    });
    void w.loadURL(loadingPage('Starting Forge…'));
    return w;
}

/**
 * Re-centers the macOS traffic lights in the top bar (the bar scales with the page zoom; the buttons don't).
 * @param w the window
 */
function syncMacosWindowButtons(w: BrowserWindow): void {
    if (w.isDestroyed() || w.isFullScreen()) return;
    w.setWindowButtonPosition(macosWindowButtonPosition(w.webContents.getZoomFactor()));
}

/**
 * Follows a theme change (the system's, or the page's own choice through setTheme): the background and the window
 * controls' symbol color.
 */
function syncWindowAppearance(): void {
    for (const w of BrowserWindow.getAllWindows()) {
        if (w.isDestroyed()) continue;
        w.setBackgroundColor(getInitialWindowBackgroundColor(nativeTheme.shouldUseDarkColors));
        const { titleBarOverlay } = getWindowTitleBarOptions(nativeTheme.shouldUseDarkColors, process.platform);
        if (typeof titleBarOverlay === 'object') w.setTitleBarOverlay(titleBarOverlay);
    }
}

/**
 * Saves the window's frame on move/resize (debounced) and on close. A minimized window reports a stale frame on some
 * systems (Windows: -32000), so it keeps the last one seen; a maximized or full-screen window saves its normal frame.
 * @param w the window
 * @param saved what was saved before (kept until the window really changes)
 */
function trackWindowState(w: BrowserWindow, saved: WindowState): void {
    let last: WindowState = saved;
    let timer: NodeJS.Timeout | null = null;
    const read = (): WindowState => {
        if (w.isDestroyed() || w.isMinimized()) return last;
        const maximized = w.isMaximized();
        const b = maximized || w.isFullScreen() ? w.getNormalBounds() : w.getBounds();
        last = { bounds: normalizeBounds(b) ?? last.bounds, maximized };
        return last;
    };
    const flush = () => {
        if (timer) clearTimeout(timer);
        timer = null;
        writeWindowState(windowStateFile(), read());
    };
    const schedule = () => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(flush, 500);
    };
    for (const ev of ['resize', 'move', 'maximize', 'unmaximize'] as const) w.on(ev as 'resize', schedule);
    w.on('close', flush);
}

/**
 * True when two URLs share an origin.
 * @param a a URL
 * @param b another URL
 */
function sameOrigin(a: string, b: string): boolean {
    try {
        return new URL(a).origin === new URL(b).origin;
    } catch {
        return false;
    }
}

/**
 * Opens a web or mail link in the system's handler (anything else, such as file: or other apps' schemes, is dropped).
 * @param url the link
 */
function openExternal(url: string): void {
    if (/^(https?:\/\/|mailto:)/i.test(url)) void shell.openExternal(url);
}

/**
 * Shows Forge in the window: sets the run and CSRF cookies on Forge's origin (so the key never appears in a URL, as
 * the plan's §4.11 asks) and loads the page.
 * @param info the server's ready message
 * @param path the page to show (default: the one the server named)
 */
async function showForge(info: ReadyInfo, path = info.path): Promise<void> {
    const restartedSamePlace =
        current && current.url === info.url && win && sameOrigin(win.webContents.getURL(), info.url);
    current = info;
    const cookies = session.defaultSession.cookies;
    await cookies.set({ url: info.url, name: 'forge_run', value: info.run, httpOnly: true, sameSite: 'strict' });
    await cookies.set({ url: info.url, name: 'forge_csrf', value: info.csrf, httpOnly: false, sameSite: 'strict' });
    if (!win) win = createWindow();
    // After a crash restart on the same port the open page reconnects by itself; only a new origin needs a load.
    if (restartedSamePlace) return;
    await win.loadURL(info.url + path);
}

/**
 * Brings the window forward, optionally at a Forge page (a hand-off from `rpf forge`, a deep link, a second launch).
 * @param path the Forge page, or undefined to only focus
 */
function focusWindow(path?: string): void {
    if (!app.isReady() || quitting) return;
    if (!win) {
        win = createWindow();
        if (current) void win.loadURL(current.url + (path || current.path));
    } else if (path && current) void win.loadURL(current.url + path);
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
}

/**
 * True when the window shows Forge itself (not the starting or crash page), so page actions can go to it.
 */
function forgeShown(): boolean {
    return !!(win && current && sameOrigin(win.webContents.getURL(), current.url));
}

/* ================================ Deep links ================================ */

/**
 * Acts on a deep link once the server is ready: focus (at a page), or open a project folder through the server's own
 * hand-off endpoint (it registers the project and tells this app to focus on it, the same path `rpf forge <dir>` takes).
 * @param link the parsed link
 */
async function handleDeepLink(link: DeepLink): Promise<void> {
    log.write(`deep link: ${link.kind}${link.kind === 'open' ? ` ${link.dir}` : link.path ? ` ${link.path}` : ''}`);
    if (link.kind === 'focus' || !current) {
        focusWindow(link.kind === 'focus' ? link.path : undefined);
        return;
    }
    try {
        await askHandoff(HOME, current.port, { open: link.dir, focus: true });
    } catch (e) {
        focusWindow();
        await dialog.showMessageBox({
            type: 'error',
            title: APP_IDENTITY.productName,
            message: "Forge couldn't open that folder.",
            detail: `${link.dir}\n\n${(e as Error).message}`,
        });
    }
}

/**
 * Registers `rpforge://` with the OS for this app. The installed app always does (macOS also has it in Info.plist);
 * an unpackaged run only with FORGE_DESKTOP_REGISTER_PROTOCOL=1, so dev runs never take the scheme from an installed
 * copy.
 */
function registerProtocol(): void {
    try {
        if (app.isPackaged) app.setAsDefaultProtocolClient(APP_IDENTITY.scheme);
        else if (process.env.FORGE_DESKTOP_REGISTER_PROTOCOL === '1')
            app.setAsDefaultProtocolClient(APP_IDENTITY.scheme, process.execPath, [resolve(__dirname, '..')]);
    } catch (e) {
        log.write(`deep links: couldn't register ${APP_IDENTITY.scheme}:// (${(e as Error).message})`);
    }
}

/* ================================ Menu ================================ */

/** Installs the application menu (menu.ts). */
function installMenu(): void {
    const template = buildMenuTemplate(process.platform, APP_IDENTITY.productName, {
        openSettings: () => {
            focusWindow();
            if (forgeShown()) win!.webContents.send(IPC.menuAction, 'open-settings');
        },
        openAbout: () => {
            if (process.platform === 'darwin') return app.showAboutPanel();
            focusWindow();
            if (forgeShown()) win!.webContents.send(IPC.menuAction, 'open-about');
        },
        checkForUpdates: () => void explainUpdates(),
        openLogs: () => void shell.openPath(log.dir),
        openReleases: () => void shell.openExternal(RELEASES_URL),
        contents: (command) => {
            if (!win || win.isDestroyed()) return;
            if (command === 'toggleDevTools') win.webContents.toggleDevTools();
            else if (command === 'forceReload') win.webContents.reloadIgnoringCache();
            else win.webContents.reload();
        },
        zoom: (direction) => {
            if (!win || win.isDestroyed()) return;
            win.webContents.setZoomLevel(nextZoomLevel(win.webContents.getZoomLevel(), direction));
            if (process.platform === 'darwin') syncMacosWindowButtons(win);
        },
        pasteAsText: () => win?.webContents.pasteAndMatchStyle(),
    });
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
    app.setAboutPanelOptions({
        applicationName: APP_IDENTITY.productName,
        applicationVersion: app.getVersion(),
        version: RPF_VERSION ? `rpf ${RPF_VERSION}` : '',
        copyright: APP_IDENTITY.author,
    });
}

/** Help › Check for Updates... until the app's own updater lands (D5): says so, and offers the releases page. */
async function explainUpdates(): Promise<void> {
    const { response } = await dialog.showMessageBox({
        type: 'info',
        title: 'Updates unavailable',
        message: 'Automatic updates are not available right now.',
        detail: `This version of ${APP_IDENTITY.productName} (${app.getVersion()}, rpf ${RPF_VERSION || 'unknown'}) doesn't update itself yet. New versions are on the releases page.`,
        buttons: ['Open releases page', 'OK'],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
    });
    if (response === 0) void shell.openExternal(RELEASES_URL);
}

/* ================================ Existing Forge (D1 hand-off) ================================ */

/** What to do about a Forge that already runs for this rpf home. */
type ExistingChoice = 'start' | 'quit';

/**
 * Handles a Forge that already holds the lock (.plans/forge-desktop.md §4.3): a browser-mode `rpf forge` can move
 * into the app (it stops, the app's server takes over the same projects and chats) or keep running in the browser
 * (the app opens its tab and quits). A desktop holder means another copy of the app with a different profile (the
 * single-instance lock covers the usual case): it is reported and this one quits.
 * @param holder the live holder
 * @returns whether to start the app's own server
 */
async function resolveExisting(holder: ForgeLock | ConflictHolder): Promise<ExistingChoice> {
    if (holder.kind === 'desktop') {
        await dialog.showMessageBox({
            type: 'info',
            title: APP_IDENTITY.productName,
            message: 'Forge is already running in another copy of the app.',
            detail: `It uses the same projects and chats (${HOME}): ${describeHolder(holder as ForgeLock)}.`,
        });
        return 'quit';
    }
    // Unpacked dev runs can answer the dialog up front (the spike's and tests' unattended runs): move, browser, quit.
    const preset = app.isPackaged ? -1 : ['move', 'browser', 'quit'].indexOf(process.env.FORGE_DESKTOP_HANDOFF || '');
    const { response } =
        preset >= 0
            ? { response: preset }
            : await dialog.showMessageBox({
                  type: 'question',
                  title: APP_IDENTITY.productName,
                  message: 'Forge is already running in your browser.',
                  detail:
                      `${describeHolder(holder as ForgeLock)} uses the same projects and chats, and only one Forge can write ` +
                      'them at a time. Move it into the app (the browser Forge stops and the app takes over), or keep using it ' +
                      'in the browser.',
                  buttons: ['Move it into the app', 'Keep using the browser', 'Quit'],
                  defaultId: 0,
                  cancelId: 2,
                  noLink: true,
              });
    if (response === 0 && holder.port) {
        try {
            await askHandoff(HOME, holder.port, { quit: true });
        } catch (e) {
            log.write(`hand-off: the browser Forge refused to stop: ${(e as Error).message}`);
            await dialog.showMessageBox({
                type: 'error',
                title: APP_IDENTITY.productName,
                message: "The browser Forge didn't stop.",
                detail: `${(e as Error).message}\n\nStop it in its terminal (Ctrl+C), then open the app again.`,
            });
            return 'quit';
        }
        // Its lock goes when its process exits (it closes dev servers and Chrome first).
        const until = Date.now() + 20_000;
        while (readForgeLock(HOME) && Date.now() < until) await new Promise((r) => setTimeout(r, 200));
        log.write('hand-off: the browser Forge stopped; starting the app server');
        return 'start';
    }
    if (response === 1 && holder.port) {
        try {
            void shell.openExternal(enterLink(readForgeKeys(HOME, holder.port), '/'));
        } catch (e) {
            log.write(`hand-off: couldn't open the browser Forge: ${(e as Error).message}`);
        }
    }
    return 'quit';
}

/* ================================ Boot ================================ */

/** Starts the app: the existing-Forge check, the window, the shell environment, the server. */
async function boot(): Promise<void> {
    log.write(
        `${APP_IDENTITY.productName} ${app.getVersion()} starting (Electron ${process.versions.electron}, Node ${process.versions.node}, ` +
            `rpf ${RPF_VERSION || '?'} at ${layout.rpfRoot}, ${app.isPackaged ? 'packaged' : 'unpackaged'})`
    );
    installMenu();
    registerProtocol();
    const existing = readForgeLock(HOME);
    if (existing) {
        const live = await confirmHolder(HOME, existing);
        if (live && (await resolveExisting(live)) === 'quit') {
            quitting = true;
            app.quit();
            return;
        }
    }
    win = createWindow();
    if (!existsSync(layout.entry)) {
        lastFailure = `rpf's CLI is missing: ${layout.entry}`;
        void win.loadURL(errorPage(lastFailure, 'Build it: bun run build in packages/rpforge.'));
        return;
    }
    // A GUI launch doesn't get the terminal's PATH: ask the user's shell once (shell-env.ts), within a few seconds.
    const shellEnv = await discoverShellEnv(process.platform, process.env).catch((e) => {
        log.write(`shell env: discovery failed (${(e as Error).message})`);
        return { env: {} as Record<string, string>, source: 'failed' };
    });
    log.write(
        `shell env: ${shellEnv.source}; ${Object.keys(shellEnv.env).join(', ') || 'nothing'} merged` +
            (layout.esbuildBinary ? `; esbuild at ${layout.esbuildBinary}` : '')
    );
    backend = new BackendManager({
        executable: process.execPath,
        entry: layout.entry,
        env: {
            ...shellEnv.env,
            RPFORGE_HOME: HOME,
            ...(layout.esbuildBinary ? { ESBUILD_BINARY_PATH: layout.esbuildBinary } : {}),
        },
        bootstrap: { appVersion: app.getVersion() },
        onOutput: (line, stream) => log.write(`[server ${stream}] ${line}`),
    });
    backend.on('ready', (info: ReadyInfo) => {
        log.write(`server ready on ${info.url} (pid ${info.pid})`);
        void showForge(info).then(() => deepLinks.ready((l) => void handleDeepLink(l)));
        if (!app.isPackaged && process.env.FORGE_DESKTOP_PROBE && win)
            void runProbe(win, info, process.env.FORGE_DESKTOP_PROBE, log.write);
    });
    backend.on('focus', (path: string) => focusWindow(path));
    backend.on('restart', (r: { attempt: number; delayMs: number; code: number | null }) => {
        deepLinks.pause();
        log.write(`server exited (code ${r.code}); restart ${r.attempt} in ${r.delayMs} ms`);
    });
    backend.on('conflict', async (holder: ConflictHolder) => {
        // Another Forge took the lock between our check and the server's start.
        deepLinks.pause();
        log.write(`server found another Forge: ${describeHolder(holder as ForgeLock)}`);
        if ((await resolveExisting(holder)) === 'start') backend?.start();
        else {
            quitting = true;
            app.quit();
        }
    });
    backend.on('failed', (f: { reason: string; output: string }) => {
        deepLinks.pause();
        log.write(`server failed: ${f.reason}`);
        lastFailure = `${f.reason}\n\n${f.output}`;
        if (!win) win = createWindow();
        void win.loadURL(errorPage(f.reason, f.output));
    });
    backend.start();
}

/**
 * True when an IPC call comes from this app's window (the bridge is the window's; nothing else should call it).
 * @param e the IPC event
 */
const fromWindow = (e: IpcMainInvokeEvent) => !!win && e.sender === win.webContents;

ipcMain.handle(IPC.retry, (e) => {
    if (!fromWindow(e)) return;
    void win?.loadURL(loadingPage('Starting Forge…'));
    backend?.start();
});
ipcMain.handle(IPC.copyLog, (e) => {
    if (fromWindow(e)) clipboard.writeText(lastFailure || (backend?.tail.join('\n') ?? ''));
});
ipcMain.handle(IPC.openLogs, (e) => {
    if (fromWindow(e)) void shell.openPath(log.dir);
});
ipcMain.handle(IPC.openReleases, (e) => {
    if (fromWindow(e)) void shell.openExternal(RELEASES_URL);
});
// The page's theme choice drives the native parts (window controls, background), as the reference app's setTheme.
ipcMain.handle(IPC.setTheme, (e, theme: unknown) => {
    if (fromWindow(e) && isDesktopTheme(theme)) nativeTheme.themeSource = theme;
});
ipcMain.on(IPC.getFullscreenState, (e) => {
    e.returnValue = !!win && !win.isDestroyed() && win.isFullScreen();
});
nativeTheme.on('updated', syncWindowAppearance);

if (!app.requestSingleInstanceLock()) {
    app.quit();
} else {
    // A second launch of the app focuses this one; on Windows and Linux its deep link arrives here.
    app.on('second-instance', (_e, argv) => {
        const link = findDeepLinkArg(argv);
        focusWindow();
        if (link) deepLinks.push(link);
    });
    app.whenReady().then(boot, (e) => log.write(`boot failed: ${(e as Error).stack}`));
    app.on('window-all-closed', () => {
        // macOS apps stay running without windows (the Dock icon brings one back); elsewhere closing it quits.
        if (process.platform !== 'darwin') app.quit();
    });
    app.on('activate', () => {
        if (app.isReady() && !win && !quitting) focusWindow();
    });
    app.on('before-quit', (e) => {
        if (!backend || backend.pid === undefined || quitting) return;
        // The ordered stop: the server closes its children and releases the lock, then the app exits.
        e.preventDefault();
        quitting = true;
        log.write('quitting: stopping the server');
        void backend.stop().then(() => {
            log.write('server stopped');
            app.quit();
        });
    });
}
