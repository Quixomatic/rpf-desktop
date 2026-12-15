/**
 * The desktop app's Electron-free logic: the window's permissions (permissions.ts), deep links and the folders they may
 * open (activation.ts), window state (window-state.ts), shell
 * environment discovery (shell-env.ts, with a stand-in shell), the log's retention (logs.ts), the menu template
 * (menu.ts), the packaged layout (environment.ts), the child's environment (backend.ts mergeEnv), the
 * electron-builder config (scripts/build-desktop-artifact.ts) and the release's update feed merge
 * (scripts/update-manifests.ts).
 *
 *   bun run test/units.ts
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
    decideOpenLink,
    DeepLinkQueue,
    findDeepLinkArg,
    linkFolder,
    parseDeepLink,
    shownPath,
    type DeepLink,
} from '#src/activation.ts';
import { mergeEnv } from '#src/backend.ts';
import { esbuildBinaryIn, resolveLayout, unpackedPath } from '#src/environment.ts';
import { logFileName, openDesktopLog, staleLogs } from '#src/logs.ts';
import { buildMenuTemplate, nextZoomLevel, type MenuHandlers } from '#src/menu.ts';
import { originOf, permissionAllowed } from '#src/permissions.ts';
import { errorPage, esc, loadingPage, windowTitle } from '#src/pages.ts';
import {
    discoverShellEnv,
    extractEnv,
    knownWindowsCliDirs,
    mergePaths,
    posixCaptureCommand,
    windowsCaptureCommand,
} from '#src/shell-env.ts';
import {
    DEFAULT_WINDOW_SIZE,
    fitsWithin,
    initialBounds,
    normalizeBounds,
    readWindowState,
    writeWindowState,
} from '#src/window-state.ts';
import {
    createBuildConfig,
    DEV_IDENTITY,
    FILE_EXCLUSIONS,
    installerInclude,
    RELEASE_IDENTITY,
    TEST_IDENTITY,
    updaterCacheDirName,
} from '../scripts/build-desktop-artifact.ts';
import { artifactOwner, identityProblems } from '../scripts/check-identity.ts';
import { badgeCss, buildIdentityKind, IDENTITIES, identityHome, resolveIdentity } from '#src/identity.ts';
import { whyUpdatesAreOff } from '#src/updates/desktop-updates.ts';
import { isManifestName, manifestToYaml, mergeManifests, verifyManifest } from '../scripts/update-manifests.ts';
import {
    getInitialWindowBackgroundColor,
    getWindowTitleBarOptions,
    isDesktopTheme,
    macosWindowButtonPosition,
} from '#src/window-chrome.ts';

let failures = 0;
/** One assertion line. */
function ok(label: string, cond: unknown, detail?: unknown): void {
    if (!cond) failures++;
    console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : '  ' + JSON.stringify(detail)}`);
}
const TMP = mkdtempSync(join(tmpdir(), 'forge-desktop-units-'));
const abs = process.platform === 'win32' ? 'C:\\Users\\me\\proj' : '/home/me/proj';

// ---- permissions
{
    const forge = 'http://127.0.0.1:4100/p/x';
    const ask = (permission: string, over: object = {}) =>
        permissionAllowed({ permission, origin: 'http://127.0.0.1:4100/', mainFrame: true, ...over }, forge);
    ok("permissions: Forge's page copies and records", ask('clipboard-sanitized-write') && ask('media', { media: ['audio'] }));
    ok(
        'permissions: no camera, camera with sound, or screen capture',
        !ask('media', { media: ['video'] }) &&
            !ask('media', { media: ['audio', 'video'] }) &&
            !ask('media', { media: [] }) &&
            !ask('media')
    );
    ok(
        'permissions: everything else is refused',
        [
            'clipboard-read',
            'notifications',
            'geolocation',
            'persistent-storage',
            'local-fonts',
            'openExternal',
            'display-capture',
            'fullscreen',
            'unknown',
        ].every((p) => !ask(p))
    );
    ok(
        "permissions: the Preview's port, localhost and frames are not Forge's page",
        !ask('clipboard-sanitized-write', { origin: 'http://127.0.0.1:4200/' }) &&
            !ask('clipboard-sanitized-write', { origin: 'http://localhost:4100/' }) &&
            !ask('clipboard-sanitized-write', { mainFrame: false })
    );
    ok(
        'permissions: opaque and missing origins match nothing, not even each other',
        originOf('data:text/html,x') === null &&
            !permissionAllowed({ permission: 'clipboard-sanitized-write', origin: 'data:,', mainFrame: true }, 'data:,') &&
            !permissionAllowed({ permission: 'clipboard-sanitized-write', mainFrame: true }, null)
    );
}

// ---- a link's folder: judged from the text
{
    const kinds: [string, string, string][] = [
        ['\\\\srv.invalid\\share\\p', 'network', '\\\\srv.invalid\\share\\p'],
        ['//srv.invalid/share/p', 'network', '\\\\srv.invalid\\share\\p'],
        ['/\\srv.invalid\\share\\p', 'network', '\\\\srv.invalid\\share\\p'],
        ['\\/srv.invalid/share/p', 'network', '\\\\srv.invalid\\share\\p'],
        ['\\\\srv.invalid@80\\dav\\p', 'network', '\\\\srv.invalid@80\\dav\\p'],
        ['\\\\127.0.0.1\\c$\\p', 'network', '\\\\127.0.0.1\\c$\\p'],
        ['\\\\wsl.localhost\\Ubuntu\\home', 'network', '\\\\wsl.localhost\\Ubuntu\\home'],
        ['\\\\wsl$\\Ubuntu\\home', 'network', '\\\\wsl$\\Ubuntu\\home'],
        ['\\\\?\\UNC\\srv.invalid\\share', 'device', ''],
        ['//?/UNC/srv.invalid/share', 'device', ''],
        ['\\\\.\\UNC\\srv.invalid\\share', 'device', ''],
        ['\\\\?\\C:\\x', 'device', ''],
        ['\\\\.\\C:\\x', 'device', ''],
        ['\\\\.\\pipe\\x', 'device', ''],
        ['\\??\\UNC\\srv.invalid\\share', 'device', ''],
        ['C:\\a\\b:stream', 'device', ''],
        ['C:\\a\\*', 'device', ''],
        ['C:\\a\\..\\b', 'local', 'C:\\b'],
        ['Z:/mapped/p', 'local', 'Z:\\mapped\\p'],
    ];
    for (const [dir, kind, path] of kinds) {
        const r = linkFolder(dir, 'win32');
        ok(`folder (windows): ${dir} is ${kind}`, r.kind === kind && (!path || r.path === path), r);
    }
    const posixKinds: [string, string][] = [
        ['/home/me/p', 'local'],
        ['//srv/share', 'local'],
        ['/net/srv.invalid/share', 'network'],
        ['/home/../net/srv.invalid/x', 'network'],
        ['/Network/Servers/x', 'network'],
        ['/System/Volumes/Data/net/srv.invalid', 'network'],
        ['/network-notes', 'local'],
        ['/dev/fd', 'device'],
        ['/proc/self/cwd', 'device'],
    ];
    for (const [dir, kind] of posixKinds)
        ok(`folder (macOS, Linux): ${dir} is ${kind}`, linkFolder(dir, 'darwin').kind === kind, linkFolder(dir, 'darwin'));

    /** Runs a link against a Forge with one project, recording what it did. */
    const decide = async (dir: string, answer = false) => {
        const did: string[] = [];
        const outcome = await decideOpenLink(
            dir,
            {
                known: () => ['C:\\Work\\HR', '\\\\nas.invalid\\work\\p'],
                refuse: (p) => void did.push(`refuse ${p}`),
                ask: async (p) => (did.push(`ask ${p}`), answer),
                open: async (p) => void did.push(`open ${p}`),
            },
            'win32'
        );
        return [outcome, ...did].join('; ');
    };
    const unopened = [];
    for (const [dir, kind] of kinds) if (kind !== 'local') unopened.push(await decide(dir, true));
    ok('open link: network and device folders are refused, with no question', unopened.every((d) => /^refused; refuse [^;]*$/.test(d)), unopened);
    const nas = await decide('\\\\nas.invalid\\work\\p', true);
    ok('open link: a network folder is refused even when it is a project', nas.startsWith('refused; refuse'), nas);
    ok('open link: a new folder asks, and Cancel opens nothing', (await decide('C:\\new')) === 'cancelled; ask C:\\new');
    ok('open link: a new folder opens on yes', (await decide('C:\\new', true)) === 'opened; ask C:\\new; open C:\\new');
    const hr = await decide('c:/work/x/../hr/');
    ok('open link: a project opens without a question, as it is registered', hr === 'opened; open C:\\Work\\HR', hr);
    ok(
        'open link: a path is shown on one line, with nothing hidden in it',
        shownPath('C:\\a\r\n\u202eb') === 'C:\\a\ufffd\ufffd\ufffdb' && shownPath('C:\\' + 'x'.repeat(5000)).length < 400
    );

    // No file call before the decision: every function of node:fs, node:fs/promises and child_process records its
    // arguments in a process of its own, where the whole table is refused and an unknown folder is cancelled.
    const dirs = [...kinds.map(([dir]) => dir), 'C:\\new'];
    const code = `
        const { syncBuiltinESMExports } = require('node:module');
        const calls = [];
        for (const m of ['node:fs', 'node:fs/promises', 'node:child_process', 'node:net']) {
            const lib = require(m);
            for (const k of Object.keys(lib))
                if (typeof lib[k] === 'function' && !/^[A-Z]/.test(k)) {
                    const real = lib[k];
                    lib[k] = function (...a) {
                        calls.push(k + ' ' + String(a[0]));
                        return real.apply(this, a);
                    };
                }
        }
        syncBuiltinESMExports();
        import(process.env.ACTIVATION).then(async ({ decideOpenLink }) => {
            require('node:fs').existsSync('control');
            const before = calls.length;
            let opened = 0;
            for (const dir of JSON.parse(process.env.DIRS))
                await decideOpenLink(dir, { known: () => [], refuse() {}, ask: async () => false, open: async () => { opened++; } }, 'win32');
            console.log(JSON.stringify({ control: before > 0, during: calls.slice(before), opened }));
        });`;
    const file = join(TMP, 'no-file-calls.cjs');
    writeFileSync(file, code);
    const r = spawnSync('node', ['--experimental-transform-types', '--no-warnings', file], {
        encoding: 'utf8',
        env: {
            ...process.env,
            ACTIVATION: new URL('../src/activation.ts', import.meta.url).href,
            DIRS: JSON.stringify(dirs),
        },
    });
    const seen = JSON.parse(r.stdout.trim().split('\n').pop() || 'null');
    ok('open link: no file, process or network call before the decision', seen?.control && seen.during.length === 0 && seen.opened === 0, {
        seen,
        stderr: r.stderr,
    });
}

// ---- deep links
ok(
    'link: open with an absolute folder',
    JSON.stringify(parseDeepLink(`rpforge://open?dir=${encodeURIComponent(abs)}`)) ===
        JSON.stringify({ kind: 'open', dir: abs })
);
ok('link: open without the slashes', parseDeepLink(`rpforge:open?dir=${encodeURIComponent(abs)}`)?.kind === 'open');
ok('link: a relative folder is refused', parseDeepLink('rpforge://open?dir=proj') === null);
ok('link: open without a folder is refused', parseDeepLink('rpforge://open') === null);
ok('link: bare scheme focuses', parseDeepLink('rpforge://')?.kind === 'focus');
ok('link: focus at a page', (parseDeepLink('rpforge://focus?path=/p/abc') as any)?.path === '/p/abc');
ok('link: enter is focus', parseDeepLink('rpforge://enter')?.kind === 'focus');
ok(
    'link: an off-site path is dropped, focus stays',
    JSON.stringify(parseDeepLink('rpforge://focus?path=//evil.example/x')) === JSON.stringify({ kind: 'focus' })
);
ok('link: unknown action', parseDeepLink('rpforge://delete?dir=/x') === null);
ok('link: other schemes', parseDeepLink('https://example.com/open?dir=/x') === null && parseDeepLink('nope') === null);
ok(
    'link: found among Chromium flags',
    findDeepLinkArg(['app.exe', '--allow-file-access', 'rpforge://focus']) === 'rpforge://focus'
);
ok('link: none in plain argv', findDeepLinkArg(['app.exe', '--flag']) === undefined);
{
    const q = new DeepLinkQueue();
    const got: DeepLink[] = [];
    ok('queue: ignores other URLs', q.push('https://x') === false);
    q.push('rpforge://focus');
    q.push(`rpforge://open?dir=${encodeURIComponent(abs)}`);
    ok('queue: nothing delivered before ready', got.length === 0);
    q.ready((l) => got.push(l));
    ok(
        'queue: queued links delivered in order',
        got.length === 2 && got[0]!.kind === 'focus' && got[1]!.kind === 'open'
    );
    q.push('rpforge://focus');
    ok('queue: later links delivered at once', got.length === 3);
    q.pause();
    q.push('rpforge://focus');
    ok('queue: paused links wait', got.length === 3);
}

