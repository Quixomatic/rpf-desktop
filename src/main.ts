import {
    app,
    autoUpdater as electronAutoUpdater,
    BrowserWindow,
    clipboard,
    dialog,
    ipcMain,
    Menu,
    nativeTheme,
    screen,
    shell,
    session,
    systemPreferences,
    type IpcMainInvokeEvent,
    type MediaAccessPermissionRequest,
    type Session,
} from 'electron';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { confirmHolder, readForgeLock, type ForgeLock } from '@quixomatic/rpf-core/forge-lock.ts';
import { askHandoff, describeHolder, enterLink, readForgeKeys } from '@quixomatic/rpf/src/commands/forge-host.ts';
import { DeepLinkQueue, decideOpenLink, findDeepLinkArg, shownPath, type DeepLink } from './activation.ts';
import { awaitHolderExit, BackendManager, type ConflictHolder, type ReadyInfo } from './backend.ts';
import { IPC } from './channels.ts';
import { APP_IDENTITY, RELEASES_URL } from './config.ts';
import { runProbe } from './dev-probe.ts';
import { resolveLayout } from './environment.ts';
import { badgeCss, identityHome, IDENTITY_PACKAGE_FIELD, resolveIdentity } from './identity.ts';
import { openDesktopLog } from './logs.ts';
import { buildMenuTemplate, nextZoomLevel } from './menu.ts';
import { errorPage, loadingPage, windowTitle } from './pages.ts';
import { permissionAllowed, type PermissionAsk } from './permissions.ts';
import { discoverShellEnv } from './shell-env.ts';
import { UpdateService } from './updates/desktop-updates.ts';
import { createElectronUpdater } from './updates/electron-updater.ts';
import { saveRelaunchEnv, takeRelaunchEnv } from './updates/relaunch-env.ts';
import type { RuntimeArch, UpdateState } from './updates/update-machine.ts';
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
 * code path, one rpf home and one lock. The app updates itself (updates/desktop-updates.ts, D5).
 */

/**
 * Which copy this is (identity.ts): the official app, the dev copy (local builds and unpackaged runs) or the updater
 * tests' copy. A packaged build's identity is fixed in its package.json; it names the window, the profile folder, the
 * deep-link scheme, the rpf home and whether the app updates itself.
 */
const IDENTITY = resolveIdentity({
    packaged: app.isPackaged,
    packageField: app.isPackaged ? readAppPackageField(IDENTITY_PACKAGE_FIELD) : undefined,
    env: process.env,
});

/**
 * A field of the app's own package.json (inside app.asar when packaged).
 * @param field the field name
 * @returns its value, or undefined when the file can't be read
 */
function readAppPackageField(field: string): unknown {
    try {
        return JSON.parse(readFileSync(join(app.getAppPath(), 'package.json'), 'utf8'))[field];
    } catch {
        return undefined;
    }
}

/**
 * The installed copy's product name: the packaged package.json's (a side-by-side build has its own, so its profile and
 * files never mix with an installed app's); the identity's when unpackaged ("React Portal Forge Dev" by default).
 */
const PRODUCT_NAME = app.isPackaged ? app.getName() : IDENTITY.productName;
/**
 * After an update the installer starts the new version with the shell's environment: the settings this app was
 * started with (another rpf home, a test profile) come back from the file the old version left (updates/relaunch-env.ts).
 * First, so everything below sees them.
 */
const RELAUNCH_ENV_FILE = join(app.getPath('appData'), PRODUCT_NAME, 'update-relaunch-env.json');
Object.assign(process.env, takeRelaunchEnv(RELAUNCH_ENV_FILE, process.argv, process.env));

/** The rpf home: the identity's (~/.rpforge, or ~/.rpforge-dev for the dev copy); RPFORGE_HOME overrides, as in rpf. */
const HOME = identityHome(IDENTITY, process.env, homedir());

// Electron's own profile (window state, caches) is the copy's: <appData>/<product name>, the same folder Electron picks
// for a packaged app, set explicitly so an unpackaged dev run never lands in the official app's. Tests and side-by-side
// runs can move it with FORGE_DESKTOP_USER_DATA.
app.setPath(
    'userData',
    process.env.FORGE_DESKTOP_USER_DATA
        ? resolve(process.env.FORGE_DESKTOP_USER_DATA)
        : join(app.getPath('appData'), PRODUCT_NAME)
);
app.setName(PRODUCT_NAME);
if (process.platform === 'win32') app.setAppUserModelId(IDENTITY.appId);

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

