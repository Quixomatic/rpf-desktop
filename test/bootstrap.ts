/**
 * The real thing without a window: this package's Electron binary run as Node (ELECTRON_RUN_AS_NODE) on rpf's built
 * `dist/cli.mjs forge --bootstrap-fd 3`, supervised by src/backend.ts, in a temp RPFORGE_HOME. Checks the ready
 * message and health probe, the desktop lock record, `rpf forge <dir>` (npm style, plain Node) handing off to the app
 * (focus reaches the app at the project), a second app server reporting a conflict instead of starting, a crash
 * restart onto the same port, and the ordered stop releasing the lock. No network beyond 127.0.0.1, no model calls.
 *
 *   bun run test/bootstrap.ts   (needs `bun run build` in packages/rpforge first)
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { BackendManager, type ReadyInfo } from '../src/backend.ts';

let failures = 0;
/** One assertion line. */
function ok(label: string, cond: unknown, detail?: unknown): void {
    if (!cond) failures++;
    console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : '  ' + JSON.stringify(detail)}`);
}
/** The next event of a kind (or null after a timeout). */
function next<T = any>(m: BackendManager, ev: string, ms = 30_000): Promise<T | null> {
    return new Promise((r) => {
        const t = setTimeout(() => r(null), ms);
        m.once(ev, (v: T) => {
            clearTimeout(t);
            r(v);
        });
    });
}

const ELECTRON = createRequire(import.meta.url)('electron') as string;
const CLI = resolve(import.meta.dir, '..', '..', 'rpforge', 'dist', 'cli.mjs');
if (!existsSync(CLI)) {
    console.log(`SKIP  rpf isn't built (${CLI}); run bun run build in packages/rpforge`);
    process.exit(0);
}
const NODE = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['node'], { encoding: 'utf8' })
    .stdout.split(/\r?\n/)[0]!
    .trim();
const TMP = mkdtempSync(join(tmpdir(), 'forge-desktop-boot-'));
const HOME = join(TMP, 'home');
const PROJ = join(TMP, 'proj');
mkdirSync(PROJ, { recursive: true });
const ENV = { RPFORGE_HOME: HOME, RPF_NO_UPDATE_CHECK: '1', RPFORGE_KEY_SOURCE: 'env' };
const lockOf = () =>
    existsSync(join(HOME, 'forge.lock')) ? JSON.parse(readFileSync(join(HOME, 'forge.lock'), 'utf8')) : null;
const out: string[] = [];

const app = new BackendManager({ executable: ELECTRON, entry: CLI, env: ENV, onOutput: (l) => out.push(l) });
const focus = next<string>(app, 'focus');
app.start();
const info = await next<ReadyInfo>(app, 'ready');
ok('ready: the server under Electron reports its URL and keys', !!info?.url && /^[0-9a-f]{64}$/.test(info.run), out);
const health: any = info ? await (await fetch(`${info.url}/__forge/health`)).json() : null;
ok('health: the server is the child, host desktop', health?.pid === info?.pid && health?.host === 'desktop');
ok('lock: a desktop record with the port', lockOf()?.kind === 'desktop' && lockOf()?.port === info?.port);

// npm-style `rpf forge <dir>` with plain Node: hands off to the app.
const cli = spawnSync(NODE, [CLI, '--json', 'forge', PROJ, '--no-open'], {
    env: { ...process.env, ...ENV },
    encoding: 'utf8',
    timeout: 30_000,
});
const handed = JSON.parse(cli.stdout.trim().split('\n').pop() || 'null');
ok(
    'rpf forge: hands off to the app and exits 0',
    cli.status === 0 && handed?.handedOff && handed.host === 'desktop',
    cli.stderr
);
ok(
    'rpf forge: the app focused itself at the project',
    handed?.focused === true && (await focus) === `/p/${handed.projectId}`
);

// A second app server for the same home reports a conflict instead of starting.
const other = new BackendManager({ executable: ELECTRON, entry: CLI, env: ENV });
other.start();
const conflict = await next<any>(other, 'conflict');
ok('second app server: conflict with the first as holder', conflict?.pid === info?.pid && conflict.kind === 'desktop');
await next(other, 'exit', 10_000);
ok('second app server: exited without a restart', other.status === 'conflict' && other.pid === undefined);

// A crash: killed hard, restarted, back on the same port with the same keys (forge-server.json).
if (info) {
    const restarted = next<ReadyInfo>(app, 'ready', 40_000);
    process.kill(info.pid, 'SIGKILL');
    const again = await restarted;
    ok('crash: restarted and ready again', !!again && again.pid !== info.pid);
    ok('crash: same port and key, so the window reconnects', again?.port === info.port && again?.run === info.run);
    ok('crash: the new server holds the lock', lockOf()?.pid === again?.pid);
}

// The ordered stop: the server closes and releases the lock.
const t0 = Date.now();
await app.stop();
ok('stop: the server exited through the pipe close', app.status === 'stopped' && Date.now() - t0 < 7000);
ok('stop: the lock is released', !lockOf());

rmSync(TMP, { recursive: true, force: true, maxRetries: 5 });
console.log(failures ? `\n${failures} failed` : '\nall passed');
process.exit(failures ? 1 : 0);
