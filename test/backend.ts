/**
 * The backend supervisor (src/backend.ts) with a stand-in server (test/fake-server.mjs, plain Node): the bootstrap
 * line, ready and focus messages, the ordered stop through fd 3, the kill after the grace period, restart with
 * backoff and the crash-loop cutoff, the ready timeout, that a conflict is not a crash, the forced stop's tree kill
 * (a detached grandchild included), the bounded stop, and the hand-off's wait for the browser Forge to exit.
 *
 *   bun run test/backend.ts
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { awaitHolderExit, BackendManager, type BackendOptions, type ReadyInfo } from '#src/backend.ts';
import { pidAlive } from '@quixomatic/rpf-forge/src/server/shutdown.ts';

let failures = 0;
/** One assertion line. */
function ok(label: string, cond: unknown, detail?: unknown): void {
    if (!cond) failures++;
    console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : '  ' + JSON.stringify(detail)}`);
}

const TMP = mkdtempSync(join(tmpdir(), 'forge-backend-'));
const FAKE = join(import.meta.dir, 'fake-server.mjs');
// Plain Node runs the stand-in (ELECTRON_RUN_AS_NODE is harmless to it).
const NODE = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['node'], { encoding: 'utf8' })
    .stdout.split(/\r?\n/)[0]!
    .trim();

/** A manager on the stand-in with a mode. */
function manager(mode: string, extra: Partial<BackendOptions> = {}): BackendManager {
    return new BackendManager({
        executable: NODE,
        entry: FAKE,
        env: { FAKE_MODE: mode, ...(extra.env || {}) },
        restartBaseMs: 20,
        restartMaxMs: 80,
        ...extra,
    });
}
/**
 * The next event of a kind (or null after a timeout). The timeout only bounds a run that hangs: a passing wait ends with
 * its event. It is long because starting a process can take seconds on a busy Windows machine (virus scanning), and some
 * waits cover several starts in a row.
 */
function next<T = any>(m: BackendManager, ev: string, ms = 60_000): Promise<T | null> {
    return new Promise((r) => {
        const t = setTimeout(() => r(null), ms);
        m.once(ev, (v: T) => {
            clearTimeout(t);
            r(v);
        });
    });
}

{
    const b = new BackendManager({ executable: 'x', entry: 'y' });
    ok(
        'backoff: 0.5 s doubling',
        b.restartDelay(0) === 500 && b.restartDelay(1) === 1000 && b.restartDelay(3) === 4000
    );
    ok('backoff: capped at 10 s', b.restartDelay(10) === 10_000);
}
{
    const mark = join(TMP, 'clean');
    const lines: string[] = [];
    const m = manager('ok', {
        env: { FAKE_MARK: mark },
        bootstrap: { open: 'C:/proj' },
        onOutput: (l) => lines.push(l),
    });
    const focus = next<string>(m, 'focus');
    m.start();
    const info = await next<ReadyInfo>(m, 'ready');
    ok('ready: info from the control fd', info?.run === 'r' && info.path === '/p/x' && m.status === 'ready');
    ok(
        'bootstrap: the settings line arrived',
        lines.some((l) => /got bootstrap v1 open=C:\/proj/.test(l)),
        lines
    );
    ok('focus: forwarded', (await focus) === '/p/y');
    await m.stop();
    ok('stop: closing fd 3 is a clean exit (no kill)', existsSync(mark) && m.status === 'stopped');
}
{
    const m = manager('stubborn', { stopGraceMs: 300 });
    m.start();
    await next(m, 'ready');
    const t0 = Date.now();
    await m.stop();
    ok(
        'stop: a server that ignores fd 3 is killed after the grace period',
        Date.now() - t0 >= 250 && m.pid === undefined
    );
}
{
    // The CI flake (v1.0.1): a process-table read slower than the kill wait (a cold runner's PowerShell) used up the
    // stop's whole budget, so stop() returned right after the kill, before the exit arrived. The exit wait now starts
    // after the kill.
    const m = manager('stubborn', {
        stopGraceMs: 100,
        killWaitMs: 1_500,
        snapshot: () => new Promise((r) => setTimeout(() => r([]), 2000)),
    });
    m.start();
    await next(m, 'ready');
    await m.stop();
    ok('stop: a slow table read still waits for the killed server to exit', m.pid === undefined);
}
{
    // A stuck server whose child started a detached grandchild: the forced stop ends all three, grandchild included
    // (a plain tree kill can't reach it once its parent is gone; the table snapshot does).
    const treeFile = join(TMP, 'tree.json');
    // A generous kill wait: the table read (PowerShell's CIM query) is slow on a cold CI runner, and a read that
    // times out can't find the grandchild.
    const m = manager('stubborn-tree', {
        stopGraceMs: 300,
        killWaitMs: 30_000,
        env: { FAKE_MODE: 'stubborn-tree', FAKE_TREE: treeFile },
    });
    m.start();
    await next(m, 'ready');
    const until = Date.now() + 30_000;
    while (!existsSync(treeFile) && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
    const tree = existsSync(treeFile) ? JSON.parse(readFileSync(treeFile, 'utf8')) : {};
    const server = m.pid;
    await m.stop();
    // The OS reaps the killed tree on its own schedule: ask until every process is gone (10 s).
    const gone = () => !pidAlive(server!) && !pidAlive(tree.child) && !pidAlive(tree.grandchild);
    for (const end = Date.now() + 10_000; !gone() && Date.now() < end; ) await new Promise((r) => setTimeout(r, 50));
    ok(
        'stop: a stuck server is killed with its child and detached grandchild',
        !!tree.grandchild && !pidAlive(server!) && !pidAlive(tree.child) && !pidAlive(tree.grandchild),
        { tree, server }
    );
    for (const p of [tree.child, tree.grandchild]) if (p && pidAlive(p)) process.kill(p);
}
{
    // A stop never hangs: the quit goes on after the grace period plus the kill wait whatever the server does.
    const m = manager('stubborn', { stopGraceMs: 200, killWaitMs: 300 });
    m.start();
    await next(m, 'ready');
    const t0 = Date.now();
    await m.stop();
    ok('stop: bounded by the grace period plus the kill wait', Date.now() - t0 < 20_000, Date.now() - t0);
}
{
    // The hand-off: the app waits for the browser Forge's lock and process, and ends a process that outstays it.
    let lock = true;
    let alive = true;
    setTimeout(() => (lock = false), 100);
    setTimeout(() => (alive = false), 250);
    const killed: number[] = [];
    const r1 = await awaitHolderExit(42, {
        lockHeld: () => lock,
        isAlive: () => alive,
        kill: async (p) => void killed.push(p),
        pollMs: 20,
    });
    ok('hand-off: waits for the lock and the process', r1 === 'exited' && killed.length === 0);
    const r2 = await awaitHolderExit(43, {
        lockHeld: () => false,
        isAlive: () => true,
        kill: async (p) => void killed.push(p),
        deadlineMs: 150,
        pollMs: 20,
    });
    ok('hand-off: a process still there at the deadline is ended', r2 === 'killed' && killed.join() === '43');
}
{
    const m = manager('crash', { maxCrashes: 3, crashWindowMs: 60_000 });
    const restarts: any[] = [];
    m.on('restart', (r) => restarts.push(r));
    const failed = next<{ reason: string; output: string }>(m, 'failed');
    m.start();
    const f = await failed;
    ok(
        'crash: restarted with backoff before giving up',
        restarts.length === 3 && restarts.every((r) => r.delayMs === 20),
        restarts
    );
    ok(
        'crash: a crash loop stops at the cutoff and reports',
        m.status === 'failed' && /stopped 4 times/.test(f?.reason || ''),
        f
    );
    ok('crash: the report carries the output', /fake crash got bootstrap/.test(f?.output || ''));
}
{
    const m = manager('silent', { readyTimeoutMs: 300, maxCrashes: 1 });
    const failed = next(m, 'failed');
    const restart = next(m, 'restart');
    m.start();
    ok('ready timeout: a server that never reports is restarted', !!(await restart));
    ok('ready timeout: and counted toward the cutoff', !!(await failed));
}
{
    const m = manager('conflict');
    let restarted = false;
    m.on('restart', () => (restarted = true));
    m.start();
    const holder = await next<any>(m, 'conflict');
    await next(m, 'exit');
    await new Promise((r) => setTimeout(r, 200));
    ok('conflict: reported with the holder', holder?.kind === 'browser' && holder.port === 2);
    ok('conflict: not a crash (no restart)', !restarted && m.status === 'conflict');
}

rmSync(TMP, { recursive: true, force: true });
console.log(failures ? `\n${failures} failed` : '\nall passed');
process.exit(failures ? 1 : 0);
