/**
 * The window's own two pages while there is no Forge to show: starting, and the crash page (the server stopped too
 * often; .plans/forge-desktop.md §4.2). Plain HTML as data URLs, so they need no server and no file on disk.
 */

/**
 * Escapes text for HTML.
 * @param s the text
 */
function esc(s: string): string {
    return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** The shared look: dark, centered, system font. */
const STYLE =
    'body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:#0b0b0c;' +
    'color:#e5e5e5;font:14px system-ui,sans-serif}main{max-width:720px;padding:24px}h1{font-size:16px;' +
    'font-weight:600}pre{max-height:50vh;overflow:auto;background:#151517;padding:12px;border-radius:8px;' +
    'font-size:12px;white-space:pre-wrap}button{margin-right:8px;padding:6px 12px;border-radius:6px;border:1px ' +
    'solid #333;background:#1c1c1f;color:#e5e5e5;cursor:pointer}';

/**
 * The page shown while the server starts.
 * @param text the line to show
 * @returns a data URL
 */
export function loadingPage(text: string): string {
    const html = `<!doctype html><meta charset="utf-8"><title>Forge</title><style>${STYLE}</style><main>${esc(text)}</main>`;
    return 'data:text/html;charset=utf-8,' + encodeURIComponent(html);
}

/**
 * The page shown when the server can't be kept running: the reason, its last output, Retry and Copy log (through
 * the preload's bridge).
 * @param reason one line
 * @param output the server's last output lines
 * @returns a data URL
 */
export function errorPage(reason: string, output: string): string {
    const html =
        `<!doctype html><meta charset="utf-8"><title>Forge</title><style>${STYLE}</style><main>` +
        `<h1>Forge stopped</h1><p>${esc(reason)}</p><pre>${esc(output)}</pre>` +
        `<button onclick="forgeDesktop.retry()">Retry</button>` +
        `<button onclick="forgeDesktop.copyLog()">Copy log</button></main>`;
    return 'data:text/html;charset=utf-8,' + encodeURIComponent(html);
}
