import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { compareVersions } from '@quixomatic/forge-core/update/update-check.ts';
import {
    ElectronUpdaterCheckForUpdatesError,
    ElectronUpdaterDownloadUpdateError,
    ElectronUpdaterQuitAndInstallError,
    type ElectronUpdater,
    type ElectronUpdaterFeedUrl,
} from './electron-updater.ts';
import { normalizeDesktopUpdateReleaseNotes, releaseNotesOfOfferedVersion } from './release-notes.ts';
import {
    createInitialDesktopUpdateState,
    reduceDesktopUpdateStateOnCheckFailure,
    reduceDesktopUpdateStateOnCheckStart,
    reduceDesktopUpdateStateOnDownloadComplete,
    reduceDesktopUpdateStateOnDownloadFailure,
    reduceDesktopUpdateStateOnDownloadLost,
    reduceDesktopUpdateStateOnDownloadProgress,
    reduceDesktopUpdateStateOnDownloadStart,
    reduceDesktopUpdateStateOnInstallFailure,
    reduceDesktopUpdateStateOnNoUpdate,
    reduceDesktopUpdateStateOnUpdateAvailable,
    resolveNotAppliedInstallVersion,
    type DesktopRuntimeInfo,
    type DesktopUpdateActionResult,
    type DesktopUpdateChannel,
    type DesktopUpdateCheckResult,
    type DesktopUpdateInstallRecord,
    type DesktopUpdateState,
} from './update-machine.ts';

/**
 * The desktop app's updater (.plans/forge-desktop.md §4.7, D5), after the reference app's updates/DesktopUpdates.ts,
 * written without Effect and without Electron (tests drive it with a fake updater, test/updates.ts):
 *
 * - configure(): reads app-update.yml (written by electron-builder from the `publish` config: the GitHub releases of
 *   the app's repo), decides whether updates are on (packaged builds with a feed only), points the feed at a local
 *   mock server when FORGE_DESKTOP_MOCK_UPDATES is set (tests), finds an install that did not apply, then checks 15 s
 *   after start and every 4 h. Nothing downloads by itself (autoDownload off), and nothing installs on quit.
 * - check / download / install: one action at a time; a download or install that arrives during a check waits for it.
 *   A download re-checks first (electron-updater downloads what its last check found, which can be hours old); an
 *   install re-checks too (a newer release replaces an old download) and downloads again when the file is gone.
 * - install: records {fromVersion, targetVersion}, stops the Forge server (its ordered stop closes dev servers,
 *   `rpf mcp` children, Claude sessions and the agent browser, each under a deadline; then the process tree is
 *   killed), then quitAndInstall({ isSilent: true, isForceRunAfter: true }). An install that fails restarts the server
 *   and keeps the download, with the reason. The next start reads the record: still the old version means the update
 *   did not apply (`notAppliedVersion`).
 */

/** The first check waits this long after start. */
export const AUTO_UPDATE_STARTUP_DELAY_MS = 15_000;
/** Then one check every this long. */
export const AUTO_UPDATE_POLL_INTERVAL_MS = 4 * 60 * 60 * 1000;
/** A download or install that arrives during a check waits for it at most this long. */
export const UPDATE_CHECK_WAIT_MS = 90_000;
/** The server's stop before an install: its grace period plus the kill (the reference app's BACKEND_QUIT_STOP_TIMEOUT). */
export const BACKEND_QUIT_STOP_TIMEOUT_MS = 7_000;
/** The install record's file name (in the app's runtime folder). */
export const DESKTOP_UPDATE_INSTALL_RECORD_FILE = 'desktop-update-install.json';

type UpdateAction = 'check' | 'download' | 'install' | 'install-recovery';
type Admission = 'admitted' | 'refused' | 'wait-for-check';

/** An install's result, with whether it failed (the page reports it). */
export interface DesktopPreparedUpdateInstallResult extends DesktopUpdateActionResult {
    failed: boolean;
}

/** The update info electron-updater sends with update-available / update-downloaded. */
interface UpdateInfo {
    version: string;
    releaseNotes?: unknown;
    releaseName?: string | null;
    releaseDate?: string;
    downloadedFile?: string;
}

/** The server the app runs (backend.ts), as the updater needs it. */
export interface UpdatesBackend {
    /** Whether the app wants the server running now (a stopped or failed one isn't restarted after a failed install). */
    isRunning(): boolean;
    /** The ordered stop, killing the process tree after `timeoutMs`. */
    stop(o: { timeoutMs: number }): Promise<void>;
    /** Starts it again. */
    start(): void;
}

