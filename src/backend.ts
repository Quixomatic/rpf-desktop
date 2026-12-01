import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import type { Readable, Writable } from 'node:stream';
import {
    killPids,
    killTree,
    pidAlive,
    snapshotTree,
    withDeadline,
    type ProcessRow,
} from '@quixomatic/rpf-forge/src/server/shutdown.ts';

/**
 * The Forge server as a child of the app (.plans/forge-desktop.md §4.2, after the reference app's
 * DesktopBackendConfiguration + DesktopBackendManager): the app's own binary run as Node (ELECTRON_RUN_AS_NODE=1)
 * on rpf's `cli.mjs forge --bootstrap-fd 3`.
 *
 * - fd 3 (app → server): one JSON line of settings, then held open. Closing it is the ordered stop: the server closes
 *   dev servers, `rpf mcp` children, Claude sessions and Chrome, releases the one-Forge lock and exits. A signal would
 *   be a hard kill on Windows, so the signal only comes after a grace period.
 * - fd 4 (server → app): newline-delimited JSON (ready, focus, conflict); see rpforge/src/commands/forge-host.ts.
 * - Readiness is the server's own `ready` message (sent after it listens), as the reference app does with its control
 *   fd, with a timeout.
 * - A crash restarts it with exponential backoff (0.5 s doubling to 10 s); too many crashes in a short window stop
 *   the retries and report `failed` so the window can show an error page with the log.
 * - A `conflict` (another Forge holds the lock) is not a crash: no restart, the app shows its hand-off dialog.
 *
 * This module is Electron-free so tests drive it with plain Node children.
 */

/**
 * The child's environment: the app's, with the extra values on top. Windows names are case-insensitive, but a plain
 * object isn't: an extra `PATH` next to the inherited `Path` would give the child two, and which one wins is up to
 * the OS, so on Windows an extra value replaces every differently-cased copy.
 * @param base the app's environment
 * @param extra the values to set (undefined removes)
 * @param platform the OS
 * @returns a clean string map
 */
export function mergeEnv(
    base: NodeJS.ProcessEnv,
    extra: Record<string, string | undefined>,
    platform: NodeJS.Platform
): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(base)) if (typeof v === 'string') env[k] = v;
    for (const [k, v] of Object.entries(extra)) {
        if (platform === 'win32') {
            for (const existing of Object.keys(env))
                if (existing.toLowerCase() === k.toLowerCase()) delete env[existing];
        } else delete env[k];
        if (typeof v === 'string') env[k] = v;
    }
    return env;
}

/** How long a browser Forge that agreed to stop gets to exit (its own stop deadline is 25 s). */
export const HANDOFF_EXIT_MS = 30_000;

/**
 * Waits for a browser Forge that took the hand-off's quit to be gone: its lock released and its process exited. The
 * app owns Forge from then on, so a process that is still there at the deadline is ended (with what it started).
 * @param pid the browser Forge's pid (the lock record's)
 * @param o.lockHeld whether the lock is still held
 * @param o.deadlineMs how long to wait (default HANDOFF_EXIT_MS)
 * @param o.isAlive the liveness check (tests)
 * @param o.kill ends the process and its tree (tests)
 * @param o.pollMs how often to look
 * @returns `exited`, or `killed` when it had to be ended
 */
export async function awaitHolderExit(
    pid: number,
    o: {
        lockHeld: () => boolean;
        deadlineMs?: number;
        isAlive?: (pid: number) => boolean;
        kill?: (pid: number) => Promise<void>;
        pollMs?: number;
    }
): Promise<'exited' | 'killed'> {
    const isAlive = o.isAlive ?? pidAlive;
    const until = Date.now() + (o.deadlineMs ?? HANDOFF_EXIT_MS);
    while ((o.lockHeld() || isAlive(pid)) && Date.now() < until)
        await new Promise((r) => setTimeout(r, o.pollMs ?? 200));
    if (!isAlive(pid)) return 'exited';
    await (o.kill ?? killWithTree)(pid);
    return 'killed';
}

/**
 * Kills a process with its whole tree, grandchildren whose parent already exited included (a table snapshot first).
 * @param pid the process
 */
async function killWithTree(pid: number): Promise<void> {
    const tree = await withDeadline(snapshotTree(pid), 5000);
    killTree(pid);
    if (tree.done && tree.value?.length) killPids(tree.value.map((r) => r.pid));
}