/** The version as About shows it: "1.0.0", or "1.0.0 (dev)" for a copy with a badge. The updater uses the real one. */
const APP_VERSION_LABEL = IDENTITY.badge ? `${app.getVersion()} (${IDENTITY.badge.toLowerCase()})` : app.getVersion();

let win: BrowserWindow | null = null;
let backend: BackendManager | null = null;
let current: ReadyInfo | null = null;
let quitting = false;
/**
 * The quit's progress (after the reference app's quit state): `waiting` while the server stops, `allowed` once it
 * has (or when the updater owns the quit), so the second before-quit goes through.
 */
let quitPhase: 'running' | 'waiting' | 'allowed' = 'running';
/** When the quit started waiting for the server. */
let quitWaitingSince = 0;
/** Saves the window's bounds now (set by trackWindowState; the quit destroys the window without a close event). */
let flushWindowState: (() => void) | null = null;
/** The updater (configured at boot). */
let updates: UpdateService | null = null;
/** The last failure's text, for the crash page's Copy log button. */
let lastFailure = '';

/** Links that arrive before the server is ready wait here (macOS sends the launch link before `ready`). */
const deepLinks = new DeepLinkQueue(IDENTITY.scheme);
const launchLink = findDeepLinkArg(process.argv, IDENTITY.scheme);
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
        title: IDENTITY.productName,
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
    w.webContents.on('render-process-gone', (_e, details) => {
        log.write(`window: the page's process ended (${details.reason}); reloading`);
        if (details.reason !== 'clean-exit' && !w.isDestroyed()) w.webContents.reload();
    });
    // The page titles itself for a browser tab ("rpf forge · <project>"); the window says the app's name instead.
    w.on('page-title-updated', (e, title) => {
        e.preventDefault();
        w.setTitle(windowTitle(title, IDENTITY.productName));
    });
    // A copy that isn't the official app wears its badge on every page (Forge's and the app's own), so a dev window is
    // never mistaken for the real one. CSS only: nothing runs in the page.
    if (IDENTITY.badge)
        w.webContents.on('dom-ready', () => {
            if (!w.isDestroyed()) void w.webContents.insertCSS(badgeCss(IDENTITY.badge)).catch(() => undefined);
        });
    w.on('closed', () => {
        if (win === w) win = null;
    });
    void w.loadURL(loadingPage('Starting Forge…'));
    return w;
}

/**
 * Answers Chromium's permission questions for a session (permissions.ts): its requests, and the checks it makes without
 * one (reading the clipboard, local fonts, device names), which Electron grants when nothing answers. They cover every
 * page and frame of the session.
 * @param s the window's session
 */
