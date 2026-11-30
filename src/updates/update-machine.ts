/**
 * What the desktop updater shows, and how each thing that happens to it changes that (.plans/forge-desktop.md §4.7,
 * D5). Pure data in, data out: desktop-updates.ts feeds it events and sends the result to the window, and
 * test/updates.ts checks the transitions without Electron. The page (forge-app lib/desktop-update.ts) reads the same
 * fields, so renaming one here is a change to that contract too.
 */

/** The CPU of the machine, or of the app build running on it. */
export type RuntimeArch = 'arm64' | 'x64' | 'other';

/** Which CPUs are in play: an Intel build under Rosetta moves to the arm64 build through its next update. */
export interface RuntimeInfo {
    hostArch: RuntimeArch;
    appArch: RuntimeArch;
    runningUnderArm64Translation: boolean;
}

/** The feed channel. Only stable builds ship, so there is one. */
export type UpdateChannel = 'latest';

/** The updater's phases, as the page names them (the page keeps the same list). */
export const UPDATE_PHASES = [
    'disabled',
    'idle',
    'checking',
    'up-to-date',
    'available',
    'downloading',
    'downloaded',
    'error',
] as const;

/** One of UPDATE_PHASES. */
export type UpdatePhase = (typeof UPDATE_PHASES)[number];

/** One release's notes, already reduced to short plain-text items (release-notes.ts). */
export interface ReleaseNoteGroup {
    version: string;
    /** Newest first, at most a handful. */
    items: string[];
    /** How many items the release had before trimming. */
    totalItems: number;
    /** Only the offered release carries a date (the feed dates nothing else). */
    releasedAt?: string;
}

/** Everything the window needs to draw the update pill and the About section. */
export interface UpdateState {
    // Identity of this install.
    currentVersion: string;
    channel: UpdateChannel;
    hostArch: RuntimeArch;
    appArch: RuntimeArch;
    runningUnderArm64Translation: boolean;

    // Where the updater is.
    enabled: boolean;
    status: UpdatePhase;
    checkedAt: string | null;

    // The offer, and the copy of it on disk.
    availableVersion: string | null;
    downloadedVersion: string | null;
    downloadPercent: number | null;
    releaseNotes: ReleaseNoteGroup[];
    omittedReleaseCount: number;

    // The last problem, if the current phase came from one.
    message: string | null;
    errorContext: 'check' | 'download' | 'install' | null;
    canRetry: boolean;

    /** Set when the previous start installed this version and the app came back as the old one. */
    notAppliedVersion?: string;
}

/** The answer to a download or install request from the page. */
export interface UpdateActionResult {
    accepted: boolean;
    completed: boolean;
    state: UpdateState;
}

/** The answer to a check request from the page or the menu. */
export interface UpdateCheckResult {
    checked: boolean;
    state: UpdateState;
}

/** Written just before quitAndInstall, read on the next start. */
export interface InstallRecord {
    fromVersion: string;
    targetVersion: string;
}

/** Everything that moves the state. `at` is an ISO timestamp. */
export type UpdateEvent =
    | { kind: 'check-started'; at: string }
    | { kind: 'check-failed'; at: string; message: string }
    | { kind: 'offered'; at: string; version: string; notes?: ReleaseNoteGroup[]; omitted?: number }
    | { kind: 'nothing-newer'; at: string }
    | { kind: 'download-started' }
    | { kind: 'download-progress'; percent: number }
    | { kind: 'download-failed'; message: string }
    | { kind: 'download-finished'; version: string }
    | { kind: 'download-lost' }
    | { kind: 'install-failed'; message: string }
    | { kind: 'background-error'; at: string; message: string };

/**
 * The state before configure() has looked at the build: off, nothing known.
 * @param currentVersion the running app's version
 * @param runtime the machine's and the build's CPU
 * @param channel the feed channel
 */
export function startingUpdateState(currentVersion: string, runtime: RuntimeInfo, channel: UpdateChannel): UpdateState {
    return {
        currentVersion,
        channel,
        hostArch: runtime.hostArch,
        appArch: runtime.appArch,
        runningUnderArm64Translation: runtime.runningUnderArm64Translation,
        enabled: false,
        status: 'disabled',
        checkedAt: null,
        availableVersion: null,
        downloadedVersion: null,
        downloadPercent: null,
        releaseNotes: [],
        omittedReleaseCount: 0,
        message: null,
        errorContext: null,
        canRetry: false,
    };
}

/**
 * The state with `patch` applied and no problem reported: most events clear the last message, so that is the default
 * and an event that reports one says so in its patch.
 * @param state the state before
 * @param patch the changed fields
 */
function settled(state: UpdateState, patch: Partial<UpdateState>): UpdateState {
    return { ...state, message: null, errorContext: null, ...patch };
}