// ---- window state
const display = { x: 0, y: 0, width: 1920, height: 1080 };
ok('bounds: inside fits', fitsWithin({ x: 10, y: 10, width: 800, height: 600 }, display));
ok('bounds: 1 px past the edge still fits', fitsWithin({ x: -1, y: 0, width: 1922, height: 1080 }, display));
ok('bounds: off screen does not', !fitsWithin({ x: 2500, y: 10, width: 800, height: 600 }, display));
ok('bounds: too small is dropped', normalizeBounds({ x: 0, y: 0, width: 100, height: 100 }) === null);
ok('bounds: junk is dropped', normalizeBounds({ x: 'a' }) === null && normalizeBounds(null) === null);
ok('bounds: rounded', normalizeBounds({ x: 1.4, y: 2.6, width: 800.2, height: 600.7 })?.height === 601);
const savedB = { x: 100, y: 100, width: 1200, height: 800 };
ok('initial: saved frame on a connected display', initialBounds(savedB, [display]) === savedB);
ok(
    'initial: default when its display is gone',
    initialBounds({ ...savedB, x: 3000 }, [display]) === DEFAULT_WINDOW_SIZE
);
ok('initial: default with nothing saved', initialBounds(null, [display]) === DEFAULT_WINDOW_SIZE);
{
    const f = join(TMP, 'ud', 'window-state.json');
    ok('state: missing file reads empty', readWindowState(f).bounds === null);
    writeWindowState(f, { bounds: savedB, maximized: true });
    const back = readWindowState(f);
    ok('state: round trip', back.maximized && back.bounds?.width === 1200 && !existsSync(f + '.tmp'));
    writeFileSync(f, '{not json');
    ok('state: a broken file reads empty', readWindowState(f).bounds === null);
}

