import { AppImageUpdater, autoUpdater } from 'electron-updater';

/**
 * electron-updater behind a narrow service (after the reference app's electron/ElectronUpdater.ts): the updater
 * (desktop-updates.ts) only sees this interface, so its tests drive a fake one. Failures come back as typed errors
 * that name the operation and the channel.
 */

type AutoUpdater = typeof autoUpdater;
type SpawnLog = (cmd: string, args?: string[], ...rest: unknown[]) => Promise<boolean>;

// Electron holds the AppImage runtime's keepalive pipe and some files without O_CLOEXEC; a relaunched AppImage inherits
// them, so old runtimes and FUSE mounts never exit. bash (AppRun already needs it; dash cannot close multi-digit fds)
// closes them before exec'ing the AppImage. -p skips BASH_ENV and exported functions in the helper only; the AppImage
// still receives both.
const CLOSE_INHERITED_FDS_THEN_EXEC =
    'for fd in /proc/self/fd/*; do fd=${fd##*/}; case $fd in *[!0-9]*|[012]) ;; *) eval "exec $fd>&-" ;; esac; done; exec "$@"';

/**
 * Makes the AppImage updater relaunch through a shell that closes inherited descriptors first.
 * @param updater the AppImage updater
 */
const relaunchWithoutInheritedDescriptors = (updater: AppImageUpdater) => {
    const spawnLog = (AppImageUpdater.prototype as unknown as { spawnLog: SpawnLog }).spawnLog;
    (updater as unknown as { spawnLog: SpawnLog }).spawnLog = function (cmd, args = [], ...rest) {
        return spawnLog.call(this, 'bash', ['-p', '-c', CLOSE_INHERITED_FDS_THEN_EXEC, cmd, cmd, ...args], ...rest);
    };
};

export type ElectronUpdaterFeedUrl = Parameters<AutoUpdater['setFeedURL']>[0];

/** A check failed (the feed couldn't be read, or it had nothing valid). */
export class ElectronUpdaterCheckForUpdatesError extends Error {
    readonly _tag = 'ElectronUpdaterCheckForUpdatesError';
    /**
     * @param channel the feed channel
     * @param cause what failed
     */
    constructor(
        readonly channel: string | null,
        readonly cause: unknown
    ) {
        super(`Electron updater failed to check for updates on channel ${channel ?? 'default'}.`);
    }
}

/** A download failed. */
export class ElectronUpdaterDownloadUpdateError extends Error {
    readonly _tag = 'ElectronUpdaterDownloadUpdateError';
    /**
     * @param channel the feed channel
     * @param cause what failed
     */
    constructor(
        readonly channel: string | null,
        readonly cause: unknown
    ) {
        super(`Electron updater failed to download the update on channel ${channel ?? 'default'}.`);
    }
}

/** quitAndInstall threw (the installer couldn't start). */
export class ElectronUpdaterQuitAndInstallError extends Error {
    readonly _tag = 'ElectronUpdaterQuitAndInstallError';
    /**
     * @param channel the feed channel
     * @param isSilent the install was silent
     * @param isForceRunAfter the app was to start after the install
     * @param cause what failed
     */
    constructor(
        readonly channel: string | null,
        readonly isSilent: boolean,
        readonly isForceRunAfter: boolean,
        readonly cause: unknown
    ) {
        super(
            `Electron updater failed to quit and install the update on channel ${channel ?? 'default'} (silent: ${isSilent}, force run after: ${isForceRunAfter}).`
        );
    }
}

/** What the desktop updater uses of electron-updater. */
export interface ElectronUpdater {
    setFeedURL(options: ElectronUpdaterFeedUrl): void;
    setAutoDownload(value: boolean): void;
    setAutoInstallOnAppQuit(value: boolean): void;
    setChannel(channel: string): void;
    setAllowPrerelease(value: boolean): void;
    allowDowngrade(): boolean;
    setAllowDowngrade(value: boolean): void;
    setFullChangelog(value: boolean): void;
    setDisableDifferentialDownload(value: boolean): void;
    /** @throws ElectronUpdaterCheckForUpdatesError */
    checkForUpdates(): Promise<void>;
    /** @throws ElectronUpdaterDownloadUpdateError */
    downloadUpdate(): Promise<void>;
    /** @throws ElectronUpdaterQuitAndInstallError */
    quitAndInstall(options: { isSilent: boolean; isForceRunAfter: boolean }): void;
    /**
     * Listens to an updater event.
     * @returns the unsubscribe
     */
    on(eventName: string, listener: (...args: unknown[]) => void): () => void;
}

/**
 * The real one, over electron-updater's autoUpdater.
 * @param logger where electron-updater's own log goes
 */
export function createElectronUpdater(logger?: {
    info(m: unknown): void;
    warn(m: unknown): void;
    error(m: unknown): void;
}): ElectronUpdater {
    if (logger) autoUpdater.logger = logger;
    return {
        setFeedURL: (options) => autoUpdater.setFeedURL(options),
        setAutoDownload: (value) => {
            autoUpdater.autoDownload = value;
        },
        setAutoInstallOnAppQuit: (value) => {
            autoUpdater.autoInstallOnAppQuit = value;
        },
        setChannel: (channel) => {
            autoUpdater.channel = channel;
        },
        setAllowPrerelease: (value) => {
            autoUpdater.allowPrerelease = value;
        },
        allowDowngrade: () => autoUpdater.allowDowngrade,
        setAllowDowngrade: (value) => {
            autoUpdater.allowDowngrade = value;
        },
        setFullChangelog: (value) => {
            autoUpdater.fullChangelog = value;
        },
        setDisableDifferentialDownload: (value) => {
            autoUpdater.disableDifferentialDownload = value;
        },
        checkForUpdates: async () => {
            const channel = autoUpdater.channel;
            try {
                await autoUpdater.checkForUpdates();
            } catch (cause) {
                throw new ElectronUpdaterCheckForUpdatesError(channel, cause);
            }
        },
        downloadUpdate: async () => {
            const channel = autoUpdater.channel;
            try {
                await autoUpdater.downloadUpdate();
            } catch (cause) {
                throw new ElectronUpdaterDownloadUpdateError(channel, cause);
            }
        },
        quitAndInstall: ({ isSilent, isForceRunAfter }) => {
            const channel = autoUpdater.channel;
            if (autoUpdater instanceof AppImageUpdater) relaunchWithoutInheritedDescriptors(autoUpdater);
            try {
                autoUpdater.quitAndInstall(isSilent, isForceRunAfter);
            } catch (cause) {
                throw new ElectronUpdaterQuitAndInstallError(channel, isSilent, isForceRunAfter, cause);
            }
        },
        on: (eventName, listener) => {
            const target = autoUpdater as unknown as {
                on(e: string, l: (...args: unknown[]) => void): void;
                removeListener(e: string, l: (...args: unknown[]) => void): void;
            };
            target.on(eventName, listener);
            return () => target.removeListener(eventName, listener);
        },
    };
}
