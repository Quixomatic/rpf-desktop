/**
 * The window's own pages while there is no Forge to show: starting, and the crash page (the server stopped too often
 * or couldn't start; .plans/forge-desktop.md §4.2, after the reference app's startup recovery page). Plain HTML as data
 * URLs, so they need no server and no file on disk, with a CSP that allows no script but the buttons' handlers going
 * through the preload's bridge.
 */

import { APP_IDENTITY } from './config.ts';

/**
 * The window title for a page title: Forge titles its pages for a browser tab ("rpf forge · <project>"); the app's
 * window shows its own name there instead.
 * @param title the page's title
 * @param productName the copy's name ("React Portal Forge", "React Portal Forge Dev"; identity.ts)
 */
export function windowTitle(title: string, productName: string = APP_IDENTITY.productName): string {
    const rest = title.replace(/^\s*rpf forge\s*(·\s*)?/i, '').trim();
    return rest && rest !== 'Forge' ? `${productName} · ${rest}` : productName;
}

/**
 * Escapes text for HTML.
 * @param s the text
 */
export function esc(s: string): string {
    return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** The shared look: follows the system's light/dark setting (the window's background matches, see main.ts). */
const STYLE =
    ':root{color-scheme:light dark;--bg:#ffffff;--fg:#1f2937;--muted:#6b7280;--panel:#f3f4f6;--line:#d1d5db}' +
    '@media (prefers-color-scheme:dark){:root{--bg:#000000;--fg:#e5e5e5;--muted:#9ca3af;--panel:#151517;--line:#333}}' +
    // The window has no system title bar (window-chrome.ts): the whole page drags it, as the reference app's splash.
    'html,body{margin:0;height:100%}body{display:flex;align-items:center;justify-content:center;background:var(--bg);' +
    'color:var(--fg);font:14px system-ui,-apple-system,"Segoe UI",sans-serif;-webkit-user-select:none;user-select:none;' +
    '-webkit-app-region:drag}button,pre{-webkit-app-region:no-drag}' +
    'main{max-width:760px;padding:24px}h1{font-size:16px;font-weight:600;margin:0 0 8px}p{color:var(--muted)}' +
    'pre{max-height:50vh;overflow:auto;background:var(--panel);padding:12px;border-radius:8px;font-size:12px;' +
    'white-space:pre-wrap;-webkit-user-select:text;user-select:text}button{margin:0 8px 8px 0;padding:6px 12px;' +
    'border-radius:6px;border:1px solid var(--line);background:var(--panel);color:var(--fg);cursor:pointer}' +
    '.spin{width:22px;height:22px;margin:0 auto 14px;border:3px solid var(--line);border-top-color:var(--fg);' +
    'border-radius:50%;animation:s .8s linear infinite}@keyframes s{to{transform:rotate(360deg)}}.c{text-align:center}';

/** No network, no scripts beyond the inline button handlers. */
const CSP = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">`;

/**
 * Wraps a body into a data URL page.
 * @param body the HTML inside <main>
 */
function page(body: string): string {
    const html = `<!doctype html><meta charset="utf-8">${CSP}<title>Forge</title><style>${STYLE}</style><main>${body}</main>`;
    return 'data:text/html;charset=utf-8,' + encodeURIComponent(html);
}

/**
 * The page shown while the server starts.
 * @param text the line to show
 * @returns a data URL
 */
export function loadingPage(text: string): string {
    return page(`<div class="c"><div class="spin"></div>${esc(text)}</div>`);
}

/**
 * The page shown when the server can't be kept running: the reason, its last output, and what to do (through the
 * preload's bridge): Retry, Copy log, Open logs folder, Releases.
 * @param reason one line
 * @param output the server's last output lines
 * @returns a data URL
 */
export function errorPage(reason: string, output: string): string {
    return page(
        `<h1>Forge stopped</h1><p>${esc(reason)}</p>${output ? `<pre>${esc(output)}</pre>` : ''}` +
            `<button onclick="forgeDesktop.retry()">Retry</button>` +
            `<button onclick="forgeDesktop.copyLog()">Copy log</button>` +
            `<button onclick="forgeDesktop.openLogs()">Open logs folder</button>` +
            `<button onclick="forgeDesktop.openReleases()">Releases</button>`
    );
}