// ---- shell environment
{
    const cmd = posixCaptureCommand(['PATH', 'CLAUDE_CONFIG_DIR']);
    ok(
        'posix capture: printenv between markers',
        cmd.includes('printenv PATH') && cmd.includes('__RPFORGE_ENV_PATH_START__')
    );
    ok('windows capture: PATH from three scopes', windowsCaptureCommand(['PATH']).includes("'PATH','Machine'"));
    let threw = false;
    try {
        posixCaptureCommand(['PATH; rm -rf /']);
    } catch {
        threw = true;
    }
    ok('capture: refuses a name that is not one', threw);
    const out =
        'profile noise\n__RPFORGE_ENV_PATH_START__\n/opt/homebrew/bin:/usr/bin\n__RPFORGE_ENV_PATH_END__\n' +
        '__RPFORGE_ENV_CLAUDE_CONFIG_DIR_START__\n__RPFORGE_ENV_CLAUDE_CONFIG_DIR_END__\n';
    const env = extractEnv(out, ['PATH', 'CLAUDE_CONFIG_DIR', 'LANG']);
    ok(
        'extract: values between markers, empty and absent dropped',
        JSON.stringify(env) === JSON.stringify({ PATH: '/opt/homebrew/bin:/usr/bin' })
    );
    ok(
        'merge (posix): order kept, duplicates dropped',
        mergePaths('darwin', ['/a:/b', '/b:/c', undefined]) === '/a:/b:/c'
    );
    ok(
        'merge (windows): case and trailing slash folded',
        mergePaths('win32', ['C:\\A\\;C:\\b', 'c:\\a;C:\\B']) === 'C:\\A\\;C:\\b'
    );
    ok('merge: all empty', mergePaths('linux', ['', undefined]) === undefined);
    ok(
        'windows dirs: npm and .local/bin',
        knownWindowsCliDirs({ APPDATA: 'A', USERPROFILE: 'U' }).join('|') ===
            'A\\npm|U\\.local\\bin|U\\.bun\\bin|U\\scoop\\shims'
    );

    const posix = await discoverShellEnv(
        'darwin',
        { SHELL: '/bin/zsh', PATH: '/usr/bin', LANG: 'mine' },
        async (exe, args) => {
            ok('posix discovery: the login shell, interactive', exe === '/bin/zsh' && args[0] === '-ilc');
            return (
                '__RPFORGE_ENV_PATH_START__\n/Users/me/.local/bin:/usr/bin\n__RPFORGE_ENV_PATH_END__\n' +
                '__RPFORGE_ENV_LANG_START__\nen_US.UTF-8\n__RPFORGE_ENV_LANG_END__\n' +
                '__RPFORGE_ENV_CLAUDE_CONFIG_DIR_START__\n/Users/me/.claude_alt\n__RPFORGE_ENV_CLAUDE_CONFIG_DIR_END__\n'
            );
        }
    );
    ok("posix discovery: shell PATH first, the app's kept", posix.env.PATH === '/Users/me/.local/bin:/usr/bin');
    ok('posix discovery: CLAUDE_CONFIG_DIR taken', posix.env.CLAUDE_CONFIG_DIR === '/Users/me/.claude_alt');
    ok("posix discovery: the app's own value wins", posix.env.LANG === undefined);
    const quiet = await discoverShellEnv('linux', { SHELL: '/bin/bash', PATH: '/usr/bin' }, async () => '');
    ok(
        'posix discovery: a silent shell keeps the app PATH',
        quiet.env.PATH === '/usr/bin' && /none/.test(quiet.source)
    );

    const calls: string[][] = [];
    const win = await discoverShellEnv('win32', { Path: 'C:\\Windows', APPDATA: 'C:\\AD' }, async (exe, args) => {
        calls.push([exe, ...args]);
        if (exe !== 'pwsh.exe') return '';
        return args.includes('-NoProfile')
            ? '__RPFORGE_ENV_PATH_START__\nC:\\Windows;C:\\Users\\me\\.local\\bin\n__RPFORGE_ENV_PATH_END__\n'
            : '__RPFORGE_ENV_PATH_START__\nC:\\fnm;C:\\Windows\n__RPFORGE_ENV_PATH_END__\n';
    });
    ok(
        'windows discovery: with and without the profile',
        calls.some((c) => c.includes('-NoProfile')) && calls.some((c) => !c.includes('-NoProfile'))
    );
    ok(
        'windows discovery: profile PATH, then CLI dirs, then registry PATH',
        win.env.PATH === 'C:\\fnm;C:\\Windows;C:\\AD\\npm;C:\\Users\\me\\.local\\bin',
        win.env.PATH
    );
}

