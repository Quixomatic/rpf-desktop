import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { compareVersions } from '@quixomatic/rpf-core/update/update-check.ts';
import { UpdaterOperationError, type ElectronUpdater, type UpdaterFeed } from './electron-updater.ts';
import { notesForOffer, releaseNoteGroups } from './release-notes.ts';
import {
    nextUpdateState,
    startingUpdateState,
    unappliedTarget,
    type InstallRecord,
    type RuntimeInfo,
    type UpdateActionResult,
    type UpdateChannel,
    type UpdateCheckResult,
    type UpdateEvent,
    type UpdateState,
} from './update-machine.ts';

/**
 * The desktop app's self-update (.plans/forge-desktop.md §4.7, D5). Plain TypeScript over the ElectronUpdater
 * interface, so test/updates.ts runs it with a scripted updater and a fake clock.
 *
 * - Setup (configure): updates run only in a packaged build with a feed (resources/app-update.yml, which
 *   electron-builder writes from the `publish` config: this app's GitHub releases), or with the local test feed
 *   (FORGE_DESKTOP_MOCK_UPDATES). The first check runs 15 s after start, then every 4 h. Nothing downloads on its own
 *   and nothing installs on quit: the user clicks Download, then Restart.
 * - One job at a time (check, download, install). A download or install clicked while a scheduled check runs waits for
 *   that check and then decides on its result; anything else that is busy refuses.
 * - Download reads the feed again first: electron-updater downloads whatever its last check found, possibly hours ago.
 * - Install also reads the feed first and switches to a newer release if one appeared; it downloads again when the
 *   file went missing. Then it writes {fromVersion, targetVersion}, stops the Forge server (which stops what it
 *   started: dev servers, `rpf mcp` children, Claude sessions, the agent browser; the process tree is killed after a
 *   deadline) and calls quitAndInstall silently with a restart. If that fails, the server comes back and the download
 *   stays installable. The next start compares the record with its own version: still the old one means the install
 *   did not apply, and the page says so (`notAppliedVersion`).
 */

/** The first check, this long after start. */
export const FIRST_CHECK_DELAY_MS = 15_000;
/** Then a check this often. */
export const CHECK_INTERVAL_MS = 4 * 60 * 60_000;
/** A download or install waits at most this long for a running check (each time it finds one). */
export const CHECK_WAIT_LIMIT_MS = 90_000;
/** How long the Forge server gets to stop before an install (its grace period, then the tree kill). */
export const SERVER_STOP_TIMEOUT_MS = 7_000;
/** The install record, in the app's runtime folder. */
export const INSTALL_RECORD_FILE = 'desktop-update-install.json';

/** The jobs that hold the updater. `install-recovery` holds it while a failed install puts things back. */
type Job = 'check' | 'download' | 'install' | 'install-recovery';

/** An install request's outcome; `failed` tells the page to show the install error. */
export interface PreparedInstallResult extends UpdateActionResult {
    failed: boolean;
}

/** The info electron-updater passes with update-available and update-downloaded. */
interface OfferInfo {
    version: string;
    releaseNotes?: unknown;
    releaseName?: string | null;
    releaseDate?: string;
    downloadedFile?: string;
}

/** The Forge server (backend.ts), as far as installing needs it. */
export interface UpdateServer {
    /** Whether the app currently wants it running (a server that was stopped stays stopped after a failed install). */
    isRunning(): boolean;
    /** Stops it in order, killing its process tree after `timeoutMs`. */
    stop(o: { timeoutMs: number }): Promise<void>;
    /** Starts it again. */
    start(): void;
}

