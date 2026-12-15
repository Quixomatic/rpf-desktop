/**
 * What a page of the app's window may use (security audit L5). Chromium asks the session for each permission, for the
 * window's own page and for every frame in it: Forge's Preview shows a portal in a frame, on another port. Electron
 * grants whatever nothing answers for, so both of the session's handlers go through this list, and anything not on it
 * is refused.
 *
 * - `clipboard-sanitized-write`: the Copy buttons (navigator.clipboard.writeText). Pasting needs no permission.
 * - `media`, audio only: voice input, and the microphones' names in Settings > Voice.
 *
 * Links to other programs (`openExternal`) are refused too: the app opens links itself (main.ts openExternal).
 *
 * Electron-free: the rules are tested on their own.
 */

/** A permission Chromium asks about. */
export interface PermissionAsk {
    /** Electron's permission name. */
    permission: string;
    /** The asking page's URL or origin. */
    origin?: string;
    /** Whether the window's own page asks, not a frame in it. */
    mainFrame: boolean;
    /** `media`: the devices (a screen capture request names none). */
    media?: readonly string[];
}

/**
 * A URL's origin, or null for a missing, broken or opaque one (`data:` pages): two of those are never the same page.
 * @param url the URL or origin
 */
export function originOf(url: string | null | undefined): string | null {
    try {
        const { origin } = new URL(String(url || ''));
        return origin === 'null' ? null : origin;
    } catch {
        return null;
    }
}

/**
 * Whether a permission is granted.
 * @param ask what is asked, and by whom
 * @param forgeUrl Forge's own URL, or null before its server runs
 */
export function permissionAllowed(ask: PermissionAsk, forgeUrl: string | null): boolean {
    const forge = originOf(forgeUrl);
    // The whole origin, port included: the Preview's portal is on 127.0.0.1 as well.
    if (!forge || !ask.mainFrame || originOf(ask.origin) !== forge) return false;
    if (ask.permission === 'clipboard-sanitized-write') return true;
    return ask.permission === 'media' && !!ask.media?.length && ask.media.every((m) => m === 'audio');
}