/** What the updater needs from the app. */
export interface DesktopUpdatesOptions {
    updater: ElectronUpdater;
    environment: {
        appVersion: string;
        runtimeInfo: DesktopRuntimeInfo;
        isPackaged: boolean;
        platform: NodeJS.Platform;
        /** resources/app-update.yml (packaged) or dev-app-update.yml next to the app (unpackaged). */
        appUpdateYmlPath: string;
        resourcesPath: string;
        /** Where the install record lives (the app's own userData/runtime). */
        runtimeDir: string;
    };
    config: {
        /** The AppImage's path (Linux: APPIMAGE). */
        appImagePath?: string;
        /** FORGE_DESKTOP_DISABLE_AUTO_UPDATE. */
        disableAutoUpdate: boolean;
        /** FORGE_DESKTOP_MOCK_UPDATES: read the feed from http://localhost:<port> (tests). */
        mockUpdates: boolean;
        /** FORGE_DESKTOP_MOCK_UPDATE_SERVER_PORT (default 3000). */
        mockUpdateServerPort: number;
    };
    backend: UpdatesBackend;
    /** The app is quitting (an install sets it; a failed install clears it). */
    quitting: { get(): boolean; set(value: boolean): void };
    /** Sends the state to the window. */
    send(state: DesktopUpdateState): void;
    log: {
        info(message: string, fields?: Record<string, unknown>): void;
        warn(message: string, fields?: Record<string, unknown>): void;
        error(message: string, fields?: Record<string, unknown>): void;
    };
    /** Timers (tests use a fake clock). */
    timers?: { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(handle: unknown): void };
    /** The clock (ISO timestamps in the state). */
    now?: () => Date;
}

/**
 * The first line of an error message, without URLs, credentials or auth headers, at most 512 characters.
 * @param message the message
 */
