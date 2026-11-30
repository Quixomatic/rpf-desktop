/**
 * A local update feed for testing the app's updater without publishing (after the reference app's
 * scripts/mock-update-server.ts): serves the files of one folder (latest.yml, the installer and its .blockmap, and the
 * running version's .blockmap for a differential download) on localhost. Start the packaged app with
 * FORGE_DESKTOP_MOCK_UPDATES=1 and FORGE_DESKTOP_MOCK_UPDATE_SERVER_PORT=<port> to read its feed from here.
 *
 *   FORGE_DESKTOP_MOCK_UPDATE_SERVER_PORT=3000 FORGE_DESKTOP_MOCK_UPDATE_SERVER_ROOT=release-mock \
 *     bun run scripts/mock-update-server.ts
 *
 * The root defaults to ../release-mock (relative to this script). Range requests are answered (206), as GitHub's
 * release downloads are, so the updater's resume and differential download run as they would against the real feed.
 */
import { closeSync, createReadStream, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Whether a path lies outside the root.
 * @param rootRealPath the root (real path)
 * @param filePath the path
 */
function isOutsideRoot(rootRealPath: string, filePath: string): boolean {
    const relativePath = relative(rootRealPath, filePath);
    return relativePath === '..' || relativePath.startsWith('../') || relativePath.startsWith('..\\');
}

/**
 * The file a request names, when it is a file inside the root (symlinks resolved).
 * @param rootRealPath the root (real path)
 * @param requestUrl the request's URL
 * @returns the file's path, or undefined
 */
export function resolveRequestedFile(rootRealPath: string, requestUrl: string | undefined): string | undefined {
    const rawPath = (requestUrl ?? '/').split('?', 1)[0] ?? '/';
    let decodedPath: string;
    try {
        decodedPath = decodeURIComponent(rawPath);
    } catch {
        return undefined;
    }
    if (!decodedPath || decodedPath.includes('\0')) return undefined;
    const filePath = resolve(rootRealPath, `.${decodedPath.startsWith('/') ? decodedPath : `/${decodedPath}`}`);
    if (isOutsideRoot(rootRealPath, filePath)) return undefined;
    try {
        if (!statSync(filePath).isFile()) return undefined;
        const real = realpathSync(filePath);
        return isOutsideRoot(rootRealPath, real) ? undefined : real;
    } catch {
        return undefined;
    }
}

/**
 * A Range header's `start-end` pairs (each inside the file), or null when it isn't a plain list of them.
 * @param header the Range header
 * @param size the file's size
 */
export function parseRanges(header: string, size: number): [number, number][] | null {
    const m = /^bytes=(.+)$/.exec(header.trim());
    if (!m) return null;
    const out: [number, number][] = [];
    for (const part of m[1]!.split(',')) {
        const r = /^\s*(\d+)-(\d+)\s*$/.exec(part);
        if (!r) return null;
        const s = parseInt(r[1]!, 10);
        const e = Math.min(parseInt(r[2]!, 10), size - 1);
        if (s > e) return null;
        out.push([s, e]);
    }
    return out;
}

/**
 * Starts the feed server.
 * @param root the folder to serve
 * @param port the port (0: any free one)
 * @param log where request lines go
 * @returns the server, listening
 */
export async function startMockUpdateServer(
    root: string,
    port: number,
    log: (line: string) => void = (l) => console.log(l)
): Promise<Server> {
    const rootRealPath = realpathSync(resolve(root));
    const server = createServer((req, res) => {
        const requestPath = (req.url ?? '/').split('?', 1)[0] ?? '/';
        const filePath = resolveRequestedFile(rootRealPath, req.url);
        if (!filePath) {
            log(`[mock-update-server] 404 ${requestPath}`);
            res.writeHead(404, { 'content-type': 'text/plain' }).end('Not Found');
            return;
        }
        const size = statSync(filePath).size;
        // Several ranges (the differential download asks for the changed blocks in one request): a multipart answer,
        // as GitHub's release downloads give.
        const multi = parseRanges(String(req.headers.range || ''), size);
        if (multi && multi.length > 1) {
            const boundary = `mock-${Date.now().toString(16)}`;
            const parts = multi.map(([s, e]) => ({
                head: Buffer.from(
                    `--${boundary}\r\nContent-Type: application/octet-stream\r\nContent-Range: bytes ${s}-${e}/${size}\r\n\r\n`
                ),
                s,
                e,
            }));
            const tail = Buffer.from(`--${boundary}--\r\n`);
            const length = parts.reduce((n, p) => n + p.head.length + (p.e - p.s + 1) + 2, 0) + tail.length;
            log(`[mock-update-server] 206 ${requestPath} ${multi.length} ranges (multipart)`);
            res.writeHead(206, {
                'content-type': `multipart/byteranges; boundary=${boundary}`,
                'content-length': String(length),
                'accept-ranges': 'bytes',
            });
            if (req.method === 'HEAD') return void res.end();
            const fd = openSync(filePath, 'r');
            try {
                for (const p of parts) {
                    res.write(p.head);
                    const buf = Buffer.alloc(p.e - p.s + 1);
                    readSync(fd, buf, 0, buf.length, p.s);
                    res.write(buf);
                    res.write('\r\n');
                }
            } finally {
                closeSync(fd);
            }
            res.end(tail);
            return;
        }
        const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
        if (range && (range[1] || range[2])) {
            const start = range[1] ? parseInt(range[1], 10) : Math.max(0, size - parseInt(range[2]!, 10));
            const end = range[1] && range[2] ? Math.min(parseInt(range[2], 10), size - 1) : size - 1;
            if (start >= size || start > end) {
                log(`[mock-update-server] 416 ${requestPath} ${req.headers.range}`);
                res.writeHead(416, { 'content-range': `bytes */${size}` }).end();
                return;
            }
            log(`[mock-update-server] 206 ${requestPath} bytes ${start}-${end}/${size}`);
            res.writeHead(206, {
                'content-range': `bytes ${start}-${end}/${size}`,
                'content-length': String(end - start + 1),
                'accept-ranges': 'bytes',
                'content-type': 'application/octet-stream',
            });
            if (req.method === 'HEAD') return void res.end();
            createReadStream(filePath, { start, end }).pipe(res);
            return;
        }
        log(`[mock-update-server] 200 ${requestPath} (${size} bytes)`);
        res.writeHead(200, {
            'content-length': String(size),
            'accept-ranges': 'bytes',
            'content-type': filePath.endsWith('.yml') ? 'text/yaml' : 'application/octet-stream',
        });
        if (req.method === 'HEAD') return void res.end();
        createReadStream(filePath).pipe(res);
    });
    await new Promise<void>((r, j) => {
        server.once('error', j);
        server.listen(port, 'localhost', () => r());
    });
    return server;
}

if (import.meta.main) {
    const port = parseInt(process.env.FORGE_DESKTOP_MOCK_UPDATE_SERVER_PORT || '3000', 10);
    const root = resolve(
        dirname(fileURLToPath(import.meta.url)),
        process.env.FORGE_DESKTOP_MOCK_UPDATE_SERVER_ROOT || '../release-mock'
    );
    const server = await startMockUpdateServer(root, port);
    const addr = server.address();
    console.log(
        `[mock-update-server] serving ${root} on http://localhost:${typeof addr === 'object' && addr ? addr.port : port}`
    );
}
