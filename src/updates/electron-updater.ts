import { AppImageUpdater, autoUpdater } from 'electron-updater';

/**
 * The slice of electron-updater the desktop updater uses, behind an interface so desktop-updates.ts never imports
 * Electron and its tests can hand it a scripted fake. Calls that can fail throw UpdaterOperationError, which says which
 * call failed and on which channel.
 */

type AutoUpdater = typeof autoUpdater;

/** What setFeedURL accepts (the generic provider for the local test feed). */
export type UpdaterFeed = Parameters<AutoUpdater['setFeedURL']>[0];

/** The electron-updater calls that can fail. */
export type UpdaterOperation = 'check' | 'download' | 'install';

/** One electron-updater call failed; `cause` is what it threw. */
export class UpdaterOperationError extends Error {
    readonly operation: UpdaterOperation;
    readonly channel: string | null;
    override readonly cause: unknown;
    /** For an install: how quitAndInstall was asked to run. */
    readonly install?: { silent: boolean; runAfter: boolean };

    /**
     * @param operation the call that failed
     * @param channel the feed channel at the time
     * @param cause what it threw
     * @param install for an install, its flags
     */
    constructor(
        operation: UpdaterOperation,
        channel: string | null,
        cause: unknown,
        install?: { silent: boolean; runAfter: boolean }
    ) {
        const on = `(channel ${channel ?? 'default'})`;
        const what =
            operation === 'check'
                ? `Could not check for updates ${on}.`
                : operation === 'download'
                  ? `Could not download the update ${on}.`
                  : `Could not quit and install the update ${on}; silent ${install?.silent}, restart after ${install?.runAfter}.`;
        super(what);
        this.name = 'UpdaterOperationError';
        this.operation = operation;
        this.channel = channel;
        this.cause = cause;
        if (install) this.install = install;
    }
}

/** What the desktop updater calls on electron-updater. */
export interface ElectronUpdater {
    setFeedURL(feed: UpdaterFeed): void;
    setAutoDownload(on: boolean): void;
    setAutoInstallOnAppQuit(on: boolean): void;
    setChannel(channel: string): void;
    setAllowPrerelease(on: boolean): void;
    allowDowngrade(): boolean;
    setAllowDowngrade(on: boolean): void;
    setFullChangelog(on: boolean): void;
    setDisableDifferentialDownload(on: boolean): void;
    /** @throws UpdaterOperationError (operation `check`) */
    checkForUpdates(): Promise<void>;
    /** @throws UpdaterOperationError (operation `download`) */
    downloadUpdate(): Promise<void>;
    /** @throws UpdaterOperationError (operation `install`) */
    quitAndInstall(flags: { isSilent: boolean; isForceRunAfter: boolean }): void;
    /**
     * Subscribes to an electron-updater event.
     * @returns a function that unsubscribes
     */
    on(event: string, listener: (...args: unknown[]) => void): () => void;
}

/**
 * Linux AppImage only. The running app leaks file descriptors to whatever it spawns (Electron opens some without
 * close-on-exec, the AppImage runtime's keepalive pipe among them). When the updater starts the new AppImage, those
 * leaks keep the old runtime and its FUSE mount alive forever. So the new AppImage is started through bash, which
 * closes every descriptor above stderr and then execs it with the original arguments. bash, not sh: dash can't close
 * two-digit descriptors, and AppRun needs bash anyway. `-p` keeps BASH_ENV and exported functions out of this little
 * helper (the AppImage itself still gets the full environment).
 */
const EXEC_WITHOUT_LEAKED_FDS =
    'for p in /proc/$$/fd/*; do n=${p##*/}; case $n in 0|1|2|*[!0-9]*) continue ;; esac; eval "exec $n>&-"; done; exec "$@"';

/** AppImage updaters whose relaunch already goes through the helper. */
const routedAppImageUpdaters = new WeakSet<object>();

/**
 * Makes an AppImage updater start the new version through EXEC_WITHOUT_LEAKED_FDS. electron-updater starts it with
 * its own spawnLog(command, args, ...); that method is wrapped on this instance (once) to run `bash -p -c <helper>
 * <command> <command> <args...>`, where the helper's "$@" is the original command line.
 * @param updater the AppImage updater
 */
function routeAppImageRelaunch(updater: AppImageUpdater): void {
    if (routedAppImageUpdaters.has(updater)) return;
    routedAppImageUpdaters.add(updater);
    type Spawn = (command: string, args?: string[], ...more: unknown[]) => Promise<boolean>;
    const target = updater as unknown as { spawnLog: Spawn };
    const spawn = target.spawnLog.bind(updater);
    // $0 of the helper is the command too, so ps shows the AppImage's name rather than "bash".
    target.spawnLog = (command, args = [], ...more) =>
        spawn('bash', ['-p', '-c', EXEC_WITHOUT_LEAKED_FDS, command, command, ...args], ...more);
}

/**
 * The real updater: electron-updater's autoUpdater.
 * @param logger where electron-updater's own log lines go
 */
export function createElectronUpdater(logger?: {
    info(m: unknown): void;
    warn(m: unknown): void;
    error(m: unknown): void;
}): ElectronUpdater {
    if (logger) autoUpdater.logger = logger;
    const emitter = autoUpdater as unknown as {
        on(event: string, listener: (...args: unknown[]) => void): void;
        off(event: string, listener: (...args: unknown[]) => void): void;
    };
    return {
        setFeedURL: (feed) => autoUpdater.setFeedURL(feed),
        setAutoDownload: (on) => void (autoUpdater.autoDownload = on),
        setAutoInstallOnAppQuit: (on) => void (autoUpdater.autoInstallOnAppQuit = on),
        setChannel: (channel) => void (autoUpdater.channel = channel),
        setAllowPrerelease: (on) => void (autoUpdater.allowPrerelease = on),
        allowDowngrade: () => autoUpdater.allowDowngrade,
        setAllowDowngrade: (on) => void (autoUpdater.allowDowngrade = on),
        setFullChangelog: (on) => void (autoUpdater.fullChangelog = on),
        setDisableDifferentialDownload: (on) => void (autoUpdater.disableDifferentialDownload = on),
        async checkForUpdates() {
            const channel = autoUpdater.channel;
            await autoUpdater.checkForUpdates().catch((cause: unknown) => {
                throw new UpdaterOperationError('check', channel, cause);
            });
        },
        async downloadUpdate() {
            const channel = autoUpdater.channel;
            await autoUpdater.downloadUpdate().catch((cause: unknown) => {
                throw new UpdaterOperationError('download', channel, cause);
            });
        },
        quitAndInstall({ isSilent, isForceRunAfter }) {
            const channel = autoUpdater.channel;
            if (autoUpdater instanceof AppImageUpdater) routeAppImageRelaunch(autoUpdater);
            try {
                autoUpdater.quitAndInstall(isSilent, isForceRunAfter);
            } catch (cause) {
                throw new UpdaterOperationError('install', channel, cause, {
                    silent: isSilent,
                    runAfter: isForceRunAfter,
                });
            }
        },
        on(event, listener) {
            emitter.on(event, listener);
            return () => emitter.off(event, listener);
        },
    };
}