/** Everything the update service gets from the app. */
export interface UpdateServiceOptions {
    updater: ElectronUpdater;
    environment: {
        appVersion: string;
        runtimeInfo: RuntimeInfo;
        isPackaged: boolean;
        platform: NodeJS.Platform;
        /** resources/app-update.yml when packaged, dev-app-update.yml next to the app otherwise. */
        appUpdateYmlPath: string;
        resourcesPath: string;
        /** The app's own runtime folder (userData/runtime): the install record lives there. */
        runtimeDir: string;
    };
    config: {
        /** Linux: the running AppImage (APPIMAGE). */
        appImagePath?: string;
        /** FORGE_DESKTOP_DISABLE_AUTO_UPDATE. */
        disableAutoUpdate: boolean;
        /** The product name of a copy that never updates (the dev copy, identity.ts); undefined for the others. */
        identityWithoutUpdates?: string;
        /** FORGE_DESKTOP_MOCK_UPDATES: read the feed from http://localhost:<port> instead (tests). */
        mockUpdates: boolean;
        /** FORGE_DESKTOP_MOCK_UPDATE_SERVER_PORT. */
        mockUpdateServerPort: number;
    };
    backend: UpdateServer;
    /** The app's quitting flag: an install sets it, a failed install clears it. */
    quitting: { get(): boolean; set(value: boolean): void };
    /** Pushes the state to the window. */
    send(state: UpdateState): void;
    log: {
        info(message: string, fields?: Record<string, unknown>): void;
        warn(message: string, fields?: Record<string, unknown>): void;
        error(message: string, fields?: Record<string, unknown>): void;
    };
    /** Timers (a fake clock in tests). */
    timers?: { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(handle: unknown): void };
    /** The clock for the state's timestamps. */
    now?: () => Date;
}

