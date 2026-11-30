/**
 * The desktop updater without Electron (after the reference app's updates tests and updatesTestHarness): the state
 * machine, DesktopUpdates driven by a fake electron-updater (check, download, install with the server stopped first,
 * a failed install's recovery, the not-applied detection, the re-check before installing, the schedule), the relaunch
 * environment, release notes, and the mock update server.
 *
 *   bun run test/updates.ts
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startMockUpdateServer } from '../scripts/mock-update-server.ts';
import {
    AUTO_UPDATE_POLL_INTERVAL_MS,
    AUTO_UPDATE_STARTUP_DELAY_MS,
    BACKEND_QUIT_STOP_TIMEOUT_MS,
    describeUpdateErrorCause,
    DESKTOP_UPDATE_INSTALL_RECORD_FILE,
    DesktopUpdates,
    getAutoUpdateDisabledReason,
    parseAppUpdateYml,
} from '../src/updates/desktop-updates.ts';
import {
    ElectronUpdaterCheckForUpdatesError,
    ElectronUpdaterDownloadUpdateError,
    ElectronUpdaterQuitAndInstallError,
    type ElectronUpdater,
} from '../src/updates/electron-updater.ts';
import { RELAUNCH_ENV_MAX_AGE_MS, saveRelaunchEnv, takeRelaunchEnv } from '../src/updates/relaunch-env.ts';
import { normalizeDesktopUpdateReleaseNotes, releaseNotesOfOfferedVersion } from '../src/updates/release-notes.ts';
import {
    createInitialDesktopUpdateState,
    reduceDesktopUpdateStateOnCheckFailure,
    reduceDesktopUpdateStateOnDownloadFailure,
    reduceDesktopUpdateStateOnNoUpdate,
    reduceDesktopUpdateStateOnUpdateAvailable,
    resolveNotAppliedInstallVersion,
    type DesktopUpdateState,
} from '../src/updates/update-machine.ts';

let failures = 0;
/**
 * One assertion line.
 * @param label what is checked
 * @param cond the result
 * @param detail shown on failure
 */
