import { isAbsolute, posix, win32 } from 'node:path';
import { APP_IDENTITY } from './config.ts';

/**
 * Deep links (`rpforge://`, .plans/forge-desktop.md §4.3), after the reference app's activation handling: a link opens
 * the app, or reaches the running one (Windows/Linux: the second launch's argv, through the single-instance lock;
 * macOS: `open-url`, which can fire before the app is ready, so links queue until the server is).
 *
 * - `rpforge://open?dir=<absolute folder>`: open (and register) a project, then focus the window on it. Any web page
 *   can make one, and Forge works in the folders it opens (git, a preview server), so decideOpenLink judges the folder
 *   first: never one on the network, and a new one only when the person says so;
 * - `rpforge://focus` (or `rpforge://`, `rpforge://enter`): bring the window forward, optionally at `?path=/p/<id>`.
 *
 * Electron-free: parsing is tested on its own.
 */

/** What a link asks for. */
export type DeepLink = { kind: 'open'; dir: string } | { kind: 'focus'; path?: string };

/**
 * Parses a link of this app's scheme.
 * @param raw the URL
 * @param scheme the copy's scheme (`rpforge`, or `rpforge-dev` for the dev copy; identity.ts)
 * @returns the request, or null for anything else (other schemes, unknown actions, relative folders)
 */
export function parseDeepLink(raw: string, scheme: string = APP_IDENTITY.scheme): DeepLink | null {
    let url: URL;
    try {
        url = new URL(raw);
    } catch {
        return null;
    }
    if (url.protocol !== `${scheme}:`) return null;
    // `rpforge://open?dir=` puts the action in the host; `rpforge:open?dir=` in the path. Accept both.
    const action = (url.host || url.pathname.replace(/^\/+/, '')).replace(/\/+$/, '').toLowerCase();
    if (action === 'open') {
        const dir = url.searchParams.get('dir');
        // Only absolute folders: a relative one would resolve against whatever folder the app happened to start in.
        return dir && isAbsolute(dir) ? { kind: 'open', dir } : null;
    }
    if (action === '' || action === 'focus' || action === 'enter') {
        const path = url.searchParams.get('path') || undefined;
        // A Forge page only (`/p/<id>`, `/settings`...): never a scheme-relative or absolute URL.
        if (path && (!path.startsWith('/') || path.startsWith('//') || /[\\\r\n]/.test(path))) return { kind: 'focus' };
        return { kind: 'focus', path };
    }
    return null;
}

/** Where a link's folder is, as far as its text tells. */
export type LinkFolderKind = 'local' | 'network' | 'device';

