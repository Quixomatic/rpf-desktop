import { app, type BrowserWindow } from 'electron';
import { readFileSync, writeFileSync } from 'node:fs';
import type { ReadyInfo } from './backend.ts';

/**
 * A development-only probe (unpackaged runs with FORGE_DESKTOP_PROBE=<steps.json>): drives the real window through
 * a list of steps and saves screenshots, so the spike's checks (chats, providers, preview, agent browser) are looked
 * at in the app itself instead of a browser tab. Never active in a packaged app; never opens a debugging port.
 *
 * Steps: `{ "goto": "/settings/providers" }`, `{ "wait": 2000 }`, `{ "shot": "C:/.../x.png" }`,
 * `{ "eval": "document.title", "label": "title" }` (logs the JSON result), `{ "quit": true }`.
 */
export interface ProbeStep {
    goto?: string;
    wait?: number;
    shot?: string;
    eval?: string;
    label?: string;
    quit?: boolean;
}

/**
 * Runs the steps once, after the first ready.
 * @param win the window
 * @param info the server's ready message (the origin to navigate on)
 * @param file the steps file
 * @param log the app log
 */
export async function runProbe(
    win: BrowserWindow,
    info: ReadyInfo,
    file: string,
    log: (line: string) => void
): Promise<void> {
    if (app.isPackaged || ran) return;
    ran = true;
    const steps = JSON.parse(readFileSync(file, 'utf8')) as ProbeStep[];
    for (const s of steps) {
        try {
            if (s.goto) await win.loadURL(info.url + s.goto);
            if (s.wait) await new Promise((r) => setTimeout(r, s.wait));
            if (s.eval) {
                const v = await win.webContents.executeJavaScript(s.eval, true);
                log(`[probe] ${s.label || 'eval'}: ${JSON.stringify(v)}`);
            }
            if (s.shot) {
                const img = await win.webContents.capturePage();
                writeFileSync(s.shot, img.toPNG());
                log(`[probe] shot ${s.shot}`);
            }
            if (s.quit) app.quit();
        } catch (e) {
            log(`[probe] step ${JSON.stringify(s)} failed: ${(e as Error).message}`);
        }
    }
}

/** One probe per app run (a crash restart doesn't rerun it). */
let ran = false;
