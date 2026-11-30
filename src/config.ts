/**
 * The desktop app's identity, in one place. PLACEHOLDERS: the product name, app id and link scheme are still open
 * with James (.plans/forge-desktop.md §10 "Still open"). Packaging (D3) reads these too, so changing them here is the
 * whole change.
 */
export const APP_IDENTITY = {
    /** What the window title, menus and (later) the installer call the app. */
    productName: 'React Portal Forge',
    /** The OS-level app id (Windows AppUserModelID, macOS bundle id). */
    appId: 'com.turboforge.forge',
    /** The deep-link scheme (`rpforge://open?dir=...`), registered in D2. */
    scheme: 'rpforge',
} as const;