function guardPermissions(s: Session): void {
    const refused = new Set<string>();
    /** Decides, and logs each refusal once, so a feature that needs a new permission is found here and not guessed. */
    const decide = (ask: PermissionAsk): boolean => {
        const ok = permissionAllowed(ask, current?.url ?? null);
        const what = `${ask.permission}${ask.media?.length ? ` (${ask.media.join(', ')})` : ''}${ask.mainFrame ? '' : ' in a frame'}`;
        if (!ok && !refused.has(what)) {
            refused.add(what);
            log.write(`permissions: refused ${what}`);
        }
        return ok;
    };
    s.setPermissionRequestHandler((_c, permission, cb, details) => {
        const media = permission === 'media' ? (details as MediaAccessPermissionRequest) : undefined;
        const ok = decide({
            permission,
            origin: media?.securityOrigin || details.requestingUrl,
            mainFrame: details.isMainFrame,
            media: media?.mediaTypes,
        });
        // macOS asks the person about the microphone once, before voice input records; only for a request we'd grant.
        if (ok && media && process.platform === 'darwin')
            void systemPreferences.askForMediaAccess('microphone').then(cb, () => cb(false));
        else cb(ok);
    });
    s.setPermissionCheckHandler((_c, permission, origin, details) =>
        decide({
            permission,
            origin: origin || details.securityOrigin || details.requestingUrl,
            mainFrame: details.isMainFrame,
            media: details.mediaType ? [details.mediaType] : undefined,
        })
    );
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
    flushWindowState = flush;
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

/** An `open` link is being decided or opened. */
let openLinkBusy = false;

/**
 * The folders of the projects Forge has (its index file), as text: none of them is looked at. An unreadable index means
 * no known project, so a link asks.
 */
function knownProjects(): string[] {
    try {
        const index = JSON.parse(readFileSync(join(HOME, 'projects', 'index.json'), 'utf8'));
        return Object.values<{ path?: unknown }>(index.projects || {})
            .map((p) => p?.path)
            .filter((p): p is string => typeof p === 'string' && p !== '');
    } catch {
        return [];
    }
}

/**
 * Shows a message box on the window, so it can't end up behind it.
 * @param o the message
 * @returns the pressed button's index
 */
async function messageOnWindow(o: Electron.MessageBoxOptions): Promise<number> {
    focusWindow();
    const r = await (win ? dialog.showMessageBox(win, o) : dialog.showMessageBox(o));
    return r.response;
}

/**
 * Acts on a deep link once the server is ready: focus (at a page), or open a project folder through the server's own
 * hand-off endpoint (it registers the project and tells this app to focus on it, the same path `rpf forge <dir>` takes).
 * A folder is judged first (activation.ts decideOpenLink): nothing here or in the server touches it before that.
 * @param link the parsed link
 */
async function handleDeepLink(link: DeepLink): Promise<void> {
    log.write(`deep link: ${link.kind} ${shownPath((link.kind === 'open' ? link.dir : link.path) ?? '')}`.trimEnd());
    if (link.kind === 'focus' || !current) {
        focusWindow(link.kind === 'focus' ? link.path : undefined);
        return;
    }
    // One question at a time: a page that fires links can't stack dialogs (or hide one behind another).
    if (openLinkBusy) {
        log.write('deep link: ignored, another one is being answered');
        return;
    }
    openLinkBusy = true;
    const { port } = current;
    try {
        const outcome = await decideOpenLink(link.dir, {
            known: knownProjects,
            refuse: async (path, kind) => {
                await messageOnWindow({
                    type: 'warning',
                    title: IDENTITY.productName,
                    message:
                        kind === 'network'
                            ? "Forge doesn't open network folders from a link."
                            : "Forge can't open that folder from a link.",
                    detail: `${shownPath(path)}\n\nNothing was opened.`,
                    buttons: ['OK'],
                });
            },
            ask: async (path) =>
                (await messageOnWindow({
                    type: 'warning',
                    title: IDENTITY.productName,
                    message: 'A link wants to open this folder in Forge.',
                    detail:
                        `${shownPath(path)}\n\nForge runs tools in the folders it opens. Open it only if you know this ` +
                        'folder and trust where it came from.',
                    buttons: ['Open folder', 'Cancel'],
                    defaultId: 1,
                    cancelId: 1,
                    noLink: true,
                })) === 0,
            open: async (path) => {
                await askHandoff(HOME, port, { open: path, focus: true });
            },
        });
        log.write(`deep link: ${outcome}`);
    } catch (e) {
        await messageOnWindow({
            type: 'error',
            title: IDENTITY.productName,
            message: "Forge couldn't open that folder.",
            detail: `${shownPath(link.dir)}\n\n${(e as Error).message}`,
        });
    } finally {
        openLinkBusy = false;
    }
}

/**
 * Registers this copy's scheme with the OS (`rpforge://`; the dev copy's is `rpforge-dev://`, so it can never take the
 * official app's links). The installed app does (macOS also has it in Info.plist) unless
 * FORGE_DESKTOP_REGISTER_PROTOCOL=0 (a side-by-side test install must not take the scheme from the user's app); an
 * unpackaged run only with FORGE_DESKTOP_REGISTER_PROTOCOL=1, so dev runs never take the scheme from an installed copy.
 */
function registerProtocol(): void {
    try {
        if (app.isPackaged) {
            if (process.env.FORGE_DESKTOP_REGISTER_PROTOCOL !== '0') app.setAsDefaultProtocolClient(IDENTITY.scheme);
        } else if (process.env.FORGE_DESKTOP_REGISTER_PROTOCOL === '1')
            app.setAsDefaultProtocolClient(IDENTITY.scheme, process.execPath, [resolve(__dirname, '..')]);
    } catch (e) {
        log.write(`deep links: couldn't register ${IDENTITY.scheme}:// (${(e as Error).message})`);
    }
}

/* ================================ Menu ================================ */

/** Installs the application menu (menu.ts). */
function installMenu(): void {
    const template = buildMenuTemplate(process.platform, IDENTITY.productName, {
        openSettings: () => {
            focusWindow();
            if (forgeShown()) win!.webContents.send(IPC.menuAction, 'open-settings');
        },
        openAbout: () => {
            if (process.platform === 'darwin') return app.showAboutPanel();
            focusWindow();
            if (forgeShown()) win!.webContents.send(IPC.menuAction, 'open-about');
        },
        checkForUpdates: () => void checkForUpdatesFromMenu(),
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
        applicationName: IDENTITY.productName,
        applicationVersion: APP_VERSION_LABEL,
        version: RPF_VERSION ? `rpf ${RPF_VERSION}` : '',
        copyright: APP_IDENTITY.author,
    });
}

/* ================================ Updates ================================ */

/**
 * The machine's and this build's CPU (an Intel build under Rosetta updates to the arm64 build).
 */
function runtimeInfo(): {
    hostArch: RuntimeArch;
    appArch: RuntimeArch;
    runningUnderArm64Translation: boolean;
} {
    const appArch: RuntimeArch = process.arch === 'arm64' ? 'arm64' : process.arch === 'x64' ? 'x64' : 'other';
    const translated = process.platform === 'darwin' && app.runningUnderARM64Translation === true;
    return { hostArch: translated ? 'arm64' : appArch, appArch, runningUnderArm64Translation: translated };
}

/**
 * A boolean environment switch (1, true, yes, on).
 * @param v the value
 */
const envFlag = (v: string | undefined) => /^(1|true|yes|on)$/i.test((v || '').trim());

/**
 * Creates the updater and starts it (UpdateService.configure at startup): checks 15 s after start
 * and every 4 h against the GitHub releases feed in app-update.yml, or a local mock feed for tests
 * (FORGE_DESKTOP_MOCK_UPDATES=1, FORGE_DESKTOP_MOCK_UPDATE_SERVER_PORT).
 */
function setupUpdates(): void {
    const write = (level: string, message: string, fields?: Record<string, unknown>) =>
        log.write(
            `updater${level === 'info' ? '' : ` ${level}`}: ${message}${fields ? ` ${JSON.stringify(fields)}` : ''}`
        );
    const port = parseInt(process.env.FORGE_DESKTOP_MOCK_UPDATE_SERVER_PORT || '', 10);
    updates = new UpdateService({
        // electron-updater's own log (feed URLs, download paths, installer arguments) goes to the desktop log too.
        updater: createElectronUpdater({
            info: (m) => log.write(`electron-updater: ${m}`),
            warn: (m) => log.write(`electron-updater warn: ${m}`),
            error: (m) => log.write(`electron-updater error: ${m}`),
        }),
        environment: {
            appVersion: app.getVersion(),
            runtimeInfo: runtimeInfo(),
            isPackaged: app.isPackaged,
            platform: process.platform,
            appUpdateYmlPath: app.isPackaged
                ? join(process.resourcesPath, 'app-update.yml')
                : join(app.getAppPath(), 'dev-app-update.yml'),
            resourcesPath: process.resourcesPath,
            runtimeDir: join(app.getPath('userData'), 'runtime'),
        },
        config: {
            appImagePath: process.env.APPIMAGE?.trim() || undefined,
            disableAutoUpdate: envFlag(process.env.FORGE_DESKTOP_DISABLE_AUTO_UPDATE),
            // The dev copy never updates (it has no feed either): a new local build replaces it.
            identityWithoutUpdates: IDENTITY.updates ? undefined : IDENTITY.productName,
            mockUpdates: envFlag(process.env.FORGE_DESKTOP_MOCK_UPDATES),
            mockUpdateServerPort: port > 0 && port < 65536 ? port : 3000,
        },
        backend: {
            isRunning: () => !!backend?.isRunning(),
            stop: async (o) => {
                await backend?.stop(o);
                // The relaunched version starts from the shell: it gets this run's settings back from this file.
                try {
                    if (saveRelaunchEnv(RELAUNCH_ENV_FILE, process.env))
                        log.write(`updater: saved the launch settings for the relaunch (${RELAUNCH_ENV_FILE})`);
                } catch (e) {
                    log.write(`updater warn: couldn't save the launch settings: ${(e as Error).message}`);
                }
            },
            start: () => backend?.start(),
        },
        quitting: {
            get: () => quitting,
            set: (v) => {
                quitting = v;
            },
        },
        send: (state: UpdateState) => {
            for (const w of BrowserWindow.getAllWindows())
                if (!w.isDestroyed()) w.webContents.send(IPC.updateState, state);
        },
        log: {
            info: (m, f) => write('info', m, f),
            warn: (m, f) => write('warn', m, f),
            error: (m, f) => write('error', m, f),
        },
    });
    updates.configure();
}

/** Help › Check for Updates... (the reference app's checkForUpdatesFromMenu): checks, then answers in a dialog. */
async function checkForUpdatesFromMenu(): Promise<void> {
    if (!updates) return;
    const name = IDENTITY.productName;
    const disabledReason = updates.disabledReason();
    if (disabledReason !== null) {
        log.write(`updater: manual update check requested, but updates are disabled (${disabledReason})`);
        await dialog.showMessageBox({
            type: 'info',
            title: 'Updates unavailable',
            message: 'Automatic updates are not available right now.',
            detail: disabledReason,
            buttons: ['OK'],
        });
        return;
    }
    focusWindow();
    const { state } = await updates.check('menu');
    if (state.status === 'up-to-date') {
        await dialog.showMessageBox({
            type: 'info',
            title: "You're up to date!",
            message: `${name} ${state.currentVersion} is currently the newest version available.`,
            buttons: ['OK'],
        });
    } else if (state.status === 'available') {
        const { response } = await dialog.showMessageBox({
            type: 'info',
            title: 'Update available',
            message:
                state.availableVersion === null
                    ? `A new version of ${name} is available.`
                    : `${name} ${state.availableVersion} is available.`,
            detail: `You're running ${name} ${state.currentVersion}.`,
            buttons: ['Download', 'Later'],
            defaultId: 0,
            cancelId: 1,
        });
        if (response === 0) await updates.download();
    } else if (state.status === 'downloading') {
        await dialog.showMessageBox({
            type: 'info',
            title: 'Update downloading',
            message:
                state.availableVersion === null
                    ? `A new version of ${name} is already downloading.`
                    : `${name} ${state.availableVersion} is already downloading.`,
            buttons: ['OK'],
        });
    } else if (state.status === 'downloaded') {
        const version = state.downloadedVersion ?? state.availableVersion;
        const { response } = await dialog.showMessageBox({
            type: 'info',
            title: 'Update ready',
            message:
                version === null
                    ? `A new version of ${name} is ready to install.`
                    : `${name} ${version} is ready to install.`,
            detail: `${name} will restart to install it. Any running tasks will be interrupted.`,
            buttons: ['Restart', 'Later'],
            defaultId: 0,
            cancelId: 1,
        });
        if (response === 0) await updates.install();
    } else if (state.status === 'error') {
        await dialog.showMessageBox({
            type: 'warning',
            title: 'Update check failed',
            message: 'Could not check for updates.',
            detail: state.message ?? 'An unknown error occurred. Please try again later.',
            buttons: ['OK'],
        });
    }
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
            title: IDENTITY.productName,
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
                  title: IDENTITY.productName,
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
                title: IDENTITY.productName,
                message: "The browser Forge didn't stop.",
                detail: `${(e as Error).message}\n\nStop it in its terminal (Ctrl+C), then open the app again.`,
            });
            return 'quit';
        }
        // The app owns Forge from here: the browser Forge's process must be gone, not only its lock (it releases the
        // lock just before it exits, after closing dev servers, Chrome and everything else it started).
        const r = await awaitHolderExit(holder.pid, { lockHeld: () => !!readForgeLock(HOME) });
        if (r === 'killed') log.write(`hand-off: the browser Forge (pid ${holder.pid}) didn't exit in time; ended it`);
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
        `${IDENTITY.productName} ${app.getVersion()} starting (Electron ${process.versions.electron}, Node ${process.versions.node}, ` +
            `rpf ${RPF_VERSION || '?'} at ${layout.rpfRoot}, ${app.isPackaged ? 'packaged' : 'unpackaged'}, ` +
            `${IDENTITY.kind} identity ${IDENTITY.appId}, rpf home ${HOME})`
    );
    guardPermissions(session.defaultSession);
    installMenu();
    registerProtocol();
    setupUpdates();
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
        void win.loadURL(errorPage(lastFailure, 'Build it: pnpm run build in rpf-cli.'));
        return;
    }
    // A GUI launch doesn't get the terminal's PATH: ask the user's shell once (shell-env.ts), within a few seconds.
    void win.loadURL(loadingPage('Starting Forge…', "Reading your shell's environment"));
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
            // rpf's own dev identity (no npm self-update, the dev home for anything that ignores RPFORGE_HOME); unset
            // for the official app even when the user's shell has it.
            RPFORGE_IDENTITY: IDENTITY.kind === 'dev' ? 'dev' : undefined,
            ...(layout.esbuildBinary ? { ESBUILD_BINARY_PATH: layout.esbuildBinary } : {}),
            // Voice input: the engine this app carries, and where its models are installed (this copy's profile).
            RPFORGE_SPEECH_RUNTIME: layout.speechRuntime,
            RPFORGE_USER_DATA: app.getPath('userData'),
        },
        // Forge's Settings › About shows this (with the copy's badge); the updater keeps the real version.
        bootstrap: { appVersion: APP_VERSION_LABEL },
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
        // Before Forge ever showed, the window is still on the loading page: say what happens. Once Forge is on
        // screen its page reconnects by itself, so it stays.
        if (!current && win) void win.loadURL(loadingPage('Restarting the Forge server…', `Attempt ${r.attempt}`));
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
    void win.loadURL(loadingPage('Starting Forge…', 'Starting the Forge server'));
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
// The updater, for Forge's update button and Settings › About (the reference app's update IPC methods).
ipcMain.handle(IPC.updateGetState, (e) => (fromWindow(e) ? (updates?.getState() ?? null) : null));
ipcMain.handle(IPC.updateCheck, async (e) => {
    if (!fromWindow(e) || !updates) return null;
    return updates.check('web-ui');
});
ipcMain.handle(IPC.updateDownload, async (e) => {
    if (!fromWindow(e) || !updates) return null;
    return updates.download();
});
ipcMain.handle(IPC.updateInstall, async (e, expectedVersion: unknown) => {
    if (!fromWindow(e) || !updates) return null;
    // A version installs only that downloaded build, never one that replaced it.
    if (typeof expectedVersion !== 'string') return updates.install();
    const { accepted, completed, state } = await updates.installPrepared(expectedVersion);
    return { accepted, completed, state };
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
        const link = findDeepLinkArg(argv, IDENTITY.scheme);
        focusWindow();
        if (link) deepLinks.push(link);
    });
    app.whenReady().then(boot, (e) => log.write(`boot failed: ${(e as Error).stack}`));
    app.on('window-all-closed', () => {
        // macOS apps stay running without windows (the Dock icon brings one back); elsewhere closing it quits. An
        // update's quit closes them itself.
        if (process.platform !== 'darwin' && !quitting) app.quit();
    });
    // electron-updater's quitAndInstall: the updater owns the quit, install and relaunch from here (cancelling the
    // before-quit that follows would break it, most visibly on macOS). The server already stopped; the windows go now,
    // inline, since the quit proceeds as soon as this returns.
    electronAutoUpdater.on('before-quit-for-update', () => {
        quitting = true;
        quitPhase = 'allowed';
        log.write('updater: allowing the updater-controlled quit');
        for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.destroy();
    });
    app.on('activate', () => {
        if (app.isReady() && !win && !quitting) focusWindow();
    });
    // Every quit (the window's close button, File › Exit, Ctrl+Q, a signal, the OS logging off) comes through here,
    // as in the reference app: the window goes at once, the server stops in order (it ends everything it started and
    // releases the lock), then the app exits. Nothing of Forge's keeps running after the app is gone.
    app.on('before-quit', (e) => {
        if (quitPhase === 'allowed') {
            quitting = true;
            return;
        }
        e.preventDefault();
        if (quitPhase === 'waiting') {
            // A repeated quit while the stop hangs is the user's way out (the stop has its own kill and deadline,
            // so this is a last resort).
            if (Date.now() - quitWaitingSince >= QUIT_STALL_MS) {
                log.write('quitting: the server stop stalled; exiting without it');
                backend?.killNow();
                app.exit(0);
            }
            return;
        }
        quitPhase = 'waiting';
        quitWaitingSince = Date.now();
        quitting = true;
        flushWindowState?.();
        for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.destroy();
        log.write('quitting: stopping the server');
        void (backend?.stop() ?? Promise.resolve())
            .catch((err) => log.write(`quitting: the server stop failed: ${(err as Error).message}`))
            .finally(() => {
                log.write('server stopped');
                quitPhase = 'allowed';
                app.quit();
            });
    });
    // An exit that skipped the ordered stop (app.exit, a crash in this process): end the server and its tree now,
    // synchronously, rather than leave it to the OS.
    process.on('exit', () => backend?.killNow());
}

/** After this long, a second quit while the server stops exits without waiting (the reference app's 10 s). */
const QUIT_STALL_MS = 10_000;