/**
 * A download that is on disk stays the thing to install whatever a later check says. This is the state that keeps it
 * (status and full progress), used by the check results that would otherwise drop it.
 * @param state the state before (with a download)
 * @param at when
 * @param pointOfferAtDownload also make the offer the downloaded version (a check that found nothing newer)
 */
function keepingDownload(state: UpdateState, at: string, pointOfferAtDownload: boolean): UpdateState {
    return settled(state, {
        status: 'downloaded',
        downloadPercent: 100,
        checkedAt: at,
        canRetry: true,
        ...(pointOfferAtDownload ? { availableVersion: state.downloadedVersion } : {}),
    });
}

/**
 * The state after an event.
 * @param state the state before
 * @param event what happened
 */
export function nextUpdateState(state: UpdateState, event: UpdateEvent): UpdateState {
    const hasDownload = state.downloadedVersion !== null;
    switch (event.kind) {
        case 'check-started':
            // A download keeps its notes and progress while the feed is read again; anything else starts blank.
            return settled(state, {
                status: 'checking',
                checkedAt: event.at,
                releaseNotes: hasDownload ? state.releaseNotes : [],
                omittedReleaseCount: hasDownload ? state.omittedReleaseCount : 0,
                downloadPercent: hasDownload ? 100 : null,
                canRetry: false,
            });

        case 'check-failed':
            if (hasDownload) return keepingDownload(state, event.at, false);
            return {
                ...state,
                status: 'error',
                checkedAt: event.at,
                downloadPercent: null,
                message: event.message,
                errorContext: 'check',
                canRetry: true,
            };

        case 'offered': {
            // Finding the version that is already downloaded is not a new offer.
            const alreadyHave = state.downloadedVersion === event.version;
            const notes = event.notes ?? [];
            // A re-check of the downloaded version that came without notes keeps the ones shown.
            const keepNotes = alreadyHave && notes.length === 0;
            return settled(state, {
                status: alreadyHave ? 'downloaded' : 'available',
                checkedAt: event.at,
                availableVersion: event.version,
                downloadedVersion: alreadyHave ? event.version : null,
                downloadPercent: alreadyHave ? 100 : null,
                releaseNotes: keepNotes ? state.releaseNotes : notes,
                omittedReleaseCount: keepNotes ? state.omittedReleaseCount : (event.omitted ?? 0),
                canRetry: alreadyHave,
            });
        }

        case 'nothing-newer':
            if (hasDownload) return keepingDownload(state, event.at, true);
            return settled(state, {
                status: 'up-to-date',
                checkedAt: event.at,
                availableVersion: null,
                downloadedVersion: null,
                downloadPercent: null,
                releaseNotes: [],
                omittedReleaseCount: 0,
                canRetry: false,
            });

        case 'download-started':
            return settled(state, { status: 'downloading', downloadPercent: 0, canRetry: false });

        case 'download-progress':
            return settled(state, { status: 'downloading', downloadPercent: event.percent, canRetry: false });

        case 'download-failed': {
            // With an offer still known, the page goes back to it (and its Download button); without one it is an error.
            const offerKnown = state.availableVersion !== null;
            return {
                ...state,
                status: offerKnown ? 'available' : 'error',
                downloadPercent: null,
                message: event.message,
                errorContext: 'download',
                canRetry: offerKnown,
            };
        }

        case 'download-finished':
            return settled(state, {
                status: 'downloaded',
                availableVersion: event.version,
                downloadedVersion: event.version,
                downloadPercent: 100,
                canRetry: true,
            });

        case 'download-lost':
            // The file went away (a disk cleaner): offer the same version again, to be downloaded again.
            if (!hasDownload) return state;
            return settled(state, {
                status: 'available',
                availableVersion: state.downloadedVersion,
                downloadedVersion: null,
                downloadPercent: null,
                canRetry: false,
            });

        case 'install-failed':
            // The download is still there; the page offers the install again, with the reason.
            return { ...state, status: 'downloaded', message: event.message, errorContext: 'install', canRetry: true };

        case 'background-error':
            // An updater error nobody asked for: shown, keeping whatever context the last action left.
            return {
                ...state,
                status: 'error',
                checkedAt: event.at,
                downloadPercent: null,
                message: event.message,
                canRetry: state.availableVersion !== null || hasDownload,
            };
    }
}

/**
 * Whether the last install did not take: the app that wrote the record started again instead of the new version.
 * @param record what the install wrote before quitting
 * @param runningVersion this start's version
 * @returns the version that should have been installed, or null when the install applied (or the record is stale)
 */
export function unappliedTarget(record: InstallRecord, runningVersion: string): string | null {
    const cameBackAsOld = record.fromVersion === runningVersion;
    const wasAnUpgrade = record.targetVersion !== runningVersion;
    return cameBackAsOld && wasAnUpgrade ? record.targetVersion : null;
}
