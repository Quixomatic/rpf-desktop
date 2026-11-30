import { isAbsolute } from 'node:path';
import { APP_IDENTITY } from './config.ts';

/**
 * Deep links (`rpforge://`, .plans/forge-desktop.md §4.3), after the reference app's activation handling: a link opens
 * the app, or reaches the running one (Windows/Linux: the second launch's argv, through the single-instance lock;
 * macOS: `open-url`, which can fire before the app is ready, so links queue until the server is).
 *
 * - `rpforge://open?dir=<absolute folder>`: open (and register) a project, then focus the window on it;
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
