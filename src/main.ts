import { app, BrowserWindow, clipboard, dialog, ipcMain, session, shell } from 'electron';
import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { confirmHolder, readForgeLock, type ForgeLock } from '@quixomatic/forge-core/forge-lock.ts';
import { askHandoff, describeHolder, enterLink, readForgeKeys } from '../../rpforge/src/commands/forge-host.ts';
import { BackendManager, type ConflictHolder, type ReadyInfo } from './backend.ts';
import { APP_IDENTITY } from './config.ts';
import { runProbe } from './dev-probe.ts';
import { errorPage, loadingPage } from './pages.ts';

/**
 * The Forge desktop app's main process (.plans/forge-desktop.md §4.2; D0 spike + D1 hand-off). It owns the window and
 * supervises the Forge server, which runs as a child of this same binary (backend.ts). The server is rpf's own
 * `rpf forge` startup, so the app and npm `rpf forge` share one code path, one rpf home and one lock.
 *
 * D2 adds menus, window state, deep links, shell env discovery and logs rotation; D5 the updater.
 */

/** The rpf home shared with npm rpf (RPFORGE_HOME overrides, as everywhere in rpf). */
const HOME = process.env.RPFORGE_HOME || join(homedir(), '.rpforge');

// Dev runs can keep Electron's own profile out of the user's AppData (tests, the spike).
if (process.env.FORGE_DESKTOP_USER_DATA) app.setPath('userData', resolve(process.env.FORGE_DESKTOP_USER_DATA));
app.setName(APP_IDENTITY.productName);
if (process.platform === 'win32') app.setAppUserModelId(APP_IDENTITY.appId);

/**
 * Where the bundled rpf's CLI is: FORGE_DESKTOP_RPF, else the packaged app's resources (D3), else the repo's build
 * (dev runs from packages/forge-desktop).
 * @returns the cli.mjs path
 */
function rpfEntry(): string {
    if (process.env.FORGE_DESKTOP_RPF) return resolve(process.env.FORGE_DESKTOP_RPF);
    if (app.isPackaged) return join(process.resourcesPath, 'rpf', 'dist', 'cli.mjs');
    return resolve(__dirname, '..', '..', 'rpforge', 'dist', 'cli.mjs');
}

/** The desktop log file for today (~/.rpforge/logs/desktop-<date>.log). */
const LOG_FILE = join(HOME, 'logs', `desktop-${new Date().toISOString().slice(0, 10)}.log`);

/**
 * Appends a line to the desktop log (and the terminal in dev runs).
 * @param line the text (never a secret: the server's own output never prints the run key in desktop mode)
 */
function log(line: string): void {
    const text = `${new Date().toISOString()} ${line}`;
    if (!app.isPackaged) process.stdout.write(text + '\n');
    try {
        mkdirSync(join(HOME, 'logs'), { recursive: true });
        appendFileSync(LOG_FILE, text + '\n');
    } catch {
        // A read-only home only costs the log.
    }
}

let win: BrowserWindow | null = null;
let backend: BackendManager | null = null;
let current: ReadyInfo | null = null;
let quitting = false;

/**
 * Creates the one window (sandboxed, no Node in the page, navigation locked to Forge's origin).
 * @returns the window
 */