// ---- the child's environment
{
    const e = mergeEnv({ Path: 'C:\\old', A: '1', B: '2' }, { PATH: 'C:\\new', B: undefined }, 'win32');
    ok('mergeEnv (windows): one PATH, differently-cased copy replaced', e.PATH === 'C:\\new' && !('Path' in e));
    ok('mergeEnv: undefined removes', !('B' in e) && e.A === '1');
    const p = mergeEnv({ Path: 'x' }, { PATH: 'y' }, 'linux');
    ok('mergeEnv (posix): names are case-sensitive', p.Path === 'x' && p.PATH === 'y');
}

// ---- logs
{
    const now = new Date('2026-11-30T12:00:00Z');
    ok('log name: per day', logFileName(now) === 'desktop-2026-11-30.log');
    const stale = staleLogs(
        ['desktop-2026-11-30.log', 'desktop-2026-11-17.log', 'desktop-2026-11-16.log', 'update-1.log', 'desktop-x.log'],
        now,
        14
    );
    ok(
        'log retention: older than 14 days only, other logs untouched',
        JSON.stringify(stale) === JSON.stringify(['desktop-2026-11-16.log'])
    );
    const dir = join(TMP, 'logs');
    writeFileSync(join(TMP, 'placeholder'), '');
    const log = openDesktopLog(dir, false);
    writeFileSync(join(dir, 'desktop-2000-01-01.log'), 'old');
    log.write('hello');
    const again = openDesktopLog(dir, false);
    ok(
        'log: writes today and prunes old days on open',
        existsSync(again.file) && !readdirSync(dir).includes('desktop-2000-01-01.log')
    );
}