function ok(label: string, cond: unknown, detail?: unknown): void {
    if (!cond) failures++;
    console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : '  ' + JSON.stringify(detail)}`);
}
const TMP = mkdtempSync(join(tmpdir(), 'forge-desktop-updates-'));
const tick = () => new Promise((r) => setTimeout(r, 0));

// ---- the state machine
const runtime = { hostArch: 'x64', appArch: 'x64', runningUnderArm64Translation: false } as const;
const s0 = { ...createInitialDesktopUpdateState('0.1.0', runtime, 'latest'), enabled: true, status: 'idle' as const };
const avail = reduceDesktopUpdateStateOnUpdateAvailable(s0, '0.1.1', 't');
ok('machine: an offer is available', avail.status === 'available' && avail.availableVersion === '0.1.1');
const downloaded = { ...avail, status: 'downloaded' as const, downloadedVersion: '0.1.1', downloadPercent: 100 };
ok(
    'machine: a failed check keeps a download installable',
    reduceDesktopUpdateStateOnCheckFailure(downloaded, 'x', 't').status === 'downloaded'
);
ok(
    'machine: a failed check without one is an error',
    reduceDesktopUpdateStateOnCheckFailure(s0, 'x', 't').status === 'error'
);
ok('machine: no update keeps a download', reduceDesktopUpdateStateOnNoUpdate(downloaded, 't').status === 'downloaded');
ok('machine: no update is up to date', reduceDesktopUpdateStateOnNoUpdate(avail, 't').status === 'up-to-date');
ok(
    'machine: a failed download keeps the offer to retry',
    reduceDesktopUpdateStateOnDownloadFailure(avail, 'x').status === 'available' &&
        reduceDesktopUpdateStateOnDownloadFailure(avail, 'x').canRetry
);
ok(
    'machine: finding the downloaded version again stays downloaded',
    reduceDesktopUpdateStateOnUpdateAvailable(downloaded, '0.1.1', 't').status === 'downloaded'
);
ok(
    'machine: not applied when the old version starts again',
    resolveNotAppliedInstallVersion({ fromVersion: '0.1.0', targetVersion: '0.1.1' }, '0.1.0') === '0.1.1'
);
ok(
    'machine: applied when the new version starts',
    resolveNotAppliedInstallVersion({ fromVersion: '0.1.0', targetVersion: '0.1.1' }, '0.1.1') === null
);

// ---- disabled reasons, app-update.yml, error descriptions
const on = {
    isPackaged: true,
    platform: 'win32' as NodeJS.Platform,
    isDebPackage: false,
    disabledByEnv: false,
    hasUpdateFeedConfig: true,
};
ok('disabled: a packaged build with a feed updates', getAutoUpdateDisabledReason(on) === null);
ok('disabled: no feed', /no update feed/.test(getAutoUpdateDisabledReason({ ...on, hasUpdateFeedConfig: false })!));
ok(
    'disabled: unpackaged',
    /packaged production builds/.test(getAutoUpdateDisabledReason({ ...on, isPackaged: false })!)
);
ok(
    'disabled: the env switch',
    /FORGE_DESKTOP_DISABLE_AUTO_UPDATE/.test(getAutoUpdateDisabledReason({ ...on, disabledByEnv: true })!)
);
ok('disabled: Linux needs AppImage or deb', !!getAutoUpdateDisabledReason({ ...on, platform: 'linux' }));
ok(
    'app-update.yml: the GitHub feed',
    parseAppUpdateYml('owner: Quixomatic\nrepo: rpf-desktop\nprovider: github\nupdaterCacheDirName: x-updater\n')
        ?.repo === 'rpf-desktop'
);
ok('app-update.yml: no provider is no feed', parseAppUpdateYml('owner: x\n') === null);
ok(
    'errors: URLs and tokens are redacted',
    !/secret|example\.com/.test(
        describeUpdateErrorCause(new Error('GET https://example.com/x?token=abc failed; token=secret'))
    )
);

// ---- a fake electron-updater
type CheckAnswer = { version: string; releaseNotes?: string; releaseName?: string } | null | Error;
/** A scripted electron-updater: each check answers from `answers`, downloads report progress then finish. */
class FakeUpdater implements ElectronUpdater {
    calls: string[] = [];
    listeners = new Map<string, Set<(...a: unknown[]) => void>>();
    answers: CheckAnswer[] = [];
    downgrade = false;
    feed: unknown = null;
    downloadFails = false;
    installThrows = false;
    downloadedFile = join(TMP, 'installer.exe');
    lastOffer: string | null = null;
    /** Resolves the in-flight check (set while one waits). */
    release: (() => void) | null = null;
    holdChecks = false;
    setFeedURL(o: unknown) {
        this.feed = o;
        this.calls.push('setFeedURL');
    }
    setAutoDownload(v: boolean) {
        this.calls.push(`autoDownload=${v}`);
    }
    setAutoInstallOnAppQuit(v: boolean) {
        this.calls.push(`autoInstallOnAppQuit=${v}`);
    }
    setChannel(c: string) {
        this.calls.push(`channel=${c}`);
    }
    setAllowPrerelease(v: boolean) {
        this.calls.push(`allowPrerelease=${v}`);
    }
    allowDowngrade() {
        return this.downgrade;
    }
    setAllowDowngrade(v: boolean) {
        this.downgrade = v;
    }
    setFullChangelog() {}
    setDisableDifferentialDownload(v: boolean) {
        this.calls.push(`disableDifferential=${v}`);
    }
    emit(e: string, ...a: unknown[]) {
        for (const l of this.listeners.get(e) ?? []) l(...a);
    }
    async checkForUpdates() {
        this.calls.push('check');
        if (this.holdChecks) await new Promise<void>((r) => (this.release = r));
        const a = this.answers.length ? this.answers.shift()! : this.lastOffer ? { version: this.lastOffer } : null;
        this.emit('checking-for-update');
        if (a instanceof Error) throw new ElectronUpdaterCheckForUpdatesError('latest', a);
        if (a) {
            this.lastOffer = a.version;
            this.emit('update-available', { ...a });
        } else this.emit('update-not-available', {});
    }
    async downloadUpdate() {
        this.calls.push('download');
        if (this.downloadFails) throw new ElectronUpdaterDownloadUpdateError('latest', new Error('net::ERR_FAILED'));
        for (const percent of [5, 12, 55, 100]) this.emit('download-progress', { percent });
        writeFileSync(this.downloadedFile, 'exe');
        this.emit('update-downloaded', { version: this.lastOffer, downloadedFile: this.downloadedFile });
    }
    quitAndInstall(o: { isSilent: boolean; isForceRunAfter: boolean }) {
        this.calls.push(`quitAndInstall silent=${o.isSilent} forceRun=${o.isForceRunAfter}`);
        if (this.installThrows) throw new ElectronUpdaterQuitAndInstallError('latest', true, true, new Error('spawn'));
    }
    on(e: string, l: (...a: unknown[]) => void) {
        if (!this.listeners.has(e)) this.listeners.set(e, new Set());
        this.listeners.get(e)!.add(l);
        return () => this.listeners.get(e)!.delete(l);
    }
}

/** A fake clock: timers run when advanced. */
class Clock {
    t = 0;
    timers: { at: number; fn: () => void; id: number }[] = [];
    n = 0;
    setTimeout = (fn: () => void, ms: number) => {
        const id = ++this.n;
        this.timers.push({ at: this.t + ms, fn, id });
        return id;
    };
    clearTimeout = (id: unknown) => {
        this.timers = this.timers.filter((x) => x.id !== id);
    };
    /** Runs every timer due within `ms`. */
    async advance(ms: number) {
        const until = this.t + ms;
        for (;;) {
            this.timers.sort((a, b) => a.at - b.at);
            const next = this.timers[0];
            if (!next || next.at > until) break;
            this.timers.shift();
            this.t = next.at;
            next.fn();
            await tick();
        }
        this.t = until;
    }
}

/**
 * A DesktopUpdates over the fakes.
 * @param o overrides
 */
function harness(
    o: { appVersion?: string; packaged?: boolean; yml?: boolean; mock?: boolean; runtimeDir?: string } = {}
) {
    const dir = mkdtempSync(join(TMP, 'h-'));
    const yml = join(dir, 'app-update.yml');
    if (o.yml !== false) writeFileSync(yml, 'owner: Quixomatic\nrepo: rpf-desktop\nprovider: github\n');
    const updater = new FakeUpdater();
    const clock = new Clock();
    const sent: DesktopUpdateState[] = [];
    const lines: string[] = [];
    const backend = { running: true, stops: [] as number[], starts: 0 };
    let quitting = false;
    const runtimeDir = o.runtimeDir ?? join(dir, 'runtime');
    const u = new DesktopUpdates({
        updater,
        environment: {
            appVersion: o.appVersion ?? '0.1.0',
            runtimeInfo: runtime,
            isPackaged: o.packaged ?? true,
            platform: 'win32',
            appUpdateYmlPath: yml,
            resourcesPath: dir,
            runtimeDir,
        },
        config: { disableAutoUpdate: false, mockUpdates: !!o.mock, mockUpdateServerPort: 4141 },
        backend: {
            isRunning: () => backend.running,
            stop: async ({ timeoutMs }) => {
                backend.stops.push(timeoutMs);
                backend.running = false;
            },
            start: () => {
                backend.starts++;
                backend.running = true;
            },
        },
        quitting: { get: () => quitting, set: (v) => (quitting = v) },
        send: (s) => sent.push(s),
        log: {
            info: (m) => lines.push(m),
            warn: (m) => lines.push(`warn ${m}`),
            error: (m) => lines.push(`error ${m}`),
        },
        timers: clock,
        now: () => new Date(1_700_000_000_000 + clock.t),
    });
    return { u, updater, clock, sent, lines, backend, runtimeDir, quitting: () => quitting };
}

// configure
{
    const h = harness({ packaged: false });
    h.u.configure();
    ok('configure: unpackaged stays disabled', h.u.getState().status === 'disabled' && !h.u.getState().enabled);
    ok('configure: unpackaged registers nothing', h.updater.listeners.size === 0 && h.clock.timers.length === 0);
    ok('configure: check refused while off', !(await h.u.check('web-ui')).checked);
}
{
    const h = harness({ yml: false });
    h.u.configure();
    ok('configure: no app-update.yml is no feed', /no update feed/.test(h.u.getState().message || ''));
}
{
    const h = harness({ yml: false, mock: true });
    h.u.configure();
    const feed = h.updater.feed as { provider: string; url: string };
    ok(
        'configure: the mock feed replaces the GitHub one',
        feed?.provider === 'generic' && feed.url === 'http://localhost:4141' && h.u.getState().enabled
    );
}
{
    const h = harness();
    h.u.configure();
    ok('configure: idle and enabled', h.u.getState().status === 'idle' && h.u.getState().enabled);
    ok(
        'configure: no auto download, no install on quit, stable channel',
        ['autoDownload=false', 'autoInstallOnAppQuit=false', 'channel=latest', 'allowPrerelease=false'].every((c) =>
            h.updater.calls.includes(c)
        ),
        h.updater.calls
    );
    // The schedule: the first check after 15 s, then every 4 h.
    h.updater.answers.push(null, null);
    await h.clock.advance(AUTO_UPDATE_STARTUP_DELAY_MS - 1);
    ok('schedule: nothing before 15 s', !h.updater.calls.includes('check'));
    await h.clock.advance(1);
    ok('schedule: a check at 15 s', h.updater.calls.filter((c) => c === 'check').length === 1);
    ok('schedule: up to date', h.u.getState().status === 'up-to-date');
    await h.clock.advance(AUTO_UPDATE_POLL_INTERVAL_MS);
    ok('schedule: another after 4 h', h.updater.calls.filter((c) => c === 'check').length === 2);
    h.u.dispose();
    ok(
        'dispose: timers and listeners gone',
        h.clock.timers.length === 0 && h.updater.listeners.get('error')?.size === 0
    );
}

// check → download → install
{
    const h = harness();
    h.u.configure();
    h.updater.answers.push({
        version: '0.1.1',
        releaseNotes: '<ul><li>Fixed the thing</li></ul>',
        releaseName: 'v0.1.1',
    });
    const c = await h.u.check('web-ui');
    ok(
        'check: an update is available',
        c.checked && c.state.status === 'available' && c.state.availableVersion === '0.1.1'
    );
    ok('check: its notes', c.state.releaseNotes[0]?.items[0] === 'Fixed the thing', c.state.releaseNotes);
    const d = await h.u.download();
    ok('download: completed', d.accepted && d.completed && d.state.status === 'downloaded', d);
    ok('download: re-checked first', h.updater.calls.slice(-3).join() === 'check,disableDifferential=false,download');
    ok(
        'download: progress went out in steps',
        h.sent
            .filter((s) => s.status === 'downloading')
            .map((s) => s.downloadPercent)
            .join() === '0,12,55,100',
        h.sent.filter((s) => s.status === 'downloading').map((s) => s.downloadPercent)
    );
    const i = await h.u.install();
    ok('install: accepted (the app quits)', i.accepted && !i.completed);
    ok(
        'install: the server stopped first, with the quit timeout',
        h.backend.stops.join() === String(BACKEND_QUIT_STOP_TIMEOUT_MS)
    );
    ok(
        'install: quitAndInstall silent, run after',
        h.updater.calls.at(-1) === 'quitAndInstall silent=true forceRun=true',
        h.updater.calls
    );
    ok('install: re-checked before installing', h.updater.calls.at(-2) === 'check');
    ok('install: the app is quitting', h.quitting());
    const rec = JSON.parse(readFileSync(join(h.runtimeDir, DESKTOP_UPDATE_INSTALL_RECORD_FILE), 'utf8'));
    ok('install: recorded 0.1.0 → 0.1.1', rec.fromVersion === '0.1.0' && rec.targetVersion === '0.1.1');
    ok('install: a second install is refused while quitting', !(await h.u.install()).accepted);

    // The next start: still 0.1.0 means the update didn't apply; 0.1.1 means it did.
    const old = harness({ runtimeDir: h.runtimeDir });
    old.u.configure();
    ok('next start: not applied is reported', old.u.getState().notAppliedVersion === '0.1.1');
    ok(
        'next start: the record stays while not applied',
        existsSync(join(h.runtimeDir, DESKTOP_UPDATE_INSTALL_RECORD_FILE))
    );
    const fresh = harness({ appVersion: '0.1.1', runtimeDir: h.runtimeDir });
    fresh.u.configure();
    ok(
        'next start: applied, the record goes',
        fresh.u.getState().notAppliedVersion === undefined &&
            !existsSync(join(h.runtimeDir, DESKTOP_UPDATE_INSTALL_RECORD_FILE))
    );
}

// A failed install restarts the server and keeps the download.
{
    const h = harness();
    h.u.configure();
    h.updater.answers.push({ version: '0.1.1' });
    await h.u.check('web-ui');
    await h.u.download();
    h.updater.installThrows = true;
    const i = await h.u.installPrepared('0.1.1');
    ok('install failure: reported as failed', i.accepted && i.failed);
    ok('install failure: the server started again', h.backend.starts === 1 && h.backend.running);
    ok('install failure: not quitting', !h.quitting());
    ok(
        'install failure: the download stays, with the reason',
        i.state.status === 'downloaded' &&
            i.state.errorContext === 'install' &&
            /quit and install/.test(i.state.message || '')
    );
    ok('install failure: no install record', !existsSync(join(h.runtimeDir, DESKTOP_UPDATE_INSTALL_RECORD_FILE)));
    // An updater error during the install (macOS refusing the restart) recovers the same way.
    h.updater.installThrows = false;
    const p = h.u.install();
    await p;
    h.updater.emit('error', new Error('Squirrel refused'));
    ok(
        'install error event: recovered',
        !h.quitting() && h.u.getState().errorContext === 'install' && h.backend.starts === 2
    );
    ok('install error event: a retry is possible', !h.u.isActionActive());
}

// Expected version, newer release before installing, lost download, waits.
{
    const h = harness();
    h.u.configure();
    h.updater.answers.push({ version: '0.1.1' });
    await h.u.check('web-ui');
    await h.u.download();
    ok('expected version: another version is refused', !(await h.u.installPrepared('0.1.5')).accepted);
    // A newer release appears before the restart: it is downloaded and installed instead.
    h.updater.answers.push({ version: '0.1.2' }, { version: '0.1.2' });
    await h.u.install();
    ok('newer release: downloaded and installed instead', h.u.getState().downloadedVersion === '0.1.2' && h.quitting());
}
{
    const h = harness();
    h.u.configure();
    h.updater.answers.push({ version: '0.1.1' });
    await h.u.check('web-ui');
    await h.u.download();
    rmSync(h.updater.downloadedFile, { force: true });
    await h.u.install();
    ok(
        'lost download: downloaded again, then installed',
        h.updater.calls.filter((c) => c === 'download').length === 2 && h.quitting()
    );
}
{
    const h = harness();
    h.u.configure();
    h.updater.answers.push({ version: '0.1.1' });
    await h.u.check('web-ui');
    // A download clicked during a scheduled check waits for it, then runs.
    h.updater.holdChecks = true;
    const check = h.u.check('poll');
    await tick();
    const dl = h.u.download();
    await tick();
    ok('wait: the download waits for the check', !h.updater.calls.includes('download'));
    h.updater.holdChecks = false;
    h.updater.release?.();
    await check;
    const r = await dl;
    ok('wait: then it downloads', r.completed && h.u.getState().status === 'downloaded', r);
}
{
    const h = harness();
    h.u.configure();
    h.updater.answers.push(new Error('getaddrinfo ENOTFOUND github.com'));
    const c = await h.u.check('web-ui');
    ok('check failure: error with the reason', c.state.status === 'error' && c.state.errorContext === 'check');
    h.updater.answers.push({ version: '0.1.1' });
    await h.u.check('web-ui');
    h.updater.downloadFails = true;
    const d = await h.u.download();
    ok(
        'download failure: the offer stays to retry',
        d.accepted && !d.completed && d.state.status === 'available' && d.state.errorContext === 'download'
    );
    h.updater.emit('error', new Error('background'));
    ok('background error: shown', h.u.getState().status === 'error' && h.u.getState().canRetry);
}

// ---- relaunch environment
{
    const f = join(TMP, 'relaunch', 'env.json');
    ok('relaunch env: nothing to save writes nothing', !saveRelaunchEnv(f, { PATH: 'x' }) && !existsSync(f));
    ok('relaunch env: saved', saveRelaunchEnv(f, { RPFORGE_HOME: 'C:\\h', PATH: 'x' }, 1000));
    ok(
        'relaunch env: only with --updated',
        JSON.stringify(takeRelaunchEnv(f, ['exe'], {}, 1000)) === '{}' && !existsSync(f)
    );
    saveRelaunchEnv(f, { RPFORGE_HOME: 'C:\\h', FORGE_DESKTOP_MOCK_UPDATES: '1' }, 1000);
    const got = takeRelaunchEnv(f, ['exe', '--updated'], { FORGE_DESKTOP_MOCK_UPDATES: '0' }, 2000);
    ok(
        'relaunch env: taken back, set values win',
        got.RPFORGE_HOME === 'C:\\h' && !got.FORGE_DESKTOP_MOCK_UPDATES,
        got
    );
    ok('relaunch env: used once', !existsSync(f));
    saveRelaunchEnv(f, { RPFORGE_HOME: 'C:\\h' }, 1000);
    ok(
        'relaunch env: a stale file is ignored',
        !takeRelaunchEnv(f, ['--updated'], {}, 1000 + RELAUNCH_ENV_MAX_AGE_MS + 1).RPFORGE_HOME
    );
}

// ---- release notes
{
    const n = normalizeDesktopUpdateReleaseNotes(
        "## What's Changed\n- One by @a in #1\n- Two\n\n**Full Changelog**: v0.1.0...v0.1.1",
        '0.1.1',
        'latest',
        '2026-11-30'
    );
    ok('notes: items, newest first, footers dropped', n.releaseNotes[0]?.items.join('|') === 'Two|One by @a in #1', n);
    ok('notes: the offered release is dated', n.releaseNotes[0]?.releasedAt === '2026-11-30');
    ok(
        'notes: a feed entry naming another version is not used',
        releaseNotesOfOfferedVersion({ version: '0.1.1', releaseNotes: 'x', releaseName: 'v0.1.2' }) === undefined
    );
}

// ---- the mock update server
{
    const root = join(TMP, 'feed');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'latest.yml'), 'version: 0.1.1\n');
    writeFileSync(join(root, 'big.bin'), Buffer.alloc(1000, 7));
    writeFileSync(join(TMP, 'outside.txt'), 'no');
    const server = await startMockUpdateServer(root, 0, () => {});
    const port = (server.address() as { port: number }).port;
    const base = `http://localhost:${port}`;
    const yml = await fetch(`${base}/latest.yml`);
    ok('mock server: serves the feed', yml.status === 200 && (await yml.text()) === 'version: 0.1.1\n');
    const part = await fetch(`${base}/big.bin`, { headers: { range: 'bytes=100-199' } });
    ok(
        'mock server: ranges',
        part.status === 206 &&
            part.headers.get('content-range') === 'bytes 100-199/1000' &&
            (await part.arrayBuffer()).byteLength === 100
    );
    const multi = await fetch(`${base}/big.bin`, { headers: { range: 'bytes=0-9, 500-504' } });
    const body = Buffer.from(await multi.arrayBuffer()).toString('latin1');
    ok(
        'mock server: several ranges in one multipart answer',
        multi.status === 206 &&
            /^multipart\/byteranges; boundary=/.test(multi.headers.get('content-type') || '') &&
            body.includes('Content-Range: bytes 0-9/1000') &&
            body.includes('Content-Range: bytes 500-504/1000') &&
            Number(multi.headers.get('content-length')) === Buffer.byteLength(body, 'latin1')
    );
    ok(
        'mock server: an unsatisfiable range',
        (await fetch(`${base}/big.bin`, { headers: { range: 'bytes=5000-' } })).status === 416
    );
    ok('mock server: nothing outside the root', (await fetch(`${base}/..%2Foutside.txt`)).status === 404);
    ok('mock server: missing files 404', (await fetch(`${base}/nope.yml`)).status === 404);
    server.close();
}

rmSync(TMP, { recursive: true, force: true });
console.log(failures ? `\n${failures} FAILED` : '\nall passed');
process.exit(failures ? 1 : 0);
