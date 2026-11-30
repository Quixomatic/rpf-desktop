/**
 * The desktop updater's state and its transitions (.plans/forge-desktop.md §4.7, D5), after the reference app's
 * updates/updateMachine.ts and its DesktopUpdateState contract: pure functions, one per updater event, so the table is
 * tested without Electron (test/updates.ts). The page (forge-app lib/desktop-update.ts) reads the same shape.
 */

/** Where the updater is. */
export type DesktopUpdateStatus =
    | 'disabled'
    | 'idle'
    | 'checking'
    | 'up-to-date'
    | 'available'
    | 'downloading'
    | 'downloaded'
    | 'error';

/** The CPU of the machine, and of the app build that runs on it. */
export type DesktopRuntimeArch = 'arm64' | 'x64' | 'other';

/** The update feed's channel (the app ships stable builds only for now: `latest`). */
export type DesktopUpdateChannel = 'latest';

/** What the app knows about the machine it runs on (an Intel build under Rosetta switches to arm64 by updating). */
export interface DesktopRuntimeInfo {
    hostArch: DesktopRuntimeArch;
    appArch: DesktopRuntimeArch;
    runningUnderArm64Translation: boolean;
}

/** One release's notes, as the update offer shows them (release-notes.ts). */
export interface DesktopUpdateReleaseNote {
    version: string;
    items: string[];
    totalItems: number;
    releasedAt?: string;
    /** Paragraph-style summaries keep their fixes in `items`. */
    intro?: string;
    stats?: string;
    footer?: string;
}

/** The updater's state, sent to the window on every change. */
export interface DesktopUpdateState {
    enabled: boolean;
    status: DesktopUpdateStatus;
    channel: DesktopUpdateChannel;
    currentVersion: string;
    hostArch: DesktopRuntimeArch;
    appArch: DesktopRuntimeArch;
    runningUnderArm64Translation: boolean;
    availableVersion: string | null;
    downloadedVersion: string | null;
    releaseNotes: DesktopUpdateReleaseNote[];
    omittedReleaseCount: number;
    downloadPercent: number | null;
    checkedAt: string | null;
    message: string | null;
    errorContext: 'check' | 'download' | 'install' | null;
    canRetry: boolean;
    /** The version an update installed before this start did not apply (this app is still the old one). */
    notAppliedVersion?: string;
}

/** The answer to a download or install request. */
export interface DesktopUpdateActionResult {
    accepted: boolean;
    completed: boolean;
    state: DesktopUpdateState;
}

/** The answer to a check request. */
export interface DesktopUpdateCheckResult {
    checked: boolean;
    state: DesktopUpdateState;
}

/**
 * The status after a failed download: the offer stays when there is one.
 * @param currentState the state before
 */
function nextStatusAfterDownloadFailure(currentState: DesktopUpdateState): DesktopUpdateStatus {
    return currentState.availableVersion ? 'available' : 'error';
}

/**
 * Whether a failed download can be retried (there is still an offer).
 * @param currentState the state before
 */
function getCanRetryAfterDownloadFailure(currentState: DesktopUpdateState): boolean {
    return currentState.availableVersion !== null;
}

/**
 * The state before the updater is configured: off until configure() decides.
 * @param currentVersion the running app's version
 * @param runtimeInfo the machine's and the build's CPU
 * @param channel the feed channel
 */
export function createInitialDesktopUpdateState(
    currentVersion: string,
    runtimeInfo: DesktopRuntimeInfo,
    channel: DesktopUpdateChannel
): DesktopUpdateState {
    return {
        enabled: false,
        status: 'disabled',
        channel,
        currentVersion,
        hostArch: runtimeInfo.hostArch,
        appArch: runtimeInfo.appArch,
        runningUnderArm64Translation: runtimeInfo.runningUnderArm64Translation,
        availableVersion: null,
        downloadedVersion: null,
        releaseNotes: [],
        omittedReleaseCount: 0,
        downloadPercent: null,
        checkedAt: null,
        message: null,
        errorContext: null,
        canRetry: false,
    };
}

/**
 * A check starts. A downloaded update keeps its notes and its full progress.
 * @param state the state before
 * @param checkedAt now (ISO)
 */
export function reduceDesktopUpdateStateOnCheckStart(state: DesktopUpdateState, checkedAt: string): DesktopUpdateState {
    const hasDownloadedUpdate = state.downloadedVersion !== null;
    return {
        ...state,
        status: 'checking',
        checkedAt,
        releaseNotes: hasDownloadedUpdate ? state.releaseNotes : [],
        omittedReleaseCount: hasDownloadedUpdate ? state.omittedReleaseCount : 0,
        message: null,
        downloadPercent: hasDownloadedUpdate ? 100 : null,
        errorContext: null,
        canRetry: false,
    };
}

/**
 * A check failed. A downloaded update stays installable.
 * @param state the state before
 * @param message why
 * @param checkedAt now (ISO)
 */
export function reduceDesktopUpdateStateOnCheckFailure(
    state: DesktopUpdateState,
    message: string,
    checkedAt: string
): DesktopUpdateState {
    if (state.downloadedVersion !== null) {
        return {
            ...state,
            status: 'downloaded',
            message: null,
            checkedAt,
            downloadPercent: 100,
            errorContext: null,
            canRetry: true,
        };
    }

    return {
        ...state,
        status: 'error',
        message,
        checkedAt,
        downloadPercent: null,
        errorContext: 'check',
        canRetry: true,
    };
}