/**
 * Whether a promise settles within a time, without leaving the timer behind.
 * @param p the promise
 * @param ms the time
 * @returns true when it settled in time
 */
async function settlesWithin(p: Promise<unknown>, ms: number): Promise<boolean> {
    return (await withDeadline(p, ms)).done;
}

/** The settings line on fd 3 (rpforge's DesktopBootstrap). */
export interface BootstrapSettings {
    version: 1;
    host: 'desktop';
    controlFd: 4;
    open?: string;
    port?: number;
    appVersion?: string;
}

/** The server's `ready` message. */
export interface ReadyInfo {
    url: string;
    port: number;
    pid: number;
    path: string;
    run: string;
    csrf: string;
}

/** The holder record of a `conflict` message (forge-core's ForgeLock). */
export interface ConflictHolder {
    pid: number;
    kind: 'browser' | 'desktop';
    version: string;
    port?: number;
    startedAt: string;
}

/** How the backend is launched and supervised. */
export interface BackendOptions {
    /** The executable (the app binary: process.execPath). */
    executable: string;
    /** Arguments before the server's own (rpf's cli.mjs path, then `forge --bootstrap-fd 3` are added). */
    entry: string;
    /** Extra environment (merged over the app's). */
    env?: Record<string, string | undefined>;
    cwd?: string;
    /** The settings sent on fd 3 (version/host/controlFd are filled in). */
    bootstrap?: Omit<BootstrapSettings, 'version' | 'host' | 'controlFd'>;
    /** Wait this long for `ready` before the start counts as failed. */
    readyTimeoutMs?: number;
    /** After closing fd 3, wait this long for the exit before killing. */
    stopGraceMs?: number;
    /** After a kill (or a stuck stop), how long to wait for the exit before going on, and for the process table. */
    killWaitMs?: number;
    /** Reads the server's process tree before a forced stop (default: rpf-forge's snapshotTree; tests slow it down). */
    snapshot?: (pid: number) => Promise<ProcessRow[]>;
    /** Restart backoff: first delay and cap. */
    restartBaseMs?: number;
    restartMaxMs?: number;
    /** Give up after this many crashes within crashWindowMs (the counter resets after a ready run lasts that long). */
    maxCrashes?: number;
    crashWindowMs?: number;
    /** Every output line of the server (stdout and stderr), for the log file. */
    onOutput?: (line: string, stream: 'stdout' | 'stderr') => void;
}

/** The supervisor's states. */
export type BackendStatus = 'idle' | 'starting' | 'ready' | 'restarting' | 'conflict' | 'failed' | 'stopped';

/**
 * Events: `ready` (ReadyInfo), `focus` (path), `conflict` (ConflictHolder), `exit` ({code, signal, expected}),
 * `restart` ({attempt, delayMs}), `failed` ({reason, output}), `status` (BackendStatus).
 */
export class BackendManager extends EventEmitter {
    status: BackendStatus = 'idle';
    /** The last ready run's info (null until ready, and after it exits). */
    info: ReadyInfo | null = null;
    private child: ChildProcess | null = null;
    private wanted = false;
    private crashes: number[] = [];
    private attempt = 0;
    private restartTimer: NodeJS.Timeout | null = null;
    private readyTimer: NodeJS.Timeout | null = null;
    /** The last lines of output, for the error page's "Copy log". */
    readonly tail: string[] = [];
    private readonly o: Required<
        Pick<
            BackendOptions,
            | 'readyTimeoutMs'
            | 'stopGraceMs'
            | 'killWaitMs'
            | 'restartBaseMs'
            | 'restartMaxMs'
            | 'maxCrashes'
            | 'crashWindowMs'
        >
    > &
        BackendOptions;

    /**
     * @param o launch and supervision settings
     */
    constructor(o: BackendOptions) {
        super();
        this.o = {
            readyTimeoutMs: 60_000,
            stopGraceMs: 7_000,
            killWaitMs: 3_000,
            restartBaseMs: 500,
            restartMaxMs: 10_000,
            maxCrashes: 5,
            crashWindowMs: 2 * 60_000,
            ...o,
        };
    }

    /** Starts the server (no-op while one runs). */
    start(): void {
        this.wanted = true;
        if (this.child) return;
        this.spawnChild();
    }