// ---- menu
{
    const h: MenuHandlers = {
        openSettings() {},
        openAbout() {},
        checkForUpdates() {},
        openLogs() {},
        openReleases() {},
        contents() {},
        zoom() {},
        pasteAsText() {},
    };
    const flat = (t: any[]): any[] => t.flatMap((i) => [i, ...(Array.isArray(i.submenu) ? flat(i.submenu) : [])]);
    const win = buildMenuTemplate('win32', 'React Portal Forge', h);
    const mac = buildMenuTemplate('darwin', 'React Portal Forge', h);
    ok(
        'menu (windows): File, Edit, View, Window, Help',
        win.map((i) => i.label || i.role).join() === 'File,Edit,View,windowMenu,help'
    );
    ok('menu (macOS): the app menu first', mac[0]!.label === 'React Portal Forge');
    ok(
        'menu: no item closes the window with Ctrl/Cmd+W',
        !flat(win).some((i) => /W$/.test(i.accelerator || '')) && !flat(mac).some((i) => i.role === 'close')
    );
    ok(
        'menu (windows): Exit quits',
        flat(win).some((i) => i.role === 'quit' && i.label === 'Exit')
    );
    ok(
        'menu: Settings on Ctrl/Cmd+,',
        flat(win).filter((i) => i.accelerator === 'CmdOrCtrl+,').length === 1 &&
            flat(mac).filter((i) => i.accelerator === 'CmdOrCtrl+,').length === 1
    );
    ok(
        'menu: Check for Updates in Help',
        flat(win.at(-1)!.submenu as any[]).some((i) => i.label === 'Check for Updates...')
    );
    ok(
        'zoom: steps and limits',
        nextZoomLevel(0, 'in') === 0.5 &&
            nextZoomLevel(3, 'in') === 3 &&
            nextZoomLevel(-3, 'out') === -3 &&
            nextZoomLevel(2, 'reset') === 0
    );
}

// ---- layout
{
    const base = {
        arch: 'x64',
        resourcesPath: 'R',
        appPath: 'R/app.asar',
        devDir: '/repo/packages/forge-desktop/dist-electron',
    };
    const w = resolveLayout({
        ...base,
        packaged: true,
        platform: 'win32',
        resourcesPath: 'C:\\App\\resources',
        appPath: 'C:\\App\\resources\\app.asar',
    });
    ok(
        'layout (windows): rpf in the sidecar archive',
        w.entry === join('C:\\App\\resources', 'rpf.asar', 'dist', 'cli.mjs')
    );
    ok(
        'layout (windows): esbuild from the unpacked folder',
        w.esbuildBinary ===
            join('C:\\App\\resources', 'rpf.asar.unpacked', 'node_modules', '@esbuild', 'win32-x64', 'esbuild.exe')
    );
    const m = resolveLayout({
        ...base,
        packaged: true,
        platform: 'darwin',
        arch: 'arm64',
        resourcesPath: '/A.app/Contents/Resources',
        appPath: '/A.app/Contents/Resources/app.asar',
    });
    ok(
        'layout (macOS): rpf inside app.asar',
        m.entry === join('/A.app/Contents/Resources/app.asar', 'rpf', 'dist', 'cli.mjs')
    );
    ok(
        'layout (macOS): esbuild unpacked from app.asar',
        m.esbuildBinary ===
            join(
                '/A.app/Contents/Resources/app.asar.unpacked',
                'node_modules',
                '@esbuild',
                'darwin-arm64',
                'bin',
                'esbuild'
            )
    );
    const d = resolveLayout({ ...base, packaged: false, platform: 'win32' });
    ok(
        'layout (dev): the repo build, esbuild finds itself',
        d.entry.endsWith(join('rpf-cli', 'dist', 'cli.mjs')) && !d.esbuildBinary
    );
    ok('unpackedPath: only the .asar segment', unpackedPath('/x.asarfoo/a.asar/b') === '/x.asarfoo/a.asar.unpacked/b');
    ok(
        'esbuild names',
        esbuildBinaryIn('n', 'linux', 'arm64') === join('n', '@esbuild', 'linux-arm64', 'bin', 'esbuild')
    );
}