function createWindow(): BrowserWindow {
    const w = new BrowserWindow({
        width: 1440,
        height: 920,
        minWidth: 900,
        minHeight: 600,
        title: APP_IDENTITY.productName,
        backgroundColor: '#0b0b0c',
        show: false,
        webPreferences: {
            contextIsolation: true,
            sandbox: true,
            nodeIntegration: false,
            preload: join(__dirname, 'preload.cjs'),
        },
    });
    w.once('ready-to-show', () => w.show());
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
    w.on('closed', () => {
        win = null;
    });
    void w.loadURL(loadingPage('Starting Forge…'));
    return w;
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
 * Opens an http(s) link in the system browser (anything else is dropped).
 * @param url the link
 */
function openExternal(url: string): void {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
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
 * Brings the window forward at a path (a hand-off from `rpf forge`, a second app launch).
 * @param path the Forge page, or undefined to only focus
 */
function focusWindow(path?: string): void {
    if (!win) win = createWindow();
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    if (path && current) void win.loadURL(current.url + path);
}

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
            log(`hand-off: the browser Forge refused to stop: ${(e as Error).message}`);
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
        log('hand-off: the browser Forge stopped; starting the app server');
        return 'start';
    }
    if (response === 1 && holder.port) {
        try {
            void shell.openExternal(enterLink(readForgeKeys(HOME, holder.port), '/'));
        } catch (e) {
            log(`hand-off: couldn't open the browser Forge: ${(e as Error).message}`);
        }
    }
    return 'quit';
}

/** Starts the app: one instance, the existing-Forge check, the window, the server. */
async function boot(): Promise<void> {
    log(`${APP_IDENTITY.productName} starting (Electron ${process.versions.electron}, Node ${process.versions.node})`);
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
    const entry = rpfEntry();
    if (!existsSync(entry)) {
        void win.loadURL(errorPage(`rpf's CLI is missing: ${entry}`, 'Build it: bun run build in packages/rpforge.'));
        return;
    }
    backend = new BackendManager({
        executable: process.execPath,
        entry,
        env: { RPFORGE_HOME: HOME },
        bootstrap: { appVersion: app.getVersion() },
        onOutput: (line, stream) => log(`[server ${stream}] ${line}`),
    });
    backend.on('ready', (info: ReadyInfo) => {
        log(`server ready on ${info.url} (pid ${info.pid})`);
        void showForge(info);
        if (!app.isPackaged && process.env.FORGE_DESKTOP_PROBE && win)
            void runProbe(win, info, process.env.FORGE_DESKTOP_PROBE, log);
    });
    backend.on('focus', (path: string) => focusWindow(path));
    backend.on('restart', (r: { attempt: number; delayMs: number; code: number | null }) => {
        log(`server exited (code ${r.code}); restart ${r.attempt} in ${r.delayMs} ms`);
    });
    backend.on('conflict', async (holder: ConflictHolder) => {
        // Another Forge took the lock between our check and the server's start.
        log(`server found another Forge: ${describeHolder(holder as ForgeLock)}`);
        if ((await resolveExisting(holder)) === 'start') backend?.start();
        else {
            quitting = true;
            app.quit();
        }
    });
    backend.on('failed', (f: { reason: string; output: string }) => {
        log(`server failed: ${f.reason}`);
        lastFailure = `${f.reason}\n\n${f.output}`;
        void win?.loadURL(errorPage(f.reason, f.output));
    });
    backend.start();
}

/** The last failure's text, for the error page's Copy log button. */
let lastFailure = '';

// The error page's two buttons (pages.ts), through the preload's narrow bridge.
ipcMain.handle('forge:retry', () => {
    void win?.loadURL(loadingPage('Starting Forge…'));
    backend?.start();
});
ipcMain.handle('forge:copy-log', () => clipboard.writeText(lastFailure));

if (!app.requestSingleInstanceLock()) {
    app.quit();
} else {
    // A second launch of the app focuses this one (deep links arrive here too in D2).
    app.on('second-instance', () => focusWindow());
    app.whenReady().then(boot, (e) => log(`boot failed: ${(e as Error).stack}`));
    app.on('window-all-closed', () => {
        app.quit();
    });
    app.on('before-quit', (e) => {
        if (!backend || backend.pid === undefined || quitting) return;
        // The ordered stop: the server closes its children and releases the lock, then the app exits.
        e.preventDefault();
        quitting = true;
        log('quitting: stopping the server');
        void backend.stop().then(() => {
            log('server stopped');
            app.quit();
        });
    });
}
