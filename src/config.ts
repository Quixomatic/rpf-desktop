/**
 * The desktop app's identity, in one place (.plans/forge-desktop.md §10: product "React Portal Forge" for now, app id
 * com.turboforge.rpf, the public releases-only repo). The main process and packaging (scripts/build-desktop-artifact.ts)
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
    /** The public releases-only repo: installers and, from D5, the update feed. */
    releases: { owner: 'Quixomatic', repo: 'react-portal-forge' },
    /** One line for installers and package metadata. */
    description: 'Forge, the local agent workspace for React Portal projects on ServiceNow.',
    author: 'TurboForge LLC',
} as const;

/** The releases page (the crash page's "Releases" button, Help menu). */
export const RELEASES_URL = `https://github.com/${APP_IDENTITY.releases.owner}/${APP_IDENTITY.releases.repo}/releases`;