// ---- electron-builder config
{
    const win = createBuildConfig('win', 'nsis', '0.1.0', false, 'x64') as any;
    ok('config: app id and product', win.appId === 'com.turboforge.rpf' && win.productName === 'React Portal Forge');
    ok(
        "config: the SDK's bundled Claude Code is excluded",
        FILE_EXCLUSIONS.some((g) => g.includes('claude-agent-sdk-*')) &&
            win.files.includes('!**/node_modules/@anthropic-ai/claude-agent-sdk-*/**/*')
    );
    ok(
        'config (windows): NSIS per-user, differential, our include',
        win.nsis.oneClick &&
            !win.nsis.perMachine &&
            win.nsis.differentialPackage &&
            win.nsis.include === 'resources/installer.nsh'
    );
    ok('config (windows): rpf sidecar as an extra resource', win.extraResources[0].filter.includes('rpf.asar'));
    ok(
        'config (windows): natives signed too, no rebuild',
        win.win.signExts.includes('.node') && win.npmRebuild === false
    );
    ok('config (windows): unsigned has no signing options', !win.win.azureSignOptions);
    ok(
        'config (windows): every fuse set on purpose, runAsNode and NODE_EXTRA_CA_CERTS left on',
        JSON.stringify(win.electronFuses) ===
            JSON.stringify({
                runAsNode: true,
                enableNodeCliInspectArguments: false,
                enableNodeOptionsEnvironmentVariable: true,
                enableEmbeddedAsarIntegrityValidation: true,
                onlyLoadAppFromAsar: true,
                grantFileProtocolExtraPrivileges: false,
                enableCookieEncryption: false,
                loadBrowserProcessSpecificV8Snapshot: false,
                resetAdHocDarwinSignature: false,
            }),
        win.electronFuses
    );
    ok('config: the deep-link scheme', win.protocols[0].schemes[0] === 'rpforge');
    ok(
        'config: update feed is the public releases repo',
        win.publish[0].repo === 'rpf-desktop' && win.publish[0].provider === 'github'
    );
    ok('config (windows): unsigned lists no publisher (no signature check)', !('publisherName' in win.publish[0]));
    const signedWinFeed = createBuildConfig('win', 'nsis', '0.1.0', true, 'x64') as any;
    ok(
        'config (windows, signed): updates accept both publishers',
        JSON.stringify(signedWinFeed.publish[0].publisherName) === JSON.stringify(['James Freund', 'TurboForge LLC'])
    );
    ok(
        'config (macOS, signed): no Windows publisher list',
        !('publisherName' in (createBuildConfig('mac', 'dmg', '0.1.0', true, 'arm64') as any).publish[0])
    );
    const side = createBuildConfig('win', 'nsis', '0.1.0', false, 'x64', 'sidecar', TEST_IDENTITY) as any;
    ok(
        'config (test identity): its own app id, name and artifacts, the same feed',
        side.appId === 'com.turboforge.rpf.test' &&
            side.productName === 'React Portal Forge Test' &&
            side.artifactName.startsWith('React-Portal-Forge-Test-') &&
            side.publish[0].repo === 'rpf-desktop'
    );
    const mac = createBuildConfig('mac', 'dmg', '0.1.0', false, 'arm64') as any;
    ok('config (macOS): DMG + zip (zip feeds updates)', mac.mac.target.join() === 'dmg,zip' && !!mac.dmg);
    ok('config (macOS): merged layout, smart unpack on', !JSON.stringify(mac).includes('rpf.asar') && !mac.asar);
    ok(
        "config (macOS): the other arch's prebuilds out",
        mac.files.some((f: string) => f.includes('darwin-x64'))
    );
    ok('config (macOS): unsigned resets the ad hoc signature', mac.electronFuses.resetAdHocDarwinSignature === true);
    ok('config (macOS): archives are checked', mac.electronFuses.enableEmbeddedAsarIntegrityValidation === true);
    const lin = createBuildConfig('linux', 'AppImage', '0.1.0', false, 'x64') as any;
    ok('config (linux): no archive check', lin.electronFuses.enableEmbeddedAsarIntegrityValidation === false);
    ok(
        'config (linux): AppImage + deb, version-less AppImage',
        lin.linux.target.join() === 'AppImage,deb' && !lin.appImage.artifactName.includes('version')
    );
    const signedWin = createBuildConfig('win', 'nsis', '0.1.0', true, 'x64') as any;
    ok('config (windows, signed): Azure Artifact Signing', !!signedWin.win.azureSignOptions);
    ok(
        'config (windows): a signing failure fails a signed build only',
        signedWin.forceCodeSigning === true && !('forceCodeSigning' in win)
    );
}

// ---- update feed (scripts/update-manifests.ts)
{
    const arm = {
        version: '1.2.3',
        files: [{ url: 'A-1.2.3-arm64.zip', sha512: 'aaa', size: 1 }],
        path: 'A-1.2.3-arm64.zip',
        sha512: 'aaa',
        releaseDate: '2026-01-01T00:00:00.000Z',
    };
    const x64 = {
        version: '1.2.3',
        files: [{ url: 'A-1.2.3-x64.zip', sha512: 'bbb', size: 2 }],
        path: 'A-1.2.3-x64.zip',
        sha512: 'bbb',
        releaseDate: '2026-01-01T00:05:00.000Z',
    };
    const merged = mergeManifests([arm, x64]);
    ok(
        'feed: same-platform manifests merge their files, newest date',
        merged.files.length === 2 && merged.path === arm.path && merged.releaseDate === x64.releaseDate
    );
    let threw = false;
    try {
        mergeManifests([arm, { ...x64, version: '1.2.4' }]);
    } catch {
        threw = true;
    }
    ok('feed: different versions never merge', threw);
    const back = Bun.YAML.parse(manifestToYaml(merged)) as typeof merged;
    ok(
        'feed: YAML round trip keeps strings (the date) and numbers',
        typeof back.releaseDate === 'string' && back.files[1].size === 2 && back.files[0].url === arm.files[0].url
    );
    ok(
        'feed: manifest names',
        isManifestName('latest.yml') && isManifestName('latest-mac.yml') && !isManifestName('x.yml')
    );
    const dir = mkdtempSync(join(tmpdir(), 'rpf-feed-'));
    writeFileSync(join(dir, 'A.exe'), 'signed');
    const hash = new Bun.CryptoHasher('sha512').update('signed').digest('base64');
    ok(
        'feed: verify accepts matching files',
        !verifyManifest({ version: '1', files: [{ url: 'A.exe', sha512: hash, size: 6 }] }, dir).length
    );
    ok(
        'feed: verify catches a file changed after hashing',
        verifyManifest({ version: '1', files: [{ url: 'A.exe', sha512: 'old', size: 6 }] }, dir).length === 1
    );
    rmSync(dir, { recursive: true, force: true });
}

// ---- pages
ok('pages: HTML escaped', esc('<a href="x">&') === '&#60;a href=&#34;x&#34;&#62;&#38;');
ok(
    'pages: crash page carries its buttons',
    decodeURIComponent(errorPage('r', 'o')).includes('forgeDesktop.openLogs()')
);
{
    const html = decodeURIComponent(loadingPage('Starting Forge…', 'Attempt <2>'));
    ok(
        'pages: the loading page shows its step and an escaped detail',
        html.includes('>Starting Forge…<') && html.includes('Attempt &#60;2&#62;'),
        html.slice(-300)
    );
    ok(
        'pages: the loader waits 150 ms and honors reduced motion',
        html.includes('.15s forwards') && html.includes('prefers-reduced-motion:reduce')
    );
    ok('pages: no detail line without a detail', !decodeURIComponent(loadingPage('x')).includes('class="d"'));
}