/** Characters Windows allows in no file or folder name (a drive's colon aside). */
// eslint-disable-next-line no-control-regex
const WINDOWS_NEVER_IN_NAMES = /[<>:"|?*\u0000-\u001f]/;
/** Where macOS and Linux mount a server's folder the moment something looks at it. */
const POSIX_AUTOMOUNTS = /^\/(?:System\/Volumes\/Data\/)?(?:net|network)(?:\/|$)/i;

/**
 * Where a link's folder is, judged from its text alone: not even whether it exists is looked up, since on Windows
 * looking at `\\server\share` already connects to that server, and may sign in to it.
 *
 * The path is normalized first (`//server/share` and `/\server/share` are the same place as `\\server\share`). On
 * Windows only a plain drive path is local; whatever still starts with two backslashes is a server, WSL's
 * `\\wsl.localhost` included, or a device path. A mapped drive looks local: the person made that connection, and a new
 * folder is asked about anyway.
 * @param dir an absolute folder
 * @param platform the OS
 * @returns the kind, and the normalized path to use from here on (what was judged is what gets opened)
 */
export function linkFolder(
    dir: string,
    platform: NodeJS.Platform = process.platform
): { kind: LinkFolderKind; path: string } {
    if (platform !== 'win32') {
        const path = posix.resolve(dir);
        if (/^\/(?:dev|proc|sys)(?:\/|$)/.test(path)) return { kind: 'device', path };
        return { kind: POSIX_AUTOMOUNTS.test(path) ? 'network' : 'local', path };
    }
    const path = win32.resolve(dir);
    if (/^\\\\[?.](?:\\|$)/.test(path)) return { kind: 'device', path };
    if (path.startsWith('\\\\')) return { kind: 'network', path };
    return { kind: /^[a-z]:\\/i.test(path) && !WINDOWS_NEVER_IN_NAMES.test(path.slice(2)) ? 'local' : 'device', path };
}

/**
 * Whether two paths are the same folder by their text (Windows and macOS ignore case).
 * @param a a normalized absolute path
 * @param b another path
 * @param platform the OS
 */
function samePath(a: string, b: string, platform: NodeJS.Platform): boolean {
    const norm = (p: string) => {
        const r = (platform === 'win32' ? win32 : posix).resolve(p);
        return platform === 'linux' ? r : r.toLowerCase();
    };
    return norm(a) === norm(b);
}

/** What happened to an `open` link. */
export type OpenLinkOutcome = 'refused' | 'cancelled' | 'opened';

/**
 * Decides an `open` link and acts on it. The folder isn't touched before `open` is called: not by this, and not by
 * Forge's server, which only hears of the folder through `open`.
 * @param dir the link's folder
 * @param act.known the folders of the projects Forge already has, as text
 * @param act.refuse tells the person why a network or device folder isn't opened
 * @param act.ask asks the person about a folder Forge doesn't know; true opens it
 * @param act.open opens the folder
 * @param platform the OS
 */
export async function decideOpenLink(
    dir: string,
    act: {
        known: () => readonly string[];
        refuse: (path: string, kind: 'network' | 'device') => Promise<void> | void;
        ask: (path: string) => Promise<boolean>;
        open: (path: string) => Promise<void>;
    },
    platform: NodeJS.Platform = process.platform
): Promise<OpenLinkOutcome> {
    const { kind, path } = linkFolder(dir, platform);
    if (kind !== 'local') {
        await act.refuse(path, kind);
        return 'refused';
    }
    // A known project opens under the path it's registered with: a project's id comes from its spelling.
    const known = act.known().find((p) => samePath(path, p, platform));
    if (known === undefined && !(await act.ask(path))) return 'cancelled';
    await act.open(known ?? path);
    return 'opened';
}

/**
 * A link's folder as a message or the log shows it: one line, of a length a dialog can hold.
 * @param path the folder
 */
export function shownPath(path: string): string {
    // Control and text-direction characters could make the path read as another one.
    // eslint-disable-next-line no-control-regex
    const plain = path.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g, '\ufffd');
    return plain.length > 400 ? `${plain.slice(0, 200)} … ${plain.slice(-190)}` : plain;
}

/**
 * Finds a link in a launch's arguments (Windows and Linux pass it as an argument; Chromium may add its own flags
 * around it).
 * @param argv the arguments
 * @param scheme the copy's scheme
 * @returns the first argument of this app's scheme
 */
export function findDeepLinkArg(argv: readonly string[], scheme: string = APP_IDENTITY.scheme): string | undefined {
    const prefix = `${scheme}:`;
    return argv.find((a) => a.toLowerCase().startsWith(prefix));
}

/** Holds links until the app can act on them (the server is ready), then hands them over in order. */
export class DeepLinkQueue {
    private pending: DeepLink[] = [];
    private handler: ((link: DeepLink) => void) | null = null;

    /** @param scheme the copy's scheme: links of any other (the official app's, for the dev copy) are not ours */
    constructor(private readonly scheme: string = APP_IDENTITY.scheme) {}

    /**
     * Adds a raw link; ignored when it isn't one of ours.
     * @param raw the URL
     * @returns whether it was a link of this app
     */
    push(raw: string): boolean {
        const link = parseDeepLink(raw, this.scheme);
        if (!link) return false;
        if (this.handler) this.handler(link);
        else this.pending.push(link);
        return true;
    }

    /**
     * Starts delivering (queued links first).
     * @param handler acts on one link
     */
    ready(handler: (link: DeepLink) => void): void {
        this.handler = handler;
        for (const link of this.pending.splice(0)) handler(link);
    }

    /** Stops delivering (the server went away); new links queue again. */
    pause(): void {
        this.handler = null;
    }
}
