import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * The main window's saved size, place and maximized state (after the reference app's DesktopWindow bounds handling):
 * restored on start when the saved frame still fits a connected display, else the default size centered; saved on
 * move/resize (debounced) and on close. Kept in the app's userData (`window-state.json`), not in the rpf home: it
 * belongs to this machine's app, not to the projects npm rpf shares. Electron-free (tests).
 */

/** A window frame. */
export interface Bounds {
    x: number;
    y: number;
    width: number;
    height: number;
}

/** The file's content. */
export interface WindowState {
    bounds: Bounds | null;
    maximized: boolean;
}

/** The smallest window (the reference app's minimum). */
export const MIN_WINDOW_SIZE = { width: 400, height: 360 } as const;
/** The first-start size (the reference app's default). */
export const DEFAULT_WINDOW_SIZE = { width: 1100, height: 780 } as const;
/** A window snapped to a display edge can be reported a pixel past it. */
const EDGE_TOLERANCE_PX = 1;

/**
 * True when a frame lies within a display.
 * @param w the window frame
 * @param d the display's bounds
 */
export function fitsWithin(w: Bounds, d: Bounds): boolean {
    const t = EDGE_TOLERANCE_PX;
    return (
        w.x >= d.x - t && w.y >= d.y - t && w.x + w.width <= d.x + d.width + t && w.y + w.height <= d.y + d.height + t
    );
}

/**
 * Checks and rounds a saved frame.
 * @param b anything read from the file
 * @returns the frame, or null when it isn't a usable one
 */
export function normalizeBounds(b: unknown): Bounds | null {
    if (!b || typeof b !== 'object') return null;
    const r = b as Record<string, unknown>;
    const nums = [r.x, r.y, r.width, r.height];
    if (!nums.every((n) => typeof n === 'number' && Number.isFinite(n))) return null;
    const out = {
        x: Math.round(r.x as number),
        y: Math.round(r.y as number),
        width: Math.round(r.width as number),
        height: Math.round(r.height as number),
    };
    return out.width >= MIN_WINDOW_SIZE.width && out.height >= MIN_WINDOW_SIZE.height ? out : null;
}

/**
 * The frame to open with: the saved one when it fits a connected display (a monitor that was unplugged would put the
 * window off screen), else the default size (Electron centers it).
 * @param saved the saved frame
 * @param displays the connected displays' bounds
 */
export function initialBounds(saved: Bounds | null, displays: readonly Bounds[]): Bounds | typeof DEFAULT_WINDOW_SIZE {
    return saved && displays.some((d) => fitsWithin(saved, d)) ? saved : DEFAULT_WINDOW_SIZE;
}

/**
 * Reads the saved state.
 * @param file window-state.json
 * @returns the state (empty when missing or unreadable)
 */
export function readWindowState(file: string): WindowState {
    try {
        const v = JSON.parse(readFileSync(file, 'utf8'));
        return { bounds: normalizeBounds(v?.bounds), maximized: v?.maximized === true };
    } catch {
        return { bounds: null, maximized: false };
    }
}

/**
 * Saves the state (write to a temp file, then rename, so a crash mid-write can't leave half a file).
 * @param file window-state.json
 * @param state the state
 */
export function writeWindowState(file: string, state: WindowState): void {
    try {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file + '.tmp', JSON.stringify(state) + '\n');
        renameSync(file + '.tmp', file);
    } catch {
        // Losing the window's place is not worth an error.
    }
}