ok(
    'title: the tab prefix becomes the app name',
    windowTitle('rpf forge · link-proj') === 'React Portal Forge · link-proj'
);
ok(
    'title: a bare page title',
    windowTitle('rpf forge') === 'React Portal Forge' && windowTitle('Forge') === 'React Portal Forge'
);

{
    const w = getWindowTitleBarOptions(true, 'win32') as any;
    ok(
        'chrome (windows): hidden title bar, transparent 40 px overlay, light symbols on dark',
        w.titleBarStyle === 'hidden' &&
            w.titleBarOverlay.color === '#01000000' &&
            w.titleBarOverlay.height === 40 &&
            w.titleBarOverlay.symbolColor === '#f8fafc'
    );
    ok(
        'chrome (light): dark symbols',
        (getWindowTitleBarOptions(false, 'linux') as any).titleBarOverlay.symbolColor === '#1f2937'
    );
    const m = getWindowTitleBarOptions(false, 'darwin') as any;
    ok(
        'chrome (macOS): hiddenInset, traffic lights centered in the 52 px bar',
        m.titleBarStyle === 'hiddenInset' &&
            m.trafficLightPosition.x === 16 &&
            m.trafficLightPosition.y === 19 &&
            !m.titleBarOverlay
    );
    ok('chrome (macOS): buttons follow the zoom', macosWindowButtonPosition(1.2).y === Math.round((52 * 1.2) / 2 - 7));
    ok(
        'chrome: background black / white',
        getInitialWindowBackgroundColor(true) === '#000000' && getInitialWindowBackgroundColor(false) === '#ffffff'
    );
    ok(
        'chrome: themes from the page checked',
        isDesktopTheme('system') && !isDesktopTheme('blue') && !isDesktopTheme(1)
    );
}

