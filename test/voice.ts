/**
 * Voice input's packaging, no network: the engine's pins, where each layout puts it, the native files a build must
 * carry (checked against this machine's install, so CI's Windows and macOS runners each check their own), the
 * electron-builder settings, and the license notices.
 *
 *   bun run test/voice.ts
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { resolveLayout } from '#src/environment.ts';
import {
    createBuildConfig,
    NATIVE_UNPACK_GLOB,
    NOTICES_FILE,
    validateVoiceNatives,
    VOICE_PACKAGES,
    VOICE_UNPACK_GLOB,
    voiceDependencies,
    voiceNativeFiles,
} from '../scripts/build-desktop-artifact.ts';
import { expectedNotices, NOTICES_PATH } from '../scripts/third-party-notices.ts';

let failures = 0;
/** One assertion line. */
function ok(label: string, cond: unknown, detail?: unknown): void {
    if (!cond) failures++;
    console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : '  ' + JSON.stringify(detail)}`);
}

const ROOT = join(import.meta.dirname, '..');
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));

// ---- dependencies
for (const name of VOICE_PACKAGES)
    ok(
        `${name} is pinned to one version`,
        /^\d+\.\d+\.\d+$/.test(pkg.dependencies[name] ?? ''),
        pkg.dependencies[name]
    );
ok('Windows x64 ships the engine', Object.keys(voiceDependencies('win', 'x64')).join() === VOICE_PACKAGES.join());
ok('macOS arm64 ships the engine', Object.keys(voiceDependencies('mac', 'arm64')).join() === VOICE_PACKAGES.join());
ok(
    'other targets install none of it',
    !Object.keys({ ...voiceDependencies('linux', 'x64'), ...voiceDependencies('mac', 'x64') }).length
);

// ---- this machine's install has the files the build checks for
{
    const platform = process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'mac' : 'linux';
    const files = voiceNativeFiles(platform, process.arch === 'arm64' ? 'arm64' : 'x64');
    // pnpm keeps a package's own dependencies beside its real folder.
    const engine = dirname(realpathSync(join(ROOT, 'node_modules', 'transcribe-cpp')));
    const koffi = dirname(realpathSync(join(ROOT, 'node_modules', 'koffi')));
    const missing = files.filter(
        (f) => ![engine, koffi].some((dir) => existsSync(join(dir, f.replace(/^node_modules\//, ''))))
    );
    ok(`the installed engine has its ${files.length} native files`, missing.length === 0, missing);
}

// ---- the build's own check
{
    const dir = mkdtempSync(join(tmpdir(), 'rpf-desktop-voice-'));
    const files = voiceNativeFiles('win', 'x64');
    for (const f of files) {
        mkdirSync(dirname(join(dir, f)), { recursive: true });
        writeFileSync(join(dir, f), '');
    }
    let problem = '';
    try {
        validateVoiceNatives(dir, 'win', 'x64');
    } catch (e) {
        problem = (e as Error).message;
    }
    ok('a build with every native file passes', problem === '', problem);
    rmSync(join(dir, files[0]!));
    try {
        validateVoiceNatives(dir, 'win', 'x64');
    } catch (e) {
        problem = (e as Error).message;
    }
    ok('a build missing one fails and names it', problem.includes('transcribe.dll'), problem);
    rmSync(dir, { recursive: true, force: true });
}

// ---- the config
{
    const win = createBuildConfig('win', 'nsis', '0.1.0', false, 'x64') as any;
    ok(
        'Windows: libraries and add-ons are unpacked',
        /\.dll/.test(NATIVE_UNPACK_GLOB) && /\.node/.test(NATIVE_UNPACK_GLOB)
    );
    ok('Windows: libraries are signed', win.win.signExts.includes('.dll') && win.win.signExts.includes('.node'));
    ok('Windows: the notices ship', win.extraResources.includes(NOTICES_FILE));
    const mac = createBuildConfig('mac', 'dmg', '0.1.0', false, 'arm64') as any;
    ok('macOS: the engine libraries are unpacked', mac.asarUnpack.includes(VOICE_UNPACK_GLOB));
    ok('macOS: the notices ship', mac.extraResources.includes(NOTICES_FILE));
    const entitlements = readFileSync(join(ROOT, mac.mac.entitlements), 'utf8');
    ok('macOS: the app may use the microphone', entitlements.includes('com.apple.security.device.audio-input'));
}

// ---- where the server finds it
{
    const base = { arch: 'x64', devDir: join('C:\\repo', 'rpf-desktop', 'dist-electron') };
    const win = resolveLayout({
        ...base,
        packaged: true,
        platform: 'win32',
        resourcesPath: 'C:\\App\\resources',
        appPath: 'C:\\App\\resources\\app.asar',
    });
    ok('layout (Windows): the engine is in the sidecar', win.speechRuntime === dirname(win.nodeModules));
    const mac = resolveLayout({
        ...base,
        packaged: true,
        platform: 'darwin',
        resourcesPath: '/A.app/Contents/Resources',
        appPath: '/A.app/Contents/Resources/app.asar',
    });
    ok('layout (macOS): the engine is in app.asar', mac.speechRuntime === '/A.app/Contents/Resources/app.asar');
    const dev = resolveLayout({ ...base, packaged: false, platform: 'win32', resourcesPath: '', appPath: '' });
    ok("layout (dev): this package's own dependencies", dev.speechRuntime.endsWith('rpf-desktop'), dev.speechRuntime);
}

// ---- notices
ok(
    'THIRD_PARTY_NOTICES.txt matches the installed packages (pnpm notices)',
    readFileSync(NOTICES_PATH, 'utf8').replace(/\r\n/g, '\n') === expectedNotices()
);

console.log(failures ? `\n${failures} FAILED` : '\nall voice packaging checks passed');
process.exit(failures ? 1 : 0);