    /**
     * Delay before restart number `attempt` (0-based): the reference app's 0.5 s doubling, capped.
     * @param attempt how many restarts came before
     * @returns milliseconds
     */
    restartDelay(attempt: number): number {
        return Math.min(this.o.restartBaseMs * 2 ** attempt, this.o.restartMaxMs);
    }

    /** Sets and announces the status. */
    private setStatus(s: BackendStatus): void {
        this.status = s;
        this.emit('status', s);
    }

    /** Spawns one server run and wires its pipes. */
    private spawnChild(): void {
        this.setStatus(this.attempt ? 'restarting' : 'starting');
        const env = mergeEnv(process.env, this.o.env ?? {}, process.platform);
        // The app's binary is Node for this child (and for the `rpf mcp` children it starts with process.execPath).
        env.ELECTRON_RUN_AS_NODE = '1';
        const child = spawn(this.o.executable, [this.o.entry, 'forge', '--bootstrap-fd', '3'], {
            cwd: this.o.cwd,
            env,
            stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
            windowsHide: true,
            // Windows: outside the job object Node puts its children in, which kills them outright when this app
            // dies. A crashed or killed app then still gets the ordered stop: the bootstrap pipe closes (and the
            // launcher watch sees the app gone), the server ends everything it started and releases the lock, instead
            // of being cut off with its detached grandchildren running and the lock left behind. The app has no
            // console either way, so nothing about windows changes. Elsewhere the pipe alone does this.
            detached: process.platform === 'win32',
        });
        this.child = child;
        const bootstrap: BootstrapSettings = { ...this.o.bootstrap, version: 1, host: 'desktop', controlFd: 4 };
        const fd3 = child.stdio[3] as Writable;
        // EPIPE when the child died before reading: the exit handler deals with it.
        fd3.on('error', () => {});
        fd3.write(JSON.stringify(bootstrap) + '\n');
        this.lines(child.stdout!, (l) => this.output(l, 'stdout'));
        this.lines(child.stderr!, (l) => this.output(l, 'stderr'));
        this.lines(child.stdio[4] as Readable, (l) => this.control(l));
        this.readyTimer = setTimeout(() => {
            this.output(
                `Forge's server didn't report ready within ${this.o.readyTimeoutMs} ms; restarting it.`,
                'stderr'
            );
            child.kill();
        }, this.o.readyTimeoutMs);
        child.once('error', (e) => this.output(`Couldn't start Forge's server: ${e.message}`, 'stderr'));
        child.once('exit', (code, signal) => this.exited(child, code, signal));
    }

    /**
     * Splits a stream into lines.
     * @param stream the readable
     * @param fn called per line
     */
    private lines(stream: Readable, fn: (line: string) => void): void {
        let buf = '';
        stream.setEncoding('utf8');
        stream.on('data', (d: string) => {
            buf += d;
            let nl: number;
            while ((nl = buf.indexOf('\n')) >= 0) {
                const line = buf.slice(0, nl).replace(/\r$/, '');
                buf = buf.slice(nl + 1);
                if (line) fn(line);
            }
        });
        stream.on('error', () => {});
    }

    /** One output line: kept in the tail and passed to the log. */
    private output(line: string, stream: 'stdout' | 'stderr'): void {
        this.tail.push(line);
        if (this.tail.length > 200) this.tail.shift();
        this.o.onOutput?.(line, stream);
    }

    /** One control message from the server. */
    private control(line: string): void {
        let m: any;
        try {
            m = JSON.parse(line);
        } catch {
            return;
        }
        if (m?.type === 'ready') {
            if (this.readyTimer) clearTimeout(this.readyTimer);
            this.readyTimer = null;
            this.info = { url: m.url, port: m.port, pid: m.pid, path: m.path, run: m.run, csrf: m.csrf };
            // As the reference app: a run that got ready starts the backoff over.
            this.attempt = 0;
            this.setStatus('ready');
            this.emit('ready', this.info);
        } else if (m?.type === 'focus' && typeof m.path === 'string') this.emit('focus', m.path);
        else if (m?.type === 'conflict' && m.holder) {
            // Not a crash: the app decides (hand-off dialog). No restart until start() is called again.
            this.wanted = false;
            this.setStatus('conflict');
            this.emit('conflict', m.holder as ConflictHolder);
        }
    }

