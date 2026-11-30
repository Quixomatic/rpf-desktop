/**
 * Renders the app icons in resources/ from the brand mark (brand/react-portal-app-icon.svg): icon.png (1024 px, the
 * source electron-builder turns into the macOS .icns and the Linux sizes) and icon.ico (Windows: 16-256 px, PNG
 * entries). Runs in Electron's main process, because Chromium is the SVG renderer we already ship.
 *
 *   bun run icons      (= electron scripts/render-icons.mjs)
 *
 * The output is committed; run this again only when the mark changes.
 */
import { app, BrowserWindow, nativeImage } from 'electron';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SVG = resolve(ROOT, '..', '..', 'brand', 'react-portal-app-icon.svg');
const OUT = join(ROOT, 'resources');
const SIZE = 1024;
/** The sizes Windows picks from (shell, taskbar, Start, Explorer views). */
const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256];

/**
 * Packs PNG images into one .ico (the PNG-in-ICO form Windows Vista and later read).
 * @param {{ size: number, png: Buffer }[]} images one PNG per size
 * @returns {Buffer} the .ico bytes
 */
function encodeIco(images) {
    const header = Buffer.alloc(6);
    header.writeUInt16LE(0, 0);
    header.writeUInt16LE(1, 2);
    header.writeUInt16LE(images.length, 4);
    const entries = [];
    let offset = 6 + 16 * images.length;
    for (const { size, png } of images) {
        const e = Buffer.alloc(16);
        // 0 means 256 in the one-byte width/height fields.
        e.writeUInt8(size >= 256 ? 0 : size, 0);
        e.writeUInt8(size >= 256 ? 0 : size, 1);
        e.writeUInt8(0, 2);
        e.writeUInt8(0, 3);
        e.writeUInt16LE(1, 4);
        e.writeUInt16LE(32, 6);
        e.writeUInt32LE(png.length, 8);
        e.writeUInt32LE(offset, 12);
        offset += png.length;
        entries.push(e);
    }
    return Buffer.concat([header, ...entries, ...images.map((i) => i.png)]);
}

app.whenReady().then(async () => {
    const svg = readFileSync(SVG, 'utf8');
    const html =
        '<!doctype html><style>html,body{margin:0;background:transparent;overflow:hidden}' +
        `svg{display:block;width:${SIZE}px;height:${SIZE}px}</style>${svg}`;
    const win = new BrowserWindow({
        show: false,
        width: SIZE,
        height: SIZE,
        frame: false,
        transparent: true,
        useContentSize: true,
        webPreferences: { offscreen: true },
    });
    await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
    // One paint after load, so the capture isn't blank.
    await new Promise((r) => setTimeout(r, 300));
    const shot = await win.webContents.capturePage({ x: 0, y: 0, width: SIZE, height: SIZE });
    const full = shot.getSize().width === SIZE ? shot : shot.resize({ width: SIZE, height: SIZE, quality: 'best' });
    writeFileSync(join(OUT, 'icon.png'), full.toPNG());
    const src = nativeImage.createFromBuffer(full.toPNG());
    const images = ICO_SIZES.map((size) => ({
        size,
        png: src.resize({ width: size, height: size, quality: 'best' }).toPNG(),
    }));
    writeFileSync(join(OUT, 'icon.ico'), encodeIco(images));
    console.log(`icons: ${join(OUT, 'icon.png')} (${SIZE} px), icon.ico (${ICO_SIZES.join(', ')} px)`);
    app.quit();
});