// ---- identities (identity.ts): the dev copy shares nothing with the official app
{
    const rel = IDENTITIES.release;
    const dev = IDENTITIES.dev;
    ok(
        'identity: the official app is unchanged',
        rel.productName === 'React Portal Forge' &&
            rel.appId === 'com.turboforge.rpf' &&
            rel.executableName === 'react-portal-forge' &&
            rel.scheme === 'rpforge' &&
            rel.homeDirName === '.rpforge' &&
            rel.updates &&
            rel.badge === ''
    );
    ok(
        'identity: the dev copy has its own name, id, executable, scheme and home, and no updates',
        dev.productName === 'React Portal Forge Dev' &&
            dev.appId === 'com.turboforge.rpf.dev' &&
            dev.executableName === 'rpforge-dev' &&
            !dev.executableName.startsWith(rel.executableName) &&
            dev.scheme === 'rpforge-dev' &&
            dev.homeDirName === '.rpforge-dev' &&
            !dev.updates &&
            dev.badge === 'DEV'
    );
    ok(
        'identity: packaged builds read their package.json (none = official)',
        resolveIdentity({ packaged: true, packageField: 'dev', env: {} }).kind === 'dev' &&
            resolveIdentity({ packaged: true, packageField: undefined, env: {} }).kind === 'release' &&
            resolveIdentity({ packaged: true, packageField: 'bogus', env: {} }).kind === 'release'
    );
    ok(
        "identity: the environment can't change a packaged build",
        resolveIdentity({ packaged: true, packageField: 'release', env: { FORGE_DESKTOP_IDENTITY: 'dev' } }).kind ===
            'release'
    );
    ok(
        'identity: unpackaged runs are the dev copy unless FORGE_DESKTOP_IDENTITY says otherwise',
        resolveIdentity({ packaged: false, env: {} }).kind === 'dev' &&
            resolveIdentity({ packaged: false, env: { FORGE_DESKTOP_IDENTITY: 'Release' } }).kind === 'release'
    );
    const user = process.platform === 'win32' ? 'C:\\Users\\me' : '/home/me';
    ok(
        'identity: homes (~/.rpforge-dev for dev, RPFORGE_HOME wins)',
        identityHome(dev, {}, user) === join(user, '.rpforge-dev') &&
            identityHome(rel, {}, user) === join(user, '.rpforge') &&
            identityHome(dev, { RPFORGE_HOME: join(user, 'x') }, user) === join(user, 'x')
    );
    ok(
        'identity: local builds default to dev, CI to the official app',
        buildIdentityKind({ env: {} }) === 'dev' &&
            buildIdentityKind({ env: { CI: 'true' } }) === 'release' &&
            buildIdentityKind({ env: { CI: 'false' } }) === 'dev'
    );
    ok(
        'identity: explicit flags win over CI',
        buildIdentityKind({ identity: 'dev', env: { CI: 'true' } }) === 'dev' &&
            buildIdentityKind({ releaseIdentity: true, env: {} }) === 'release' &&
            buildIdentityKind({ testIdentity: true, env: {} }) === 'test'
    );
    let conflict = '';
    try {
        buildIdentityKind({ identity: 'dev', releaseIdentity: true, env: {} });
    } catch (e) {
        conflict = (e as Error).message;
    }
    ok('identity: conflicting flags are refused', /Conflicting/.test(conflict), conflict);
    let unknown = '';
    try {
        buildIdentityKind({ identity: 'prod', env: {} });
    } catch (e) {
        unknown = (e as Error).message;
    }
    ok('identity: unknown names are refused', /Unknown/.test(unknown), unknown);
    ok(
        'identity: the badge is CSS only, its text sanitized',
        badgeCss('DEV').includes('content:"DEV"') &&
            badgeCss('DEV').includes('pointer-events:none') &&
            !badgeCss('a"}body{x').includes('"}')
    );

    const devCfg = createBuildConfig('win', 'nsis', '0.1.0', false, 'x64', 'sidecar', DEV_IDENTITY) as any;
    ok(
        'config (dev identity): its own id, name, artifacts and scheme',
        devCfg.appId === 'com.turboforge.rpf.dev' &&
            devCfg.productName === 'React Portal Forge Dev' &&
            devCfg.artifactName.startsWith('React-Portal-Forge-Dev-') &&
            devCfg.protocols[0].schemes.join() === 'rpforge-dev'
    );
    ok('config (dev identity): no update feed at all', devCfg.publish === null);
    ok(
        'config (release / test): the official scheme',
        (createBuildConfig('win', 'nsis', '0.1.0', false, 'x64', 'sidecar', RELEASE_IDENTITY) as any).protocols[0]
            .schemes[0] === 'rpforge'
    );
    const nshDev = installerInclude('!macro customUnInstall\n!macroend\n', DEV_IDENTITY);
    ok(
        "installer include: the dev copy's uninstaller cleans up rpforge-dev only",
        nshDev.includes('!define FORGE_SCHEME "rpforge-dev"') &&
            nshDev.indexOf('FORGE_SCHEME') < nshDev.indexOf('customUnInstall')
    );
    ok(
        'installer include: the official scheme for the release',
        installerInclude('', RELEASE_IDENTITY).includes('!define FORGE_SCHEME "rpforge"')
    );
    ok(
        "installer include: each copy runs the old uninstaller from its own updater folder (app-update.yml's)",
        installerInclude('', RELEASE_IDENTITY).includes('!define FORGE_UPDATER_DIR "react-portal-forge-updater"') &&
            installerInclude('', TEST_IDENTITY).includes(
                '!define FORGE_UPDATER_DIR "react-portal-forge-test-updater"'
            ) &&
            updaterCacheDirName(DEV_IDENTITY) === 'rpforge-dev-updater'
    );

    ok(
        'check-identity: artifact owners (longest stem wins)',
        artifactOwner('React-Portal-Forge-1.0.0-x64.exe') === 'release' &&
            artifactOwner('React-Portal-Forge-Dev-1.0.0-x64.exe') === 'dev' &&
            artifactOwner('React-Portal-Forge-Test-1.0.0-x64.exe') === 'test' &&
            artifactOwner('latest.yml') === null
    );
    const relRecord = { kind: 'release', productName: rel.productName, appId: rel.appId, scheme: rel.scheme };
    ok(
        'check-identity: an official build passes',
        identityProblems(relRecord, ['React-Portal-Forge-1.0.0-x64.exe', 'latest.yml'], 'release').length === 0
    );
    ok(
        'check-identity: a dev build fails the release check',
        identityProblems(
            { kind: 'dev', productName: dev.productName, appId: dev.appId, scheme: dev.scheme },
            ['React-Portal-Forge-Dev-1.0.0-x64.exe'],
            'release'
        ).length >= 2
    );
    ok(
        "check-identity: another copy's artifact beside a release fails",
        identityProblems(
            relRecord,
            ['React-Portal-Forge-1.0.0-x64.exe', 'React-Portal-Forge-Dev-1.0.0-x64.exe'],
            'release'
        ).length === 1
    );
    ok('check-identity: no record fails', identityProblems(null, [], 'release').length === 1);

    const off = {
        hasFeed: true,
        installed: true,
        turnedOffByEnv: false,
        platform: 'win32' as const,
        debPackage: false,
    };
    ok('updates: the official installed app may update', whyUpdatesAreOff(off) === null);
    ok(
        'updates: the dev copy never does, even with a (mock) feed',
        /never updates itself/.test(whyUpdatesAreOff({ ...off, identityWithoutUpdates: dev.productName }) || '')
    );

    const devLink = `rpforge-dev://open?dir=${encodeURIComponent(abs)}`;
    ok(
        'links: the dev copy answers rpforge-dev:// only',
        parseDeepLink(devLink, 'rpforge-dev')?.kind === 'open' &&
            parseDeepLink(`rpforge://open?dir=${encodeURIComponent(abs)}`, 'rpforge-dev') === null
    );
    ok("links: the official app ignores the dev copy's links", parseDeepLink(devLink) === null);
    ok(
        'links: argv lookup by scheme',
        findDeepLinkArg(['app.exe', devLink], 'rpforge-dev') === devLink &&
            findDeepLinkArg(['app.exe', devLink]) === undefined
    );
    const q = new DeepLinkQueue('rpforge-dev');
    ok('links: a dev queue refuses official links', !q.push('rpforge://focus') && q.push('rpforge-dev://focus'));
    ok(
        'window title: the copy names itself',
        windowTitle('rpf forge · p', 'React Portal Forge Dev') === 'React Portal Forge Dev · p' &&
            windowTitle('Forge', 'React Portal Forge Dev') === 'React Portal Forge Dev'
    );
}

rmSync(TMP, { recursive: true, force: true, maxRetries: 5 });
console.log(failures ? `\n${failures} failed` : '\nall passed');
process.exit(failures ? 1 : 0);