function redactMessage(message: string): string {
    return (message.split(/[\r\n]/, 1)[0] ?? '')
        .replace(/\b(?:https?|file):\/\/[^\s"'<>]+/gi, '[redacted URL]')
        .replace(/\b(?:Bearer|Basic)\s+[^\s,;]+/gi, '[redacted credential]')
        .replace(/\b(?:authorization|proxy-authorization|cookie|set-cookie)\s*[:=].*$/gi, '[redacted header]')
        .replace(
            /\b[\w-]*(?:token|password|secret|credential|api[_-]?key)[\w-]*\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
            '[redacted credential]'
        )
        .slice(0, 512)
        .replace(/\p{Surrogate}$/u, '');
}

/**
 * An error's name.
 * @param cause anything thrown
 */
function errorTag(cause: unknown): string {
    if (typeof cause === 'object' && cause !== null) {
        const tag = (cause as { _tag?: unknown; name?: unknown })._tag ?? (cause as { name?: unknown }).name;
        if (typeof tag === 'string' && tag) return tag;
    }
    return typeof cause === 'object' && cause !== null ? 'Error' : typeof cause;
}

/**
 * A cause chain as one redacted line.
 * @param cause anything thrown
 * @param depth how deep in the chain
 */
function summarizeCause(cause: unknown, depth: number): string {
    if (depth >= 3) return '[truncated cause]';
    if (typeof cause === 'string') return redactMessage(cause);
    if (typeof cause !== 'object' || cause === null) return errorTag(cause);
    const error = cause as { readonly message?: unknown; readonly code?: unknown; readonly cause?: unknown };
    const code = typeof error.code === 'string' && /^[A-Z][A-Z0-9_]{0,127}$/.test(error.code) ? ` [${error.code}]` : '';
    const message = typeof error.message === 'string' ? `: ${redactMessage(error.message)}` : '';
    const nested = error.cause === undefined ? '' : `; caused by ${summarizeCause(error.cause, depth + 1)}`;
    return `${errorTag(cause)}${code}${message}${nested}`;
}

/**
 * What went wrong, for the log and the page: redacted, at most 1024 characters.
 * @param cause anything thrown
 */
export function describeUpdateErrorCause(cause: unknown): string {
    try {
        return summarizeCause(cause, 0)
            .slice(0, 1024)
            .replace(/\p{Surrogate}$/u, '');
    } catch {
        return 'UnknownError';
    }
}

/**
 * app-update.yml's top-level `key: value` lines.
 * @param raw the file
 * @returns the entries, or null without a provider
 */
export function parseAppUpdateYml(raw: string): Record<string, string> | null {
    const entries: Record<string, string> = {};
    for (const line of raw.split('\n')) {
        const match = line.match(/^(\w+):\s*(.+)$/);
        if (match?.[1] && match[2]) entries[match[1]] = match[2].trim();
    }
    return entries.provider ? entries : null;
}

/**
 * Whether there is something to retry.
 * @param state the state
 */
function getCanRetryFromState(state: DesktopUpdateState): boolean {
    return state.availableVersion !== null || state.downloadedVersion !== null;
}

/**
 * Whether an update is on offer (available or downloaded).
 * @param state the state
 */
function isOffered(state: DesktopUpdateState): boolean {
    return state.status === 'available' || state.status === 'downloaded';
}

/**
 * Download progress goes to the window in 10% steps (and at 100%).
 * @param currentState the state
 * @param nextPercent the new percentage
 */
function shouldBroadcastDownloadProgress(currentState: DesktopUpdateState, nextPercent: number): boolean {
    if (currentState.status !== 'downloading') return true;
    const currentPercent = currentState.downloadPercent;
    if (currentPercent === null) return true;
    const previousStep = Math.floor(currentPercent / 10);
    const nextStep = Math.floor(nextPercent / 10);
    return nextStep !== previousStep || nextPercent === 100;
}

/**
 * Why automatic updates are off, or null when they're on.
 * @param args the build and its settings
 */
export function getAutoUpdateDisabledReason(args: {
    isPackaged: boolean;
    platform: NodeJS.Platform;
    appImage?: string | undefined;
    isDebPackage: boolean;
    disabledByEnv: boolean;
    hasUpdateFeedConfig: boolean;
}): string | null {
    if (!args.hasUpdateFeedConfig) {
        return 'Automatic updates are not available because no update feed is configured.';
    }
    if (!args.isPackaged) {
        return 'Automatic updates are only available in packaged production builds.';
    }
    if (args.disabledByEnv) {
        return 'Automatic updates are disabled by the FORGE_DESKTOP_DISABLE_AUTO_UPDATE setting.';
    }
    if (args.platform === 'linux' && !args.appImage && !args.isDebPackage) {
        return 'Automatic updates on Linux require the AppImage or the .deb package.';
    }
    return null;
}

/**
 * An Intel build running on Apple Silicon (its update switches to the arm64 build: no differential download).
 * @param runtimeInfo the machine's and the build's CPU
 */
function isArm64HostRunningIntelBuild(runtimeInfo: DesktopRuntimeInfo): boolean {
    return runtimeInfo.hostArch === 'arm64' && runtimeInfo.appArch === 'x64';
}

const realTimers = {
    setTimeout: (fn: () => void, ms: number) => {
        const h = setTimeout(fn, ms);
        h.unref?.();
        return h;
    },
    clearTimeout: (h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

/** The updater. One per app. */
export class DesktopUpdates {
    private readonly o: DesktopUpdatesOptions;
    private readonly timers: NonNullable<DesktopUpdatesOptions['timers']>;
    private readonly now: () => Date;
    private readonly mockUpdates: boolean;
    private appUpdateYmlConfig: Record<string, string> | null = null;
    private activeUpdateAction: UpdateAction | null = null;
    /** Whether the server ran when an install stopped it (a failed install starts it again). */
    private installRunningBackend = false;
    private readonly finishedUpdateActions = new EventEmitter();
    private updaterConfigured = false;
    private lastLoggedDownloadMilestone = -1;
    private notAppliedVersion: string | null = null;
    private downloadedFile: string | null = null;
    private updateState: DesktopUpdateState;
    private readonly channel: DesktopUpdateChannel = 'latest';
    private readonly handles = new Set<unknown>();
    private readonly unsubscribers: (() => void)[] = [];
    private readonly isDebPackage: boolean;

    /**
     * @param o the updater, the app's environment and settings, the server, and where the state goes
     */
    constructor(o: DesktopUpdatesOptions) {
        this.o = o;
        this.timers = o.timers ?? realTimers;
        this.now = o.now ?? (() => new Date());
        this.mockUpdates = o.config.mockUpdates;
        this.finishedUpdateActions.setMaxListeners(0);
        this.updateState = createInitialDesktopUpdateState(
            o.environment.appVersion,
            o.environment.runtimeInfo,
            this.channel
        );
        // electron-updater uses this marker to install .deb updates with dpkg.
        this.isDebPackage =
            o.environment.platform === 'linux' && o.environment.isPackaged
                ? (() => {
                      try {
                          return (
                              readFileSync(join(o.environment.resourcesPath, 'package-type'), 'utf8').trim() === 'deb'
                          );
                      } catch {
                          return false;
                      }
                  })()
                : false;
    }

    /** Now, as an ISO timestamp. */
    private currentIsoTimestamp(): string {
        return this.now().toISOString();
    }

    /** The current state. */
    getState(): DesktopUpdateState {
        return this.updateState;
    }

    /** Whether an action (check, download, install) is running. */
    isActionActive(): boolean {
        return this.activeUpdateAction !== null;
    }

    /** Whether an install is running (the app is quitting for it). */
    isInstallActive(): boolean {
        return this.activeUpdateAction === 'install';
    }

    /** Sends the current state to the window again. */
    emitState(): void {
        this.o.send(this.updateState);
    }

    /**
     * Replaces the state and sends it.
     * @param state the new state
     */
    private setState(state: DesktopUpdateState): void {
        this.updateState = state;
        this.emitState();
    }

    /**
     * Applies a transition to the current state and sends it.
     * @param f the transition
     * @returns the new state
     */
    private update(f: (state: DesktopUpdateState) => DesktopUpdateState): DesktopUpdateState {
        const next = f(this.updateState);
        this.setState(next);
        return next;
    }

    /** Whether there is a feed to read: app-update.yml, or the mock server. */
    private hasUpdateFeedConfig(): boolean {
        return this.appUpdateYmlConfig !== null || this.mockUpdates;
    }

    /** Why updates are off, or null. */
    private resolveDisabledReason(): string | null {
        return getAutoUpdateDisabledReason({
            isPackaged: this.o.environment.isPackaged,
            platform: this.o.environment.platform,
            appImage: this.o.config.appImagePath,
            isDebPackage: this.isDebPackage,
            disabledByEnv: this.o.config.disableAutoUpdate,
            hasUpdateFeedConfig: this.hasUpdateFeedConfig(),
        });
    }

    /** Why updates are off right now (the menu's Check for Updates says so instead of checking). */
    disabledReason(): string | null {
        return this.resolveDisabledReason();
    }

    /**
     * Takes the one action slot.
     * @param action the action
     * @returns false when another action holds it
     */
    private tryStartUpdateAction(action: UpdateAction): boolean {
        if (this.activeUpdateAction !== null) return false;
        this.activeUpdateAction = action;
        return true;
    }

    /**
     * Frees the slot when `action` holds it, and wakes whoever waits for a finished action.
     * @param action the action that finished
     */
    private finishUpdateAction(action: UpdateAction): void {
        if (this.activeUpdateAction !== action) return;
        this.activeUpdateAction = null;
        this.finishedUpdateActions.emit('finished', action);
    }

    /**
     * Runs an admission; while it says "wait-for-check", waits for an action to finish (at most UPDATE_CHECK_WAIT_MS
     * each time) and asks again, so a caller waiting on a check decides on its result.
     * @param admit the admission
     */
    private async admitAfterCheck(admit: () => Admission): Promise<Admission> {
        let admission = admit();
        while (admission === 'wait-for-check') {
            const finished = await new Promise<boolean>((resolve) => {
                let handle: unknown;
                const onFinished = () => {
                    this.timers.clearTimeout(handle);
                    resolve(true);
                };
                handle = this.timers.setTimeout(() => {
                    this.finishedUpdateActions.removeListener('finished', onFinished);
                    resolve(false);
                }, UPDATE_CHECK_WAIT_MS);
                this.finishedUpdateActions.once('finished', onFinished);
            });
            admission = finished ? admit() : 'refused';
        }
        return admission;
    }

    /** Sets the feed's channel (stable: no prereleases, no downgrades, no full changelog). */
    private applyAutoUpdaterChannel(channel: DesktopUpdateChannel): void {
        const allowsPrerelease = false;
        const updater = this.o.updater;
        updater.setChannel(channel);
        updater.setAllowPrerelease(allowsPrerelease);
        // An older build can lack migrations this one ran.
        updater.setAllowDowngrade(false);
        updater.setFullChangelog(allowsPrerelease);
        this.o.log.info('using update channel', {
            channel,
            allowPrerelease: allowsPrerelease,
            fullChangelog: allowsPrerelease,
        });
    }

    /**
     * electron-updater's check, with downgrades allowed only for this call when asked.
     * @param allowDowngrade allow an older release
     */
    private async runUpdaterCheck(allowDowngrade: boolean): Promise<void> {
        const updater = this.o.updater;
        const restoreDowngrade = updater.allowDowngrade();
        if (allowDowngrade) updater.setAllowDowngrade(true);
        try {
            await updater.checkForUpdates();
        } finally {
            try {
                updater.setAllowDowngrade(restoreDowngrade);
            } catch {
                // Best effort.
            }
        }
    }

    /**
     * A check: skipped while quitting, unconfigured, disabled or downloading, or while another action runs. An offer
     * stays on screen while it is re-checked.
     * @param reason why (startup, poll, web-ui, menu, install)
     * @param actionReservation `held` when the caller already holds the action slot
     * @param allowDowngrade allow an older release
     * @returns whether a check ran
     */
    private async checkForUpdates(
        reason: string,
        actionReservation: 'acquire' | 'held' = 'acquire',
        allowDowngrade = false
    ): Promise<boolean> {
        if (this.o.quitting.get()) return false;
        if (!this.updaterConfigured) return false;

        const state = this.updateState;
        if (state.status === 'disabled') return false;
        if (state.status === 'downloading') {
            this.o.log.info('skipping update check while update is active', { reason, status: state.status });
            return false;
        }

        if (actionReservation === 'acquire' && !this.tryStartUpdateAction('check')) return false;

        try {
            // An offer stays on screen while re-checking, so finding it again changes nothing.
            if (!isOffered(state))
                this.setState(reduceDesktopUpdateStateOnCheckStart(state, this.currentIsoTimestamp()));
            this.o.log.info('checking for updates', { reason });
            try {
                await this.runUpdaterCheck(allowDowngrade);
            } catch (error) {
                if (!(error instanceof ElectronUpdaterCheckForUpdatesError)) throw error;
                const failedAt = this.currentIsoTimestamp();
                this.update((current) => reduceDesktopUpdateStateOnCheckFailure(current, error.message, failedAt));
                this.o.log.error(error.message, {
                    errorTag: error._tag,
                    cause: describeUpdateErrorCause(error.cause),
                    channel: error.channel,
                });
            }
            return true;
        } finally {
            if (actionReservation === 'acquire') this.finishUpdateAction('check');
        }
    }

    /**
     * Downloads the offered update. Install refreshes before downloading, and a second check could pick a stale,
     * older release, so it passes refresh: false.
     * @param refresh check the feed first
     */
    private async downloadAvailableUpdate(refresh: boolean): Promise<{ accepted: boolean; completed: boolean }> {
        const admission = await this.admitAfterCheck(() => {
            const state = this.updateState;
            if (!this.updaterConfigured || state.status !== 'available') return 'refused';
            if (this.activeUpdateAction !== null)
                return this.activeUpdateAction === 'check' ? 'wait-for-check' : 'refused';
            return this.tryStartUpdateAction('download') ? 'admitted' : 'refused';
        });
        if (admission === 'refused') return { accepted: false, completed: false };

        try {
            if (refresh) {
                // electron-updater downloads what its last check found, which can be hours old.
                this.o.log.info('checking for updates', { reason: 'download' });
                try {
                    await this.runUpdaterCheck(false);
                } catch (error) {
                    // A failed check keeps electron-updater's earlier result, so the known offer still downloads.
                    if (!(error instanceof ElectronUpdaterCheckForUpdatesError)) throw error;
                    this.o.log.warn(error.message, {
                        errorTag: error._tag,
                        cause: describeUpdateErrorCause(error.cause),
                    });
                }
            }
            const state = this.updateState;
            if (state.status !== 'available') return { accepted: true, completed: false };
            this.setState(reduceDesktopUpdateStateOnDownloadStart(state));
            this.o.updater.setDisableDifferentialDownload(isArm64HostRunningIntelBuild(this.o.environment.runtimeInfo));
            this.o.log.info('downloading update');
            await this.o.updater.downloadUpdate();
            return { accepted: true, completed: true };
        } catch (error) {
            if (error instanceof ElectronUpdaterDownloadUpdateError) {
                const cause = describeUpdateErrorCause(error.cause);
                this.update((current) =>
                    reduceDesktopUpdateStateOnDownloadFailure(current, `${error.message} ${cause}`)
                );
                this.o.log.error(error.message, { errorTag: error._tag, cause, channel: error.channel });
                return { accepted: true, completed: false };
            }
            const message = 'Desktop update download action failed unexpectedly.';
            this.update((current) => reduceDesktopUpdateStateOnDownloadFailure(current, message));
            this.o.log.error(message, { cause: describeUpdateErrorCause(error), action: 'download' });
            return { accepted: true, completed: false };
        } finally {
            this.finishUpdateAction('download');
        }
    }

    /** The install record's path. */
    private get installRecordPath(): string {
        return join(this.o.environment.runtimeDir, DESKTOP_UPDATE_INSTALL_RECORD_FILE);
    }

    /**
     * Records the install (this version → the target) before quitting, atomically.
     * @param targetVersion the version being installed
     */
    private writeInstallRecord(targetVersion: string): void {
        try {
            mkdirSync(this.o.environment.runtimeDir, { recursive: true });
            const record: DesktopUpdateInstallRecord = { fromVersion: this.o.environment.appVersion, targetVersion };
            const tmp = `${this.installRecordPath}.tmp`;
            writeFileSync(tmp, JSON.stringify(record));
            renameSync(tmp, this.installRecordPath);
        } catch (e) {
            this.o.log.warn('Could not record the update install.', { errorTag: errorTag(e) });
        }
    }

    /** Removes the install record. */
    private removeInstallRecord(): void {
        rmSync(this.installRecordPath, { force: true });
    }

    /**
     * The version the last install did not apply (this start is still the version that installed it); the record goes
     * when the install applied.
     */
    private readNotAppliedInstallVersion(): string | null {
        let record: DesktopUpdateInstallRecord | null = null;
        try {
            const raw = JSON.parse(readFileSync(this.installRecordPath, 'utf8'));
            if (typeof raw?.fromVersion === 'string' && typeof raw?.targetVersion === 'string') record = raw;
        } catch {
            record = null;
        }
        const notApplied = record ? resolveNotAppliedInstallVersion(record, this.o.environment.appVersion) : null;
        if (notApplied === null) this.removeInstallRecord();
        return notApplied;
    }

    /**
     * The state after configure (or with updates off): idle or disabled, with the not-applied version.
     * @param disabledReason why updates are off, or null
     */
    private baseUpdateState(disabledReason: string | null): DesktopUpdateState {
        const enabled = disabledReason === null;
        return {
            ...createInitialDesktopUpdateState(
                this.o.environment.appVersion,
                this.o.environment.runtimeInfo,
                this.channel
            ),
            enabled,
            status: enabled ? 'idle' : 'disabled',
            message: disabledReason,
            ...(this.notAppliedVersion === null ? {} : { notAppliedVersion: this.notAppliedVersion }),
        };
    }

    /**
     * An install that failed after the server stopped: the app isn't quitting any more, the server starts again (when
     * it ran), and the download stays with the reason. Only the install that holds the slot recovers.
     * @param message why
     */
    private recoverFailedInstall(message: string): void {
        if (this.activeUpdateAction !== 'install') return;
        this.activeUpdateAction = 'install-recovery';
        this.o.quitting.set(false);
        this.removeInstallRecord();
        try {
            const restart = this.installRunningBackend;
            this.installRunningBackend = false;
            if (restart) {
                try {
                    this.o.backend.start();
                } catch (e) {
                    this.o.log.error('Desktop update install recovery could not restart the server.', {
                        cause: describeUpdateErrorCause(e),
                    });
                }
            }
            this.update((current) => reduceDesktopUpdateStateOnInstallFailure(current, message));
        } catch (e) {
            this.o.log.error('Desktop update install recovery failed unexpectedly.', {
                cause: describeUpdateErrorCause(e),
            });
        } finally {
            this.finishUpdateAction('install-recovery');
        }
    }

    /**
     * Installs the downloaded update: stops the server, then quitAndInstall. On success the app quits (this never
     * finishes the action); a failure recovers.
     * @param expectedVersion install only this downloaded version
     */
    private async installDownloadedUpdate(expectedVersion?: string): Promise<{
        accepted: boolean;
        completed: boolean;
        failed: boolean;
    }> {
        const admission = await this.admitAfterCheck(() => {
            const state = this.updateState;
            const hasExpectedDownload =
                state.downloadedVersion !== null &&
                (expectedVersion === undefined || state.downloadedVersion === expectedVersion);
            if (this.o.quitting.get() || !this.updaterConfigured || !hasExpectedDownload) return 'refused';
            if (this.activeUpdateAction !== null)
                return this.activeUpdateAction === 'check' ? 'wait-for-check' : 'refused';
            const hasInstallableDownload =
                state.status === 'downloaded' ||
                (state.status === 'error' && (state.errorContext === null || state.errorContext === 'install'));
            if (!hasInstallableDownload) return 'refused';
            return this.tryStartUpdateAction('install') ? 'admitted' : 'refused';
        });
        if (admission === 'refused') return { accepted: false, completed: false, failed: false };

        this.o.quitting.set(true);
        this.installRunningBackend = false;
        try {
            const { downloadedVersion } = this.updateState;
            if (downloadedVersion !== null) this.writeInstallRecord(downloadedVersion);
            // Stop the server (and everything it started) before quitAndInstall can outrun it. stop clears "wanted", so
            // remember first whether it ran.
            this.installRunningBackend = this.o.backend.isRunning();
            this.o.log.info('stopping the Forge server before installing', { version: downloadedVersion });
            await this.o.backend.stop({ timeoutMs: BACKEND_QUIT_STOP_TIMEOUT_MS });
            this.o.log.info('installing update', { version: downloadedVersion });
            this.o.updater.quitAndInstall({ isSilent: true, isForceRunAfter: true });
            return { accepted: true, completed: false, failed: false };
        } catch (error) {
            if (error instanceof ElectronUpdaterQuitAndInstallError) {
                this.recoverFailedInstall(error.message);
                this.o.log.error(error.message, {
                    errorTag: error._tag,
                    cause: describeUpdateErrorCause(error.cause),
                    channel: error.channel,
                    isSilent: error.isSilent,
                    isForceRunAfter: error.isForceRunAfter,
                });
                return { accepted: true, completed: false, failed: true };
            }
            const message = 'Desktop update install action failed unexpectedly.';
            this.recoverFailedInstall(message);
            this.o.log.error(message, { cause: describeUpdateErrorCause(error), action: 'install' });
            return { accepted: true, completed: false, failed: true };
        }
    }

    /** Whether the downloaded file is gone (a cache cleaner). */
    private downloadedFileMissing(): boolean {
        if (this.downloadedFile === null) return false;
        try {
            return !existsSync(this.downloadedFile);
        } catch {
            return false;
        }
    }

    /**
     * The install flow: downloads again when the file is gone; re-checks first, and a newer release than the download
     * replaces it before restarting.
     * @param expectedVersion install only this downloaded version
     */
    private async installWithExpectedVersion(expectedVersion?: string): Promise<DesktopPreparedUpdateInstallResult> {
        if (this.o.quitting.get()) return { accepted: false, completed: false, failed: false, state: this.updateState };
        let installVersion = expectedVersion;
        const retained = this.updateState;
        const retainedVersion = retained.downloadedVersion;
        const retainsExpectedDownload =
            retainedVersion !== null && (expectedVersion === undefined || retainedVersion === expectedVersion);
        if (retainsExpectedDownload && this.downloadedFileMissing()) {
            this.o.log.warn('the downloaded update file is gone; downloading it again', { version: retainedVersion });
            this.update(reduceDesktopUpdateStateOnDownloadLost);
            const download = await this.downloadAvailableUpdate(true);
            if (!download.completed)
                return {
                    accepted: download.accepted,
                    completed: false,
                    failed: download.accepted,
                    state: this.updateState,
                };
            if (expectedVersion !== undefined) installVersion = this.updateState.downloadedVersion ?? expectedVersion;
        } else if (
            // A download can be hours old: a release published since replaces it before restarting.
            retainsExpectedDownload &&
            (await this.checkForUpdates('install', 'acquire', false)) &&
            this.updateState.status === 'available'
        ) {
            const refreshed = this.updateState;
            // electron-updater compares a stale feed with the running build, not the retained download.
            if (
                refreshed.availableVersion === null ||
                compareVersions(refreshed.availableVersion, retainedVersion) <= 0
            ) {
                this.setState(retained);
            } else {
                const download = await this.downloadAvailableUpdate(false);
                if (!download.completed)
                    return {
                        accepted: download.accepted,
                        completed: false,
                        failed: download.accepted,
                        state: this.updateState,
                    };
                if (expectedVersion !== undefined)
                    installVersion = this.updateState.downloadedVersion ?? expectedVersion;
            }
        }
        const result = await this.installDownloadedUpdate(installVersion);
        return { ...result, state: this.updateState };
    }

    /**
     * Runs `fn` after `ms` (cancelled by dispose).
     * @param ms the delay
     * @param fn what to run
     */
    private after(ms: number, fn: () => void): void {
        const h = this.timers.setTimeout(() => {
            this.handles.delete(h);
            fn();
        }, ms);
        this.handles.add(h);
    }

    /** The startup check (15 s) and the poll (every 4 h). */
    private startUpdatePollers(): void {
        this.after(AUTO_UPDATE_STARTUP_DELAY_MS, () => {
            this.checkForUpdates('startup').catch((cause) =>
                this.o.log.error('Desktop update startup poller failed.', {
                    cause: describeUpdateErrorCause(cause),
                    poller: 'startup',
                })
            );
        });
        const poll = () =>
            this.after(AUTO_UPDATE_POLL_INTERVAL_MS, () => {
                this.checkForUpdates('poll')
                    .catch((cause) =>
                        this.o.log.error('Desktop update poll poller failed.', {
                            cause: describeUpdateErrorCause(cause),
                            poller: 'poll',
                        })
                    )
                    .finally(poll);
            });
        poll();
    }

    /**
     * update-available: the offer (with its notes), unless it is already on screen.
     * @param raw the update info
     */
    private handleUpdateAvailable(raw: unknown): void {
        try {
            const info = raw as UpdateInfo;
            if (typeof info?.version !== 'string') throw new Error('update-available without a version');
            const state = this.updateState;
            if (isOffered(state) && state.availableVersion === info.version) return;
            const checkedAt = this.currentIsoTimestamp();
            const { releaseNotes, omittedReleaseCount } = normalizeDesktopUpdateReleaseNotes(
                releaseNotesOfOfferedVersion(info),
                info.version,
                state.channel,
                info.releaseDate
            );
            this.setState(
                reduceDesktopUpdateStateOnUpdateAvailable(
                    state,
                    info.version,
                    checkedAt,
                    releaseNotes,
                    omittedReleaseCount
                )
            );
            this.lastLoggedDownloadMilestone = -1;
            this.o.log.info('update available', {
                version: info.version,
                releaseNoteGroups: releaseNotes.length,
                omittedReleaseCount,
            });
        } catch (cause) {
            this.o.log.warn('Failed to handle desktop update update-available event.', {
                cause: describeUpdateErrorCause(cause),
                event: 'update-available',
            });
        }
    }

    /** update-not-available. */
    private handleUpdateNotAvailable(): void {
        this.setState(reduceDesktopUpdateStateOnNoUpdate(this.updateState, this.currentIsoTimestamp()));
        this.lastLoggedDownloadMilestone = -1;
        this.o.log.info('no updates available');
    }

    /**
     * error: during an install it recovers; with no action running (a background error) the state shows it.
     * @param cause the error
     */
    private handleUpdaterError(cause: unknown): void {
        const activeAction = this.activeUpdateAction;
        const operation =
            activeAction === null ? 'background' : activeAction === 'install-recovery' ? 'install' : activeAction;
        const message = `Desktop updater ${operation} operation reported an error.`;
        if (activeAction === 'install') {
            this.recoverFailedInstall(message);
            this.o.log.error(message, { cause: describeUpdateErrorCause(cause), operation });
            return;
        }
        if (activeAction === null) {
            const checkedAt = this.currentIsoTimestamp();
            this.update((current) => ({
                ...current,
                status: 'error',
                message,
                checkedAt,
                downloadPercent: null,
                errorContext: current.errorContext,
                canRetry: getCanRetryFromState(current),
            }));
        }
        this.o.log.error(message, { cause: describeUpdateErrorCause(cause), operation });
    }

    /**
     * download-progress: to the window in 10% steps, to the log every 10%.
     * @param raw the progress info
     */
    private handleDownloadProgress(raw: unknown): void {
        try {
            const progress = raw as { percent?: unknown };
            if (typeof progress?.percent !== 'number') throw new Error('download-progress without a percent');
            const state = this.updateState;
            const percent = Math.floor(progress.percent);
            if (shouldBroadcastDownloadProgress(state, progress.percent) || state.message !== null)
                this.setState(reduceDesktopUpdateStateOnDownloadProgress(state, progress.percent));
            const milestone = percent - (percent % 10);
            if (milestone > this.lastLoggedDownloadMilestone) {
                this.lastLoggedDownloadMilestone = milestone;
                this.o.log.info('download progress', { percent });
            }
        } catch (cause) {
            this.o.log.warn('Failed to handle desktop update download-progress event.', {
                cause: describeUpdateErrorCause(cause),
                event: 'download-progress',
            });
        }
    }

    /**
     * update-downloaded: ready to install.
     * @param raw the update info
     */
    private handleUpdateDownloaded(raw: unknown): void {
        try {
            const info = raw as UpdateInfo;
            if (typeof info?.version !== 'string') throw new Error('update-downloaded without a version');
            this.downloadedFile = typeof info.downloadedFile === 'string' ? info.downloadedFile : null;
            this.setState(reduceDesktopUpdateStateOnDownloadComplete(this.updateState, info.version));
            this.o.log.info('update downloaded', { version: info.version });
        } catch (cause) {
            this.o.log.warn('Failed to handle desktop update update-downloaded event.', {
                cause: describeUpdateErrorCause(cause),
                event: 'update-downloaded',
            });
        }
    }

    /**
     * Sets the updater up and starts the schedule (see the module comment). Leaves it off when updates are off.
     */
    configure(): void {
        try {
            this.appUpdateYmlConfig = parseAppUpdateYml(readFileSync(this.o.environment.appUpdateYmlPath, 'utf8'));
        } catch {
            this.appUpdateYmlConfig = null;
        }

        this.notAppliedVersion = this.readNotAppliedInstallVersion();
        if (this.notAppliedVersion !== null)
            this.o.log.warn('the last update install did not apply', {
                version: this.o.environment.appVersion,
                targetVersion: this.notAppliedVersion,
            });

        const updater = this.o.updater;
        if (this.mockUpdates)
            updater.setFeedURL({
                provider: 'generic',
                url: `http://localhost:${this.o.config.mockUpdateServerPort}`,
            } as ElectronUpdaterFeedUrl);

        const disabledReason = this.resolveDisabledReason();
        this.setState(this.baseUpdateState(disabledReason));
        if (disabledReason !== null) {
            this.o.log.info('automatic updates are off', { reason: disabledReason });
            return;
        }
        this.updaterConfigured = true;

        updater.setAutoDownload(false);
        updater.setAutoInstallOnAppQuit(false);
        this.applyAutoUpdaterChannel(this.channel);
        updater.setDisableDifferentialDownload(isArm64HostRunningIntelBuild(this.o.environment.runtimeInfo));
        if (isArm64HostRunningIntelBuild(this.o.environment.runtimeInfo))
            this.o.log.info(
                'Apple Silicon host detected while running Intel build; updates will switch to arm64 packages'
            );

        this.unsubscribers.push(
            updater.on('checking-for-update', () => this.o.log.info('looking for updates')),
            updater.on('update-available', (info) => this.handleUpdateAvailable(info)),
            updater.on('update-not-available', () => this.handleUpdateNotAvailable()),
            updater.on('error', (error) => this.handleUpdaterError(error)),
            updater.on('download-progress', (progress) => this.handleDownloadProgress(progress)),
            updater.on('update-downloaded', (info) => this.handleUpdateDownloaded(info))
        );
        this.startUpdatePollers();
    }

    /** Stops the schedule and the listeners (the app is quitting; tests). */
    dispose(): void {
        for (const h of this.handles) this.timers.clearTimeout(h);
        this.handles.clear();
        for (const off of this.unsubscribers.splice(0)) off();
    }

    /**
     * A check the user asked for (the page, the menu).
     * @param reason why
     * @param options allowDowngrade for a guarded switch (unused while there is one channel)
     */
    async check(reason: string, options?: { allowDowngrade?: boolean }): Promise<DesktopUpdateCheckResult> {
        if (!this.updaterConfigured) return { checked: false, state: this.updateState };
        const checked = await this.checkForUpdates(reason, 'acquire', options?.allowDowngrade === true);
        return { checked, state: this.updateState };
    }

    /** Downloads the offered update (in the background; progress goes to the window). */
    async download(): Promise<DesktopUpdateActionResult> {
        const result = await this.downloadAvailableUpdate(true);
        return { accepted: result.accepted, completed: result.completed, state: this.updateState };
    }

    /**
     * Installs the downloaded update and restarts.
     * @param expectedVersion install only this downloaded version (the page's confirmation named it)
     */
    async install(expectedVersion?: string): Promise<DesktopUpdateActionResult> {
        const { accepted, completed, state } = await this.installWithExpectedVersion(expectedVersion);
        return { accepted, completed, state };
    }

    /**
     * Installs a prepared download, saying whether it failed.
     * @param expectedVersion the downloaded version to install
     */
    installPrepared(expectedVersion: string): Promise<DesktopPreparedUpdateInstallResult> {
        return this.installWithExpectedVersion(expectedVersion);
    }
}
