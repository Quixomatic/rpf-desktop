/**
 * The desktop app's identity, in one place (.plans/forge-desktop.md §10: product "React Portal Forge" for now, app id
 * com.turboforge.rpf; releases and the update feed from the app's own public repo, Quixomatic/rpf-desktop, James
 * 2026-11-30, replacing the dropped react-portal-forge releases repo). The main process and packaging (scripts/build-desktop-artifact.ts)
 * both read these, so changing them here is the whole change.
 */
export const APP_IDENTITY = {
    /** What the window title, menus and the installer call the app. */
    productName: 'React Portal Forge',
    /** The OS-level app id (Windows AppUserModelID, macOS bundle id). */
    appId: 'com.turboforge.rpf',
    /** The deep-link scheme (`rpforge://open?dir=...`). */
    scheme: 'rpforge',
    /** The executable's base name on Linux (no spaces). */
    executableName: 'react-portal-forge',
    /** The app's public repo: its GitHub releases carry the installers and the update feed (latest*.yml). */
    releases: { owner: 'Quixomatic', repo: 'rpf-desktop' },
    /** One line for installers and package metadata. */
    description: 'Forge, the local agent workspace for React Portal projects on ServiceNow.',
    author: 'TurboForge LLC',
} as const;

/** The releases page (the crash page's "Releases" button, Help menu). */
export const RELEASES_URL = `https://github.com/${APP_IDENTITY.releases.owner}/${APP_IDENTITY.releases.repo}/releases`;

/**
 * The Authenticode publishers the Windows app is signed by, in order: "James Freund" first, "TurboForge LLC" once
 * Microsoft approves that identity (coordinator, 2026-11-30). A signed build's update feed accepts an installer signed by
 * any of them, so the switch doesn't break auto-update for copies already installed. Never remove a name that shipped.
 */
export const WINDOWS_PUBLISHER_NAMES = ['James Freund', 'TurboForge LLC'] as const;