    /** A run ended: expected (stop, conflict) or a crash to restart from. */
    private exited(child: ChildProcess, code: number | null, signal: NodeJS.Signals | null): void {
        if (this.child !== child) return;
        this.child = null;
        if (this.readyTimer) clearTimeout(this.readyTimer);
        this.readyTimer = null;
        this.info = null;
        const expected = !this.wanted;
        this.emit('exit', { code, signal, expected });
        if (expected) {
            if (this.status !== 'conflict') this.setStatus('stopped');
            return;
        }
        const now = Date.now();
        // Only crashes inside the window count (a crash a day isn't a crash loop); a ready run already reset the backoff.
        this.crashes = this.crashes.filter((t) => now - t < this.o.crashWindowMs);
        this.crashes.push(now);
        if (this.crashes.length > this.o.maxCrashes) {
            this.wanted = false;
            this.setStatus('failed');
            this.emit('failed', {
                reason: `Forge's server stopped ${this.crashes.length} times in ${Math.round(this.o.crashWindowMs / 1000)} s (last exit: ${signal ?? code}).`,
                output: this.tail.join('\n'),
            });
            return;
        }
        const delayMs = this.restartDelay(this.attempt);
        this.attempt++;
        this.setStatus('restarting');
        this.emit('restart', { attempt: this.attempt, delayMs, code, signal });
        this.restartTimer = setTimeout(() => {
            this.restartTimer = null;
            if (this.wanted && !this.child) this.spawnChild();
        }, delayMs);
    }

    /**
     * The ordered stop: closes fd 3 (the server shuts down cleanly, each of its closes under a deadline, ends every
     * process it started and releases the lock), waits up to the grace period, then kills the server with everything
     * it started (forceStop: on Windows a plain kill leaves its `rpf mcp` children, which run this app's binary,
     * holding files the updater replaces).
     * @param o.timeoutMs the grace period (default: stopGraceMs)
     * @returns once the child is gone
     */
    async stop(o: { timeoutMs?: number } = {}): Promise<void> {
        this.wanted = false;
        if (this.restartTimer) clearTimeout(this.restartTimer);
        this.restartTimer = null;
        const child = this.child;
        if (!child) {
            if (this.status !== 'conflict' && this.status !== 'failed') this.setStatus('stopped');
            return;
        }
        const gone = new Promise<void>((r) => child.once('exit', () => r()));
        (child.stdio[3] as Writable).end();
        const grace = o.timeoutMs ?? this.o.stopGraceMs;
        // The server ends what it started itself (rpf-forge's close reaps its process tree).
        if (await settlesWithin(gone, grace)) return;
        this.output(`Forge's server didn't stop within ${grace} ms; killing it with everything it started.`, 'stderr');
        await this.forceStop(child);
        // The exit wait starts after the kill, not before the table read: a slow read used to use up the budget, so
        // stop() could return with the killed server's exit still on its way (and the child still set). A quit still
        // never waits forever: a server that survives its kill is left after this (the reference app's stop budget).
        if (!(await settlesWithin(gone, this.o.killWaitMs)))
            this.output(`Forge's server didn't exit within ${this.o.killWaitMs} ms of its kill.`, 'stderr');
    }

    /**
     * Kills a server that didn't stop: snapshots its process tree first (Claude Code's shells, MCP servers and other
     * grandchildren whose own parent already exited are only found through the table), then kills the server with
     * its tree and every process of the snapshot.
     * @param child the server
     */
    private async forceStop(child: ChildProcess): Promise<void> {
        const pid = child.pid;
        const tree = pid
            ? await withDeadline((this.o.snapshot ?? snapshotTree)(pid), this.o.killWaitMs)
            : { done: false as const };
        killTree(pid);
        child.kill();
        if (tree.done && tree.value?.length) killPids(tree.value.map((r) => r.pid));
    }

    /**
     * Kills the server and its tree at once, synchronously (the app is exiting without the ordered stop). No-op when
     * no server runs.
     */
    killNow(): void {
        this.wanted = false;
        if (this.restartTimer) clearTimeout(this.restartTimer);
        this.restartTimer = null;
        const child = this.child;
        if (!child || child.exitCode !== null || child.signalCode !== null) return;
        killTree(child.pid);
    }

    /** Whether the app wants the server running (a crash restarts it; stop, conflict and failure clear it). */
    isRunning(): boolean {
        return this.wanted;
    }

    /** The running child's pid (tests and logs). */
    get pid(): number | undefined {
        return this.child?.pid;
    }
}
