import type { BrowserWindowConstructorOptions, TitleBarOverlayOptions } from 'electron';

/**
 * The window's chrome, as the reference app's DesktopWindow sets it up (same options and values): no system title
 * bar. On Windows and Linux the page runs under the title bar (`titleBarStyle: 'hidden'`) and Electron draws only the
 * window controls over it (`titleBarOverlay`, a transparent strip 40 px high whose symbol color follows the theme);
 * on macOS the traffic lights sit inset in the page's 52 px top bar (`hiddenInset`). Forge's client draws the header,
 * marks it as the drag region and keeps clear of the controls (forge-app lib/desktop.ts and styles.css, only in the
 * app). Electron-free so the values can be checked on their own.
 */

/** The overlay strip's height on Windows and Linux. */
export const TITLEBAR_HEIGHT = 40;
/** Transparent: `#00000000` doesn't work correctly on Linux. */
export const TITLEBAR_COLOR = '#01000000';
export const TITLEBAR_LIGHT_SYMBOL_COLOR = '#1f2937';
export const TITLEBAR_DARK_SYMBOL_COLOR = '#f8fafc';
/** Forge's top bar height (forge-app styles.css `--topbar-h`); macOS window buttons stay 14 points at any zoom. */
export const MACOS_WORKSPACE_TOPBAR_HEIGHT = 52;
export const MACOS_WINDOW_BUTTON_RADIUS = 7;

/** The title bar options of the window. */
export type WindowTitleBarOptions = Pick<
    BrowserWindowConstructorOptions,
    'titleBarOverlay' | 'titleBarStyle' | 'trafficLightPosition'
>;

/**
 * The title bar options for a theme and OS.
 * @param shouldUseDarkColors whether the dark theme shows
 * @param platform the OS
 */
export function getWindowTitleBarOptions(
    shouldUseDarkColors: boolean,
    platform: NodeJS.Platform
): WindowTitleBarOptions {
    if (platform === 'darwin')
        return {
            titleBarStyle: 'hiddenInset',
            trafficLightPosition: { x: 16, y: MACOS_WORKSPACE_TOPBAR_HEIGHT / 2 - MACOS_WINDOW_BUTTON_RADIUS },
        };
    const overlay: TitleBarOverlayOptions = {
        color: TITLEBAR_COLOR,
        height: TITLEBAR_HEIGHT,
        symbolColor: shouldUseDarkColors ? TITLEBAR_DARK_SYMBOL_COLOR : TITLEBAR_LIGHT_SYMBOL_COLOR,
    };
    return { titleBarStyle: 'hidden', titleBarOverlay: overlay };
}

/**
 * The window's background before and between pages (the reference app's values).
 * @param shouldUseDarkColors whether the dark theme shows
 */
export function getInitialWindowBackgroundColor(shouldUseDarkColors: boolean): string {
    return shouldUseDarkColors ? '#000000' : '#ffffff';
}

/**
 * Where macOS draws the traffic lights at a page zoom: centered in the top bar, which scales with the zoom while the
 * buttons don't.
 * @param zoomFactor the page's zoom factor
 */
export function macosWindowButtonPosition(zoomFactor: number): { x: number; y: number } {
    return { x: 16, y: Math.round((MACOS_WORKSPACE_TOPBAR_HEIGHT * zoomFactor) / 2 - MACOS_WINDOW_BUTTON_RADIUS) };
}

/** The themes the page can ask for (the reference app's DesktopTheme). */
export type DesktopTheme = 'light' | 'dark' | 'system';

/**
 * Checks a theme sent by the page.
 * @param v anything
 */
export function isDesktopTheme(v: unknown): v is DesktopTheme {
    return v === 'light' || v === 'dark' || v === 'system';
}