/**
 * The feed offers a version. Finding the downloaded one again keeps it downloaded.
 * @param state the state before
 * @param version the offered version
 * @param checkedAt now (ISO)
 * @param releaseNotes its notes
 * @param omittedReleaseCount notes left out
 */
export function reduceDesktopUpdateStateOnUpdateAvailable(
    state: DesktopUpdateState,
    version: string,
    checkedAt: string,
    releaseNotes: DesktopUpdateReleaseNote[] = [],
    omittedReleaseCount = 0
): DesktopUpdateState {
    const isDownloadedVersion = state.downloadedVersion === version;
    const preserveReleaseNotes = isDownloadedVersion && releaseNotes.length === 0;
    return {
        ...state,
        status: isDownloadedVersion ? 'downloaded' : 'available',
        availableVersion: version,
        downloadedVersion: isDownloadedVersion ? version : null,
        releaseNotes: preserveReleaseNotes ? state.releaseNotes : releaseNotes,
        omittedReleaseCount: preserveReleaseNotes ? state.omittedReleaseCount : omittedReleaseCount,
        downloadPercent: isDownloadedVersion ? 100 : null,
        checkedAt,
        message: null,
        errorContext: null,
        canRetry: isDownloadedVersion,
    };
}

/**
 * The feed has nothing newer. A downloaded update stays installable.
 * @param state the state before
 * @param checkedAt now (ISO)
 */
export function reduceDesktopUpdateStateOnNoUpdate(state: DesktopUpdateState, checkedAt: string): DesktopUpdateState {
    if (state.downloadedVersion !== null) {
        return {
            ...state,
            status: 'downloaded',
            availableVersion: state.downloadedVersion,
            downloadPercent: 100,
            checkedAt,
            message: null,
            errorContext: null,
            canRetry: true,
        };
    }

    return {
        ...state,
        status: 'up-to-date',
        availableVersion: null,
        downloadedVersion: null,
        releaseNotes: [],
        omittedReleaseCount: 0,
        downloadPercent: null,
        checkedAt,
        message: null,
        errorContext: null,
        canRetry: false,
    };
}

/**
 * A download starts.
 * @param state the state before
 */
export function reduceDesktopUpdateStateOnDownloadStart(state: DesktopUpdateState): DesktopUpdateState {
    return {
        ...state,
        status: 'downloading',
        downloadPercent: 0,
        message: null,
        errorContext: null,
        canRetry: false,
    };
}

/**
 * A download failed: the offer stays (retry), or it is an error.
 * @param state the state before
 * @param message why
 */
export function reduceDesktopUpdateStateOnDownloadFailure(
    state: DesktopUpdateState,
    message: string
): DesktopUpdateState {
    return {
        ...state,
        status: nextStatusAfterDownloadFailure(state),
        message,
        downloadPercent: null,
        errorContext: 'download',
        canRetry: getCanRetryAfterDownloadFailure(state),
    };
}

/**
 * Download progress.
 * @param state the state before
 * @param percent 0-100
 */
export function reduceDesktopUpdateStateOnDownloadProgress(
    state: DesktopUpdateState,
    percent: number
): DesktopUpdateState {
    return {
        ...state,
        status: 'downloading',
        downloadPercent: percent,
        message: null,
        errorContext: null,
        canRetry: false,
    };
}

/**
 * The download finished.
 * @param state the state before
 * @param version the downloaded version
 */
export function reduceDesktopUpdateStateOnDownloadComplete(
    state: DesktopUpdateState,
    version: string
): DesktopUpdateState {
    return {
        ...state,
        status: 'downloaded',
        availableVersion: version,
        downloadedVersion: version,
        downloadPercent: 100,
        message: null,
        errorContext: null,
        canRetry: true,
    };
}

/**
 * The downloaded file is gone (a cache cleaner): back to an offer that downloads again.
 * @param state the state before
 */
export function reduceDesktopUpdateStateOnDownloadLost(state: DesktopUpdateState): DesktopUpdateState {
    if (state.downloadedVersion === null) return state;
    return {
        ...state,
        status: 'available',
        availableVersion: state.downloadedVersion,
        downloadedVersion: null,
        downloadPercent: null,
        message: null,
        errorContext: null,
        canRetry: false,
    };
}

/**
 * The install failed: the download stays, with the reason.
 * @param state the state before
 * @param message why
 */
export function reduceDesktopUpdateStateOnInstallFailure(
    state: DesktopUpdateState,
    message: string
): DesktopUpdateState {
    return {
        ...state,
        status: 'downloaded',
        message,
        errorContext: 'install',
        canRetry: true,
    };
}

/** What an install recorded before quitting (the next start compares it with its own version). */
export interface DesktopUpdateInstallRecord {
    fromVersion: string;
    targetVersion: string;
}

/**
 * The version an install did not apply: the app started again as the version that installed it.
 * @param record the install record
 * @param appVersion this start's version
 * @returns the target version, or null when the install applied (or the record is someone else's)
 */
export function resolveNotAppliedInstallVersion(record: DesktopUpdateInstallRecord, appVersion: string): string | null {
    return record.fromVersion === appVersion && record.targetVersion !== appVersion ? record.targetVersion : null;
}