/** Secrets that error messages from HTTP clients tend to carry, and what replaces them. */
const REDACTIONS: [RegExp, string][] = [
    // Any URL: feed and download URLs can carry signed query strings.
    [/\b[a-z][a-z\d+.-]*:\/\/[^\s'"<>]+/gi, '<url>'],
    // Auth header lines echoed back, up to the end of the line.
    [/\b(authorization|proxy-authorization|cookie|set-cookie)\b\s*[:=].*/gi, '$1: <hidden>'],
    // Credentials after an auth scheme.
    [/\b(bearer|basic|token)\s+[\w~+/=.-]{6,}/gi, '$1 <hidden>'],
    // key=value pairs whose key looks secret (api_key=…, "password": "…", x-auth-token: …).
    [
        /\b([\w-]*(?:token|secret|passw(?:or)?d|api[-_]?key|credential)[\w-]*)(["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/gi,
        '$1$2<hidden>',
    ],
];

/**
 * Cuts text to at most `max` characters without leaving half a surrogate pair at the end.
 * @param text the text
 * @param max the limit
 */
function clip(text: string, max: number): string {
    return text.length <= max ? text : text.slice(0, max).replace(/[\ud800-\udbff]$/, '');
}

/**
 * An error message as it may be logged and shown: its first line, secrets replaced, at most 512 characters.
 * @param message the raw message
 */
function scrub(message: string): string {
    let line = message.split(/\r?\n|\r/, 1)[0] ?? '';
    for (const [pattern, replacement] of REDACTIONS) line = line.replace(pattern, replacement);
    return clip(line, 512);
}

/**
 * One link of a cause chain: `Name [CODE]: message`.
 * @param link a thrown value
 */
function describeLink(link: unknown): string {
    if (typeof link === 'string') return scrub(link);
    if (link === null || typeof link !== 'object') return typeof link;
    const { name, code, message } = link as { name?: unknown; code?: unknown; message?: unknown };
    let text = typeof name === 'string' && name ? name : 'Error';
    // Only codes that look like Node's / electron-updater's (ERR_UPDATER_..., ENOTFOUND): never free text.
    if (typeof code === 'string' && /^[A-Z][A-Z\d_]{0,127}$/.test(code)) text += ` [${code}]`;
    if (typeof message === 'string') text += `: ${scrub(message)}`;
    return text;
}

/**
 * A failure for the log and the page: the error and up to two of its causes, secrets removed, at most 1024
 * characters.
 * @param failure a thrown value
 */
export function describeUpdateFailure(failure: unknown): string {
    try {
        const links: string[] = [];
        let current: unknown = failure;
        for (let depth = 0; depth < 3 && current !== undefined; depth++) {
            links.push(describeLink(current));
            current =
                current !== null && typeof current === 'object' ? (current as { cause?: unknown }).cause : undefined;
        }
        if (current !== undefined) links.push('…');
        return clip(links.join('; caused by '), 1024);
    } catch {
        return 'unknown error';
    }
}

/**
 * The top-level `key: value` pairs of app-update.yml (electron-builder writes a flat file).
 * @param text the file's text
 * @returns the pairs, or null when no provider is named (then there is no feed)
 */
export function readUpdateFeedConfig(text: string): Record<string, string> | null {
    const pairs: Record<string, string> = {};
    for (const line of text.split(/\r?\n/)) {
        const m = /^([A-Za-z]\w*):\s*(\S.*)$/.exec(line);
        if (m) pairs[m[1]!] = m[2]!.trim();
    }
    return pairs.provider ? pairs : null;
}

/**
 * Why updates can't run on this build, or null when they can.
 * @param build what kind of build this is and how it was started
 */
export function whyUpdatesAreOff(build: {
    hasFeed: boolean;
    installed: boolean;
    turnedOffByEnv: boolean;
    platform: NodeJS.Platform;
    appImagePath?: string | undefined;
    debPackage: boolean;
    /** The product name of a copy that never updates (the dev copy). */
    identityWithoutUpdates?: string | undefined;
}): string | null {
    // First: a mock feed or the environment must not turn a dev copy into one that installs releases over itself.
    if (build.identityWithoutUpdates)
        return `${build.identityWithoutUpdates} is a local build and never updates itself: build and install a new one from the workspace.`;
    if (!build.hasFeed) return 'This build has no update feed configured, so it cannot update itself.';
    if (!build.installed) return 'Development runs do not update themselves; only installed builds do.';
    if (build.turnedOffByEnv) return 'Updates are turned off by FORGE_DESKTOP_DISABLE_AUTO_UPDATE.';
    // electron-updater can replace an AppImage or a .deb install; other Linux installs (a tarball, a distro package)
    // have nothing to update through.
    if (build.platform === 'linux' && !build.appImagePath && !build.debPackage)
        return 'On Linux, only the AppImage and the .deb package can update themselves.';
    return null;
}

/**
 * An Intel build on Apple Silicon: its update is the arm64 build, a different file, so the differential download
 * (which patches the installed file) can't apply.
 * @param runtime the machine's and the build's CPU
 */
function isIntelBuildOnArm(runtime: RuntimeInfo): boolean {
    return runtime.hostArch === 'arm64' && runtime.appArch === 'x64';
}

/**
 * Whether the .deb marker electron-builder leaves in resources/ is there (electron-updater then installs updates with
 * dpkg).
 * @param resourcesPath the app's resources folder
 */
function isDebInstall(resourcesPath: string): boolean {
    try {
        return readFileSync(join(resourcesPath, 'package-type'), 'utf8').trim() === 'deb';
    } catch {
        return false;
    }
}

/** Node's timers, not keeping the process alive. */
const nodeTimers = {
    setTimeout(fn: () => void, ms: number): unknown {
        const handle = setTimeout(fn, ms);
        handle.unref?.();
        return handle;
    },
    clearTimeout(handle: unknown): void {
        clearTimeout(handle as ReturnType<typeof setTimeout>);
    },
};

/** The app's updater; the app makes one. */
export class UpdateService {
    private readonly o: UpdateServiceOptions;
    private readonly timers: NonNullable<UpdateServiceOptions['timers']>;
    private readonly clock: () => Date;
    private readonly channel: UpdateChannel = 'latest';
    private readonly debInstall: boolean;

    private state: UpdateState;
    private feedConfig: Record<string, string> | null = null;
    private ready = false;
    private notApplied: string | null = null;
    private downloadedPath: string | null = null;
    /** Highest 10% mark already logged for the current download. */
    private loggedPercent = -1;

    /** The job holding the updater, and who waits for it to end. */
    private job: Job | null = null;
    private jobWaiters: (() => void)[] = [];
    /** Whether the server was running when an install stopped it (a failed install restarts only then). */
    private serverRanBeforeInstall = false;

    private readonly pendingTimers = new Set<unknown>();
    private readonly unsubscribe: (() => void)[] = [];

    /**
     * @param o the updater, the app's environment and switches, the server, where the state goes and the log
     */
    constructor(o: UpdateServiceOptions) {
        this.o = o;
        this.timers = o.timers ?? nodeTimers;
        this.clock = o.now ?? (() => new Date());
        this.state = startingUpdateState(o.environment.appVersion, o.environment.runtimeInfo, this.channel);
        const env = o.environment;
        this.debInstall = env.platform === 'linux' && env.isPackaged && isDebInstall(env.resourcesPath);
    }

    // ---- state

    /** The current state. */
    getState(): UpdateState {
        return this.state;
    }

    /** Sends the current state to the window (again). */
    emitState(): void {
        this.o.send(this.state);
    }

    /**
     * Replaces the state and sends it.
     * @param next the new state
     */
    private show(next: UpdateState): void {
        this.state = next;
        this.emitState();
    }

    /**
     * Applies an event to the current state and sends the result.
     * @param event what happened
     */
    private apply(event: UpdateEvent): void {
        this.show(nextUpdateState(this.state, event));
    }

    /** Now, as an ISO timestamp. */
    private stamp(): string {
        return this.clock().toISOString();
    }

    /** Whether an offer is on screen (available, or downloaded and ready). */
    private offerShown(): boolean {
        return this.state.status === 'available' || this.state.status === 'downloaded';
    }

    // ---- the job slot

    /** Whether a job (check, download, install) is running. */
    isActionActive(): boolean {
        return this.job !== null;
    }

    /** Whether an install is running (the app is about to quit for it). */
    isInstallActive(): boolean {
        return this.job === 'install';
    }

    /**
     * Takes the slot when it is free.
     * @param job the job
     * @returns whether it was free
     */
    private claim(job: Job): boolean {
        if (this.job !== null) return false;
        this.job = job;
        return true;
    }

    /**
     * Frees the slot if `job` holds it, and wakes everyone waiting for it.
     * @param job the job that ended
     */
    private release(job: Job): void {
        if (this.job !== job) return;
        this.job = null;
        for (const wake of this.jobWaiters.splice(0)) wake();
    }

    /**
     * Waits until the running job ends.
     * @param limitMs how long at most
     * @returns false when it was still running at the limit
     */
    private waitForJob(limitMs: number): Promise<boolean> {
        return new Promise((resolve) => {
            const wake = () => {
                this.timers.clearTimeout(timer);
                resolve(true);
            };
            const timer = this.timers.setTimeout(() => {
                this.jobWaiters = this.jobWaiters.filter((w) => w !== wake);
                resolve(false);
            }, limitMs);
            this.jobWaiters.push(wake);
        });
    }

    /**
     * Takes the slot for a user's download or install. `wanted` must hold to even try; while a check runs, this waits
     * for it and asks `wanted` again on its result. Any other job means no. `startable` is asked last, once the slot is
     * free (the state a check leaves behind decides it).
     * @param job the job
     * @param wanted whether the job makes sense at all now
     * @param startable whether it can start in the state found once the slot is free
     */
    private async claimAfterCheck(job: Job, wanted: () => boolean, startable: () => boolean = () => true) {
        for (;;) {
            if (!wanted()) return false;
            if (this.job === null) return startable() && this.claim(job);
            if (this.job !== 'check') return false;
            if (!(await this.waitForJob(CHECK_WAIT_LIMIT_MS))) return false;
        }
    }

    // ---- setup

    /** Why updates are off for this build and setup, or null. */
    disabledReason(): string | null {
        return whyUpdatesAreOff({
            hasFeed: this.feedConfig !== null || this.o.config.mockUpdates,
            installed: this.o.environment.isPackaged,
            turnedOffByEnv: this.o.config.disableAutoUpdate,
            platform: this.o.environment.platform,
            appImagePath: this.o.config.appImagePath,
            debPackage: this.debInstall,
            identityWithoutUpdates: this.o.config.identityWithoutUpdates,
        });
    }

    /**
     * Reads the feed config and the last install's record, configures electron-updater, subscribes to it and starts
     * the schedule. With updates off it only publishes the reason.
     */
    configure(): void {
        try {
            this.feedConfig = readUpdateFeedConfig(readFileSync(this.o.environment.appUpdateYmlPath, 'utf8'));
        } catch {
            this.feedConfig = null;
        }

        this.notApplied = this.takeUnappliedInstall();
        if (this.notApplied !== null)
            this.o.log.warn('the update installed last time did not take; still running the old version', {
                version: this.o.environment.appVersion,
                targetVersion: this.notApplied,
            });

        const updater = this.o.updater;
        if (this.o.config.mockUpdates)
            updater.setFeedURL({
                provider: 'generic',
                url: `http://localhost:${this.o.config.mockUpdateServerPort}`,
            } as UpdaterFeed);

        const reason = this.disabledReason();
        this.show({
            ...startingUpdateState(this.o.environment.appVersion, this.o.environment.runtimeInfo, this.channel),
            enabled: reason === null,
            status: reason === null ? 'idle' : 'disabled',
            message: reason,
            ...(this.notApplied !== null ? { notAppliedVersion: this.notApplied } : {}),
        });
        if (reason !== null) {
            this.o.log.info('updates are off', { reason });
            return;
        }
        this.ready = true;

        // The user decides when to download and when to restart.
        updater.setAutoDownload(false);
        updater.setAutoInstallOnAppQuit(false);
        // Stable only: the newest full release, never an older one (an older build may not know this one's data).
        updater.setChannel(this.channel);
        updater.setAllowPrerelease(false);
        updater.setAllowDowngrade(false);
        updater.setFullChangelog(false);
        this.o.log.info('update feed', { channel: this.channel, allowPrerelease: false });
        const intelOnArm = isIntelBuildOnArm(this.o.environment.runtimeInfo);
        updater.setDisableDifferentialDownload(intelOnArm);
        if (intelOnArm) this.o.log.info('Intel build on Apple Silicon: the next update installs the arm64 build');

        this.unsubscribe.push(
            updater.on('checking-for-update', () => this.o.log.info('reading the update feed')),
            updater.on('update-available', (info) => this.onOffered(info)),
            updater.on('update-not-available', () => this.onNothingNewer()),
            updater.on('error', (error) => this.onUpdaterError(error)),
            updater.on('download-progress', (progress) => this.onProgress(progress)),
            updater.on('update-downloaded', (info) => this.onDownloaded(info))
        );
        this.schedule();
    }

    /** Stops the schedule and unsubscribes (quitting; tests). */
    dispose(): void {
        for (const timer of this.pendingTimers) this.timers.clearTimeout(timer);
        this.pendingTimers.clear();
        for (const off of this.unsubscribe.splice(0)) off();
    }

    /**
     * Runs `fn` once after `ms`, unless disposed first.
     * @param ms the delay
     * @param fn what to run
     */
    private later(ms: number, fn: () => void): void {
        const timer = this.timers.setTimeout(() => {
            this.pendingTimers.delete(timer);
            fn();
        }, ms);
        this.pendingTimers.add(timer);
    }

    /** The first check after start, then the periodic one (each scheduled after the previous finished). */
    private schedule(): void {
        const scheduledCheck = (reason: 'startup' | 'poll') =>
            this.runCheck(reason).catch((cause) =>
                this.o.log.error(`the ${reason} update check failed`, { cause: describeUpdateFailure(cause) })
            );
        this.later(FIRST_CHECK_DELAY_MS, () => void scheduledCheck('startup'));
        const every = () => this.later(CHECK_INTERVAL_MS, () => void scheduledCheck('poll').finally(every));
        every();
    }

    // ---- check

    /**
     * electron-updater's check, allowing an older release for this one call when asked.
     * @param allowDowngrade accept an older release
     */
    private async readFeed(allowDowngrade: boolean): Promise<void> {
        const updater = this.o.updater;
        const before = updater.allowDowngrade();
        if (allowDowngrade) updater.setAllowDowngrade(true);
        try {
            await updater.checkForUpdates();
        } finally {
            try {
                updater.setAllowDowngrade(before);
            } catch {
                // Restoring the flag is best effort; the next check sets it again.
            }
        }
    }

    /**
     * A check. Not while quitting, before setup, with updates off or during a download, or while another job runs. An
     * offer on screen stays there during the check (finding it again changes nothing).
     * @param reason who asked (startup, poll, web-ui, menu, install)
     * @param allowDowngrade accept an older release
     * @returns whether a check ran
     */
    private async runCheck(reason: string, allowDowngrade = false): Promise<boolean> {
        if (this.o.quitting.get() || !this.ready || this.state.status === 'disabled') return false;
        if (this.state.status === 'downloading') {
            this.o.log.info('not checking for updates during a download', { reason });
            return false;
        }
        if (!this.claim('check')) return false;
        try {
            if (!this.offerShown()) this.apply({ kind: 'check-started', at: this.stamp() });
            this.o.log.info('checking for updates', { reason });
            try {
                await this.readFeed(allowDowngrade);
            } catch (error) {
                if (!(error instanceof UpdaterOperationError)) throw error;
                this.apply({ kind: 'check-failed', at: this.stamp(), message: error.message });
                this.o.log.error(error.message, { cause: describeUpdateFailure(error.cause), channel: error.channel });
            }
            return true;
        } finally {
            this.release('check');
        }
    }

    // ---- download

    /**
     * Downloads the offered release. The install flow reads the feed itself and passes `refreshFirst: false`, so a
     * second read can't land on a stale, older answer.
     * @param refreshFirst read the feed again before downloading
     */
    private async downloadOffer(refreshFirst: boolean): Promise<{ accepted: boolean; completed: boolean }> {
        const claimed = await this.claimAfterCheck('download', () => this.ready && this.state.status === 'available');
        if (!claimed) return { accepted: false, completed: false };
        try {
            if (refreshFirst) {
                this.o.log.info('checking for updates', { reason: 'download' });
                try {
                    await this.readFeed(false);
                } catch (error) {
                    // electron-updater keeps its previous answer when a check fails, so the known offer still downloads.
                    if (!(error instanceof UpdaterOperationError)) throw error;
                    this.o.log.warn(error.message, { cause: describeUpdateFailure(error.cause) });
                }
            }
            if (this.state.status !== 'available') return { accepted: true, completed: false };
            this.apply({ kind: 'download-started' });
            this.o.updater.setDisableDifferentialDownload(isIntelBuildOnArm(this.o.environment.runtimeInfo));
            this.o.log.info('downloading the update', { version: this.state.availableVersion });
            await this.o.updater.downloadUpdate();
            return { accepted: true, completed: true };
        } catch (error) {
            const known = error instanceof UpdaterOperationError;
            const cause = describeUpdateFailure(known ? error.cause : error);
            const message = known ? `${error.message} ${cause}` : 'The update download stopped on an unexpected error.';
            this.apply({ kind: 'download-failed', message });
            this.o.log.error(known ? error.message : message, { cause });
            return { accepted: true, completed: false };
        } finally {
            this.release('download');
        }
    }

    // ---- the install record

    /** Where the install record is. */
    private get recordPath(): string {
        return join(this.o.environment.runtimeDir, INSTALL_RECORD_FILE);
    }

    /**
     * Writes the install record (this version, the one being installed), via a temp file so it is never half there.
     * @param targetVersion the version being installed
     */
    private writeRecord(targetVersion: string): void {
        const record: InstallRecord = { fromVersion: this.o.environment.appVersion, targetVersion };
        try {
            mkdirSync(this.o.environment.runtimeDir, { recursive: true });
            writeFileSync(`${this.recordPath}.tmp`, JSON.stringify(record));
            renameSync(`${this.recordPath}.tmp`, this.recordPath);
        } catch (e) {
            this.o.log.warn('could not write the install record', { cause: describeUpdateFailure(e) });
        }
    }

    /** Removes the install record. */
    private dropRecord(): void {
        rmSync(this.recordPath, { force: true });
    }

    /**
     * Reads the record the last install left. When that install applied (or there is no usable record) the record is
     * deleted; when it did not, it stays, so every start until the next successful install reports it.
     * @returns the version that failed to install, or null
     */
    private takeUnappliedInstall(): string | null {
        let target: string | null = null;
        try {
            const raw = JSON.parse(readFileSync(this.recordPath, 'utf8')) as Partial<InstallRecord> | null;
            if (typeof raw?.fromVersion === 'string' && typeof raw.targetVersion === 'string')
                target = unappliedTarget(
                    { fromVersion: raw.fromVersion, targetVersion: raw.targetVersion },
                    this.o.environment.appVersion
                );
        } catch {
            // No record, or not one we can read: nothing to report.
        }
        if (target === null) this.dropRecord();
        return target;
    }

    // ---- install

    /**
     * Puts things back after an install failed once the server was stopped: not quitting any more, no record, the
     * server running again if it ran before, and the download offered again with the reason. Only the install that
     * holds the slot does this (an error event after a successful hand-off must not).
     * @param message why the install failed
     */
    private undoInstall(message: string): void {
        if (this.job !== 'install') return;
        this.job = 'install-recovery';
        try {
            this.o.quitting.set(false);
            this.dropRecord();
            if (this.serverRanBeforeInstall) {
                this.serverRanBeforeInstall = false;
                try {
                    this.o.backend.start();
                } catch (e) {
                    this.o.log.error('could not start the Forge server again after the failed install', {
                        cause: describeUpdateFailure(e),
                    });
                }
            }
            this.apply({ kind: 'install-failed', message });
        } catch (e) {
            this.o.log.error('putting things back after the failed install went wrong', {
                cause: describeUpdateFailure(e),
            });
        } finally {
            this.release('install-recovery');
        }
    }

    /**
     * Stops the server and hands over to the installer. On success the app quits, so the slot is never released.
     * @param expectedVersion only install this downloaded version
     */
    private async handOverToInstaller(
        expectedVersion?: string
    ): Promise<{ accepted: boolean; completed: boolean; failed: boolean }> {
        const downloadMatches = () =>
            this.state.downloadedVersion !== null &&
            (expectedVersion === undefined || this.state.downloadedVersion === expectedVersion);
        const claimed = await this.claimAfterCheck(
            'install',
            () => !this.o.quitting.get() && this.ready && downloadMatches(),
            // Installable: downloaded, or an error that isn't about the check or the download (the file is fine).
            () =>
                this.state.status === 'downloaded' ||
                (this.state.status === 'error' &&
                    (this.state.errorContext === null || this.state.errorContext === 'install'))
        );
        if (!claimed) return { accepted: false, completed: false, failed: false };

        this.o.quitting.set(true);
        this.serverRanBeforeInstall = false;
        const version = this.state.downloadedVersion;
        try {
            if (version !== null) this.writeRecord(version);
            // stop() marks the server as not wanted, so ask first whether it was running.
            this.serverRanBeforeInstall = this.o.backend.isRunning();
            this.o.log.info('stopping the Forge server for the install', { version });
            // Everything the server started must be gone before the installer replaces the files.
            await this.o.backend.stop({ timeoutMs: SERVER_STOP_TIMEOUT_MS });
            this.o.log.info('starting the installer', { version });
            this.o.updater.quitAndInstall({ isSilent: true, isForceRunAfter: true });
            return { accepted: true, completed: false, failed: false };
        } catch (error) {
            const known = error instanceof UpdaterOperationError;
            const message = known ? error.message : 'The update install stopped on an unexpected error.';
            this.undoInstall(message);
            this.o.log.error(message, {
                cause: describeUpdateFailure(known ? error.cause : error),
                ...(known && error.install ? error.install : {}),
            });
            return { accepted: true, completed: false, failed: true };
        }
    }

    /** Whether the downloaded installer went missing (a cleanup tool emptied the cache). */
    private downloadMissing(): boolean {
        if (this.downloadedPath === null) return false;
        try {
            return !existsSync(this.downloadedPath);
        } catch {
            return false;
        }
    }

    /**
     * The whole install: download again when the file is gone; otherwise read the feed once more and, when a newer
     * release than the download appeared, download that one instead. Then hand over to the installer.
     * @param expectedVersion only install this downloaded version
     */
    private async installFlow(expectedVersion?: string): Promise<PreparedInstallResult> {
        const result = (r: { accepted: boolean; completed: boolean; failed: boolean }): PreparedInstallResult => ({
            ...r,
            state: this.state,
        });
        if (this.o.quitting.get()) return result({ accepted: false, completed: false, failed: false });

        const held = this.state;
        const heldVersion = held.downloadedVersion;
        const holdsExpected =
            heldVersion !== null && (expectedVersion === undefined || heldVersion === expectedVersion);
        let target = expectedVersion;

        /**
         * Downloads what the state offers now; null when that worked, else the result to return.
         * @param refreshFirst read the feed again before downloading
         */
        const redownload = async (refreshFirst: boolean) => {
            const d = await this.downloadOffer(refreshFirst);
            if (!d.completed) return result({ accepted: d.accepted, completed: false, failed: d.accepted });
            // The page named the version it confirmed; what is on disk now is what gets installed.
            if (expectedVersion !== undefined) target = this.state.downloadedVersion ?? expectedVersion;
            return null;
        };

        if (holdsExpected && this.downloadMissing()) {
            this.o.log.warn('the downloaded update is gone; downloading it again', { version: heldVersion });
            this.apply({ kind: 'download-lost' });
            const failed = await redownload(true);
            if (failed) return failed;
        } else if (holdsExpected && (await this.runCheck('install')) && this.state.status === 'available') {
            const found = this.state.availableVersion;
            // electron-updater compares the feed with the running build, not with the download: an "available"
            // that isn't newer than the download is the same (or an older, stale) release.
            if (found === null || compareVersions(found, heldVersion) <= 0) this.show(held);
            else {
                const failed = await redownload(false);
                if (failed) return failed;
            }
        }
        return result(await this.handOverToInstaller(target));
    }

    // ---- what the page and the menu call

    /**
     * A check someone asked for.
     * @param reason who asked
     * @param options allowDowngrade for a deliberate switch to an older release (unused with one channel)
     */
    async check(reason: string, options?: { allowDowngrade?: boolean }): Promise<UpdateCheckResult> {
        if (!this.ready) return { checked: false, state: this.state };
        const checked = await this.runCheck(reason, options?.allowDowngrade === true);
        return { checked, state: this.state };
    }

    /** Downloads the offer; progress reaches the window through the state. */
    async download(): Promise<UpdateActionResult> {
        const { accepted, completed } = await this.downloadOffer(true);
        return { accepted, completed, state: this.state };
    }

    /**
     * Installs the download and restarts.
     * @param expectedVersion only this downloaded version (the version the page asked to confirm)
     */
    async install(expectedVersion?: string): Promise<UpdateActionResult> {
        const { accepted, completed, state } = await this.installFlow(expectedVersion);
        return { accepted, completed, state };
    }

    /**
     * Installs a download the page prepared, saying whether the install failed.
     * @param expectedVersion the downloaded version
     */
    installPrepared(expectedVersion: string): Promise<PreparedInstallResult> {
        return this.installFlow(expectedVersion);
    }

    // ---- electron-updater's events

    /**
     * update-available: a new offer with its notes. The offer already on screen is left alone.
     * @param raw the event's info
     */
    private onOffered(raw: unknown): void {
        try {
            const info = raw as OfferInfo | undefined;
            if (typeof info?.version !== 'string') throw new Error('update-available came without a version');
            if (this.offerShown() && this.state.availableVersion === info.version) return;
            const notes = releaseNoteGroups(notesForOffer(info), info.version, info.releaseDate);
            this.apply({
                kind: 'offered',
                at: this.stamp(),
                version: info.version,
                notes: notes.releaseNotes,
                omitted: notes.omittedReleaseCount,
            });
            this.loggedPercent = -1;
            this.o.log.info('an update is available', {
                version: info.version,
                noteGroups: notes.releaseNotes.length,
                omitted: notes.omittedReleaseCount,
            });
        } catch (e) {
            this.o.log.warn('could not handle update-available', { cause: describeUpdateFailure(e) });
        }
    }

    /** update-not-available. */
    private onNothingNewer(): void {
        this.apply({ kind: 'nothing-newer', at: this.stamp() });
        this.loggedPercent = -1;
        this.o.log.info('no newer release');
    }

    /**
     * error: during an install it is the install failing (macOS refusing the restart, say), which puts things back.
     * With no job running it is shown. During a check or download the job reports its own failure.
     * @param error what electron-updater reported
     */
    private onUpdaterError(error: unknown): void {
        const during =
            this.job === null
                ? 'in the background'
                : `during ${this.job === 'install-recovery' ? 'install' : this.job}`;
        const message = `The updater reported an error ${during}.`;
        if (this.job === 'install') this.undoInstall(message);
        else if (this.job === null) this.apply({ kind: 'background-error', at: this.stamp(), message });
        this.o.log.error(message, { cause: describeUpdateFailure(error) });
    }

    /**
     * download-progress: to the window on every new 10% (and at 100%), to the log at each 10% mark.
     * @param raw the event's progress info
     */
    private onProgress(raw: unknown): void {
        try {
            const percent = (raw as { percent?: unknown } | undefined)?.percent;
            if (typeof percent !== 'number') throw new Error('download-progress came without a percent');
            const shown = this.state.status === 'downloading' ? this.state.downloadPercent : null;
            const newStep = shown === null || Math.floor(shown / 10) !== Math.floor(percent / 10) || percent === 100;
            // A message still on screen (a retried download's old error) goes away with the first progress.
            if (newStep || this.state.message !== null) this.apply({ kind: 'download-progress', percent });
            const mark = Math.floor(percent / 10) * 10;
            if (mark > this.loggedPercent) {
                this.loggedPercent = mark;
                this.o.log.info('downloading', { percent: Math.floor(percent) });
            }
        } catch (e) {
            this.o.log.warn('could not handle download-progress', { cause: describeUpdateFailure(e) });
        }
    }

    /**
     * update-downloaded: ready to install.
     * @param raw the event's info
     */
    private onDownloaded(raw: unknown): void {
        try {
            const info = raw as OfferInfo | undefined;
            if (typeof info?.version !== 'string') throw new Error('update-downloaded came without a version');
            this.downloadedPath = typeof info.downloadedFile === 'string' ? info.downloadedFile : null;
            this.apply({ kind: 'download-finished', version: info.version });
            this.o.log.info('the update is downloaded', { version: info.version });
        } catch (e) {
            this.o.log.warn('could not handle update-downloaded', { cause: describeUpdateFailure(e) });
        }
    }
}
