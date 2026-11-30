/**
 * The backend supervisor (src/backend.ts) with a stand-in server (test/fake-server.mjs, plain Node): the bootstrap
 * line, ready and focus messages, the ordered stop through fd 3, the kill after the grace period, restart with
 * backoff and the crash-loop cutoff, the ready timeout, and that a conflict is not a crash.
 *
 *   bun run test/backend.ts
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { BackendManager, type BackendOptions, type ReadyInfo } from '../src/backend.ts';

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
/** The next event of a kind (or null after a timeout). */
function next<T = any>(m: BackendManager, ev: string, ms = 10_000): Promise<T | null> {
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
    const m = manager('crash', { maxCrashes: 3, crashWindowMs: 60_000 });
    const restarts: any[] = [];
    m.on('restart', (r) => restarts.push(r));
    const failed = next<{ reason: string; output: string }>(m, 'failed', 20_000);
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
    const failed = next(m, 'failed', 10_000);
    const restart = next(m, 'restart', 10_000);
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
