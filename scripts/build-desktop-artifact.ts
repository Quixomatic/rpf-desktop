/**
 * Builds the desktop app's installers with electron-builder (.plans/forge-desktop.md §4.5, §4.8, D3), after the
 * reference app's scripts/build-desktop-artifact.ts:
 *
 * 1. builds rpf (which builds forge-app and dev-host) and this package's main process, unless --skip-build;
 * 2. stages the app in a temp folder: package.json (with the electron-builder config), dist-electron, resources;
 * 3. stages the bundled rpf (its dist, skills, examples, assets and production node_modules, installed from rpf's own
 *    lockfile for the target OS/CPU):
 *    - Windows: packed into a sidecar `rpf.asar` with native code (.node/.dll/.exe) in `rpf.asar.unpacked`, shipped
 *      as an extra resource (NSIS installs one archive much faster than thousands of loose files);
 *    - macOS / Linux: inside the app at `rpf/`, its packages merged into the app's dependencies (electron-builder
 *      packs them into app.asar and its smart unpack moves native code out);
 *    both with voice input's engine (transcribe-cpp and koffi, this package's dependencies; Windows x64 and macOS arm64
 *    only), its native libraries unpacked the same way;
 *    the Agent SDK's bundled Claude Code builds (`@anthropic-ai/claude-agent-sdk-*`) are left out: the app runs the
 *    user's `claude`;
 * 4. runs electron-builder (`--publish never`), checks the Windows payload, copies the artifacts out and prints a size
 *    report.
 *
 *   bun run dist                                   this OS's installer (Windows: NSIS .exe; macOS: DMG + zip)
 *   bun run scripts/build-desktop-artifact.ts --platform win --arch x64 --target nsis|dir
 *       [--skip-build] [--keep-stage] [--output-dir <dir>] [--version <x.y.z>] [--signed] [--layout sidecar|merged]
 *       [--identity release|dev|test] [--release-identity] [--test-identity]
 *
 * --layout merged stages the macOS/Linux layout on Windows (a `dir` build checks it without a Mac). Signing (D4) is
 * used only with --signed and the CI's credentials: on Windows, Azure Artifact Signing (AZURE_SIGNING_* variables, an
 * Azure CLI login) signs the sidecar's native files here and the app and installer through electron-builder, then
 * every code file is checked; on macOS, Developer ID (CSC_LINK) and notarization (APPLE_API_KEY*). electron-builder
 * writes latest*.yml and the blockmap after it signs the installer, so the feed's hashes are the signed file's. This
 * script never publishes.
 *
 * The identity (src/identity.ts) decides what the build installs as. Local builds default to the dev copy ("React Portal
 * Forge Dev", app id com.turboforge.rpf.dev, scheme rpforge-dev://, rpf home ~/.rpforge-dev, no update feed); CI builds
 * (CI set) default to the official app. --identity / --release-identity / --test-identity choose explicitly. A signed
 * build must be the official identity, and the release workflow checks the result with scripts/check-identity.ts
 * (the build writes build-identity.json beside the artifacts).
 *
 * --test-identity builds a side-by-side copy ("React Portal Forge Test", app id com.turboforge.rpf.test, its own
 * executable, install folder, uninstall entry and updater cache): installing, updating and uninstalling it never
 * touches an installed React Portal Forge (the installer closes running copies of its own executable, and replaces the
 * install registered under its app id). The updater tests use it. The dev copy is side by side the same way, and has
 * its own scheme, rpf home and Electron profile as well.
 */
import { createPackageWithOptions, getRawHeader, statFile } from '@electron/asar';
import { spawnSync } from 'node:child_process';
import {
    cpSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
    writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { APP_IDENTITY, WINDOWS_PUBLISHER_NAMES } from '#src/config.ts';
import { buildIdentityKind, IDENTITIES, IDENTITY_PACKAGE_FIELD, type DesktopIdentity } from '#src/identity.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
/**
 * The folder of a workspace-linked (or installed) package.
 * @param name the package name
 * @returns its folder
 */
function pkgDir(name: string): string {
    return dirname(fileURLToPath(import.meta.resolve(`${name}/package.json`)));
}
/** The rpf CLI and the Forge add-on the app runs (workspace siblings: rpf-cli, rpf-forge). */
const RPF = pkgDir('@quixomatic/rpf');
const FORGE = pkgDir('@quixomatic/rpf-forge');

export type Platform = 'win' | 'mac' | 'linux';
export type Arch = 'x64' | 'arm64';

/** The record of the last build's identity, written beside the artifacts. */
export const BUILD_IDENTITY_FILE = 'build-identity.json';

/** The sidecar archive's name in resources/ (Windows). */
export const RPF_SIDECAR = 'rpf.asar';
/** Native code that needs a real path: unpacked next to the archive (the reference app's Windows glob). */
export const NATIVE_UNPACK_GLOB = '{**/*.node,**/*.dll,**/*.exe,**/*.so,**/*.so.*,**/*.dylib}';
/** Left out of every package: the SDK's bundled Claude Code builds, source maps, CommonJS type files. */
export const FILE_EXCLUSIONS = [
    // The installed Claude CLI is used; the SDK's optional bundled executables are left out, its JavaScript stays.
    '!**/node_modules/@anthropic-ai/claude-agent-sdk-*/**/*',
    '!**/*.map',
    '!**/*.d.cts',
    // Debug symbols of the terminal addon: not needed to run, 10 MB.
    '!**/*.pdb',
    '!prod-resources',
    '!prod-resources/**/*',
] as const;
/** The same exclusions as globs for the sidecar archive (no `!`), plus npm's .bin shims (links asar can't hold). */
export const SIDECAR_IGNORE_GLOBS = [
    '**/node_modules/@anthropic-ai/claude-agent-sdk-*',
    '**/node_modules/@anthropic-ai/claude-agent-sdk-*/**',
    '**/node_modules/.bin',
    '**/node_modules/.bin/**',
    '**/*.map',
    '**/*.d.cts',
    '**/*.pdb',
    'bun.lock',
] as const;
/** The packages of voice input's engine: this package's runtime dependencies, pinned exactly. */
export const VOICE_PACKAGES = ['transcribe-cpp', 'koffi'] as const;
/** The merged layout's explicit unpack: libraries koffi opens by real path (smart unpack takes only add-ons). */
export const VOICE_UNPACK_GLOB = '**/node_modules/@transcribe-cpp/**/*.dylib';
/** The licenses of what voice input adds to the app, shipped in resources/ (scripts/third-party-notices.ts). */
export const NOTICES_FILE = 'THIRD_PARTY_NOTICES.txt';

/**
 * The native files voice input needs on a real path, relative to the unpacked folder (`rpf.asar.unpacked` on Windows,
 * `app.asar.unpacked` on macOS). Empty for a target without voice input (Linux, Intel Macs, Windows on Arm).
 * @param platform the target OS
 * @param arch the target CPU
 */
export function voiceNativeFiles(platform: Platform, arch: Arch): string[] {
    if (platform === 'win' && arch === 'x64')
        return [
            ...['transcribe', 'ggml', 'ggml-base', 'ggml-cpu-x64', 'ggml-cpu-haswell', 'ggml-vulkan'].map(
                (name) => `node_modules/@transcribe-cpp/win32-x64-cpu-vulkan/${name}.dll`
            ),
            'node_modules/@koromix/koffi-win32-x64/win32_x64/koffi.node',
        ];
    if (platform === 'mac' && arch === 'arm64')
        return [
            ...['transcribe', 'ggml', 'ggml-base', 'ggml-metal'].map(
                (name) => `node_modules/@transcribe-cpp/darwin-arm64-metal/lib${name}.dylib`
            ),
            'node_modules/@koromix/koffi-darwin-arm64/darwin_arm64/koffi.node',
        ];
    return [];
}

/**
 * Voice input's packages to install for a target, at the versions this package pins (none without voice input).
 * @param platform the target OS
 * @param arch the target CPU
 */
export function voiceDependencies(platform: Platform, arch: Arch): Record<string, string> {
    if (!voiceNativeFiles(platform, arch).length) return {};
    const pinned = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).dependencies;
    return Object.fromEntries(VOICE_PACKAGES.map((name) => [name, pinned[name]]));
}

/**
 * Fails the build when a native file of voice input isn't beside the archive.
 * @param unpacked the archive's unpacked folder
 * @param platform the target OS
 * @param arch the target CPU
 * @throws naming the missing files
 */
export function validateVoiceNatives(unpacked: string, platform: Platform, arch: Arch): void {
    const missing = voiceNativeFiles(platform, arch).filter((f) => !existsSync(join(unpacked, ...f.split('/'))));
    if (missing.length) throw new Error(`Voice input's native files aren't unpacked: ${missing.join(', ')}`);
}

/** The reference app's ceiling on loose files in the Windows payload (NSIS speed). */
export const WINDOWS_PAYLOAD_FILE_LIMIT = 80;
/** macOS: the other arch's prebuilds aren't needed in a single-arch app (and macOS 27+ warns about them). */
export function macExclusions(arch: Arch): string[] {
    return [`!**/node_modules/**/prebuilds/darwin-${arch === 'arm64' ? 'x64' : 'arm64'}/**/*`];
}

/** What names an installed copy (src/identity.ts). */
export type BuildIdentity = DesktopIdentity;

/** The released app's identity. */
export const RELEASE_IDENTITY: BuildIdentity = IDENTITIES.release;
/** The side-by-side test copy's identity (--test-identity). */
export const TEST_IDENTITY: BuildIdentity = IDENTITIES.test;
/** The local dev copy's identity (the default outside CI). */
export const DEV_IDENTITY: BuildIdentity = IDENTITIES.dev;

/**
 * The artifact name stem (no spaces: GitHub release assets and update feeds).
 * @param identity the build's identity
 */
export const artifactStem = (identity: BuildIdentity) => identity.productName.replace(/\s+/g, '-');

/**
 * The folder electron-updater keeps its downloads in, under %LOCALAPPDATA% (app-update.yml `updaterCacheDirName`):
 * electron-builder names it after the package name, which the staged package.json takes from the executable name.
 * @param identity the build's identity
 * @returns the folder's name, e.g. `react-portal-forge-updater`
 */
export function updaterCacheDirName(identity: BuildIdentity): string {
    const name = identity.executableName.toLowerCase();
    // Executable names are plain already; anything else would make electron-builder sanitize it to another name.
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(name))
        throw new Error(`Not a plain executable name: ${identity.executableName}`);
    return `${name}-updater`;
}

/**
 * The NSIS include for a build: our installer.nsh with the identity's scheme defined first, so the uninstaller cleans up
 * only this copy's deep-link registration (the dev copy's `rpforge-dev`, never the official app's `rpforge`), and its
 * updater folder, where an update runs the previous version's uninstaller.
 * @param source installer.nsh's text
 * @param identity the build's identity
 * @returns the staged include's text
 */
export function installerInclude(source: string, identity: BuildIdentity): string {
    if (!/^[a-z][a-z0-9+.-]*$/.test(identity.scheme)) throw new Error(`Not a URL scheme: ${identity.scheme}`);
    // Guarded like the file's own defaults, in case the template includes it more than once in one compile.
    const defines = [
        `!ifndef FORGE_SCHEME\n  !define FORGE_SCHEME "${identity.scheme}"\n!endif`,
        `!ifndef FORGE_UPDATER_DIR\n  !define FORGE_UPDATER_DIR "${updaterCacheDirName(identity)}"\n!endif`,
    ].join('\n');
    return `; Staged by scripts/build-desktop-artifact.ts for ${identity.productName}.\n${defines}\n\n${source}`;
}

/**
 * The electron-builder configuration (the reference app's createBuildConfig, for Forge's needs).
 * @param platform the target OS
 * @param target the target (nsis, dmg, AppImage, dir)
 * @param version the app version
 * @param signed whether to sign (D4: Azure Artifact Signing on Windows, Developer ID on macOS)
 * @param arch the CPU
 * @param layout where rpf goes: the Windows sidecar, or merged into the app (macOS/Linux)
 * @param identity the product name, app id and executable name (the release's, or the side-by-side test copy's)
 * @returns the `build` object of the staged package.json
 */
export function createBuildConfig(
    platform: Platform,
    target: string,
    version: string,
    signed: boolean,
    arch: Arch,
    layout: 'sidecar' | 'merged' = platform === 'win' ? 'sidecar' : 'merged',
    identity: BuildIdentity = RELEASE_IDENTITY
): Record<string, unknown> {
    const ARTIFACT_STEM = artifactStem(identity);
    const config: Record<string, unknown> = {
        appId: identity.appId,
        productName: identity.productName,
        artifactName: `${ARTIFACT_STEM}-\${version}-\${arch}.\${ext}`,
        copyright: `Copyright © ${new Date().getFullYear()} ${APP_IDENTITY.author}`,
        electronLanguages: ['en-US'],
        // Every switch the fuses tool can name, set on purpose (security audit L7). With runAsNode on they are
        // hygiene and catch damaged files; they don't stop someone who can already start or replace this binary.
        electronFuses: {
            // On: the app runs its server, the server's `rpf mcp` children and the speech worker by running this binary
            // as Node.
            runAsNode: true,
            // The app's main process takes no inspector flags. Node mode ignores this fuse and still takes them.
            enableNodeCliInspectArguments: false,
            // On: the same fuse also covers NODE_EXTRA_CA_CERTS, which networks with a private CA need (shell-env.ts).
            enableNodeOptionsEnvironmentVariable: true,
            // app.asar and rpf.asar must match the hashes electron-builder writes into the binary. Native files unpacked
            // beside them aren't covered (they're signed). Electron has no such check on Linux.
            enableEmbeddedAsarIntegrityValidation: platform !== 'linux',
            // No loose `app` folder in resources is picked up instead of app.asar.
            onlyLoadAppFromAsar: true,
            // The app shows http://127.0.0.1 and data: pages, never file: ones.
            grantFileProtocolExtraPrivileges: false,
            // Off: Forge's cookies last one run and are set again at every start, and turning it on can't be undone.
            enableCookieEncryption: false,
            // Off: it needs a snapshot file this build doesn't have.
            loadBrowserProcessSpecificV8Snapshot: false,
            // Nothing signs an unsigned macOS build after the fuse flip, which voids its ad hoc signature.
            resetAdHocDarwinSignature: platform === 'mac' && !signed,
        },
        // Native modules are N-API prebuilds (node-pty, keyring) or executables (esbuild): nothing to rebuild.
        npmRebuild: false,
        files: [...FILE_EXCLUSIONS, ...(platform === 'mac' ? macExclusions(arch) : [])],
        directories: { buildResources: 'resources', output: 'dist' },
        ...(layout === 'sidecar'
            ? {
                  // Smart unpack off: native packages' JS stays archived; natives (if any) are unpacked by the glob.
                  asar: { smartUnpack: false },
                  asarUnpack: [NATIVE_UNPACK_GLOB],
                  extraResources: [
                      {
                          from: 'prod-resources/rpf',
                          to: '.',
                          filter: [RPF_SIDECAR, `${RPF_SIDECAR}.unpacked/**/*`],
                      },
                      NOTICES_FILE,
                  ],
              }
            : { asarUnpack: [VOICE_UNPACK_GLOB], extraResources: [NOTICES_FILE] }),
        protocols: [{ name: identity.productName, schemes: [identity.scheme] }],
        // The update feed (D5): the public releases-only repo. Writes app-update.yml and latest*.yml; never uploads
        // from here (--publish never). The dev copy has none (null, so electron-builder doesn't guess one from a
        // repository either): no app-update.yml, no latest*.yml, nothing it could update from.
        publish: !identity.updates
            ? null
            : [
                  {
                      provider: 'github',
                      owner: APP_IDENTITY.releases.owner,
                      repo: APP_IDENTITY.releases.repo,
                      releaseType: 'release',
                      // A signed Windows build: electron-updater installs an update only when the new installer's Authenticode
                      // signer is one of these (app-update.yml `publisherName`). Every name the app is or will be signed by is
                      // listed from the first release, so moving to the next identity doesn't break installed copies. Unsigned
                      // builds list none (verification is skipped).
                      ...(signed && platform === 'win' ? { publisherName: [...WINDOWS_PUBLISHER_NAMES] } : {}),
                  },
              ],
    };
    if (platform === 'mac') {
        config.mac = {
            target: target === 'dmg' ? ['dmg', 'zip'] : [target],
            // electron-builder makes the .icns from the 1024 px PNG.
            icon: 'icon.png',
            category: 'public.app-category.developer-tools',
            hardenedRuntime: true,
            // electron-builder's defaults plus the microphone, which the hardened runtime otherwise refuses.
            entitlements: 'resources/entitlements.mac.plist',
            entitlementsInherit: 'resources/entitlements.mac.plist',
            extendInfo: {
                NSLocalNetworkUsageDescription:
                    'React Portal Forge connects to dev servers and devices on your local network for previews and commands you run.',
                NSAppleEventsUsageDescription:
                    'Commands you run in React Portal Forge terminals and agents may control other apps.',
                NSCameraUsageDescription:
                    'Commands you run in React Portal Forge terminals and agents may use the camera.',
                NSMicrophoneUsageDescription:
                    'Voice input turns what you say into text on this Mac. Commands you run in terminals and agents may also use the microphone.',
            },
            // D4: Developer ID signing + notarization in CI (certificate and API key from secrets); unsigned builds turn
            // certificate discovery off through the environment instead (see main()).
            ...(signed ? { notarize: true } : {}),
        };
        if (target === 'dmg')
            config.dmg = {
                // Finder caches DMG window settings by volume name; each version gets its own.
                title: `${identity.productName} ${version} Installer`,
                window: { width: 640, height: 432 },
                contents: [
                    { x: 166, y: 214, type: 'file' },
                    { x: 474, y: 214, type: 'link', path: '/Applications' },
                ],
                iconSize: 120,
                iconTextSize: 12,
            };
    }
    if (platform === 'linux') {
        // The static AppImage runtime (pinned): the default one links libfuse2, which FUSE-3-only distros lack.
        config.toolsets = { appimage: '1.0.3' };
        config.linux = {
            target: target === 'AppImage' ? ['AppImage', 'deb'] : [target],
            executableName: identity.executableName,
            icon: 'icon.png',
            category: 'Development',
            synopsis: APP_IDENTITY.description,
            maintainer: `${APP_IDENTITY.author} <support@turboforge.dev>`,
            desktop: { entry: { StartupWMClass: identity.productName } },
        };
        // A version in the AppImage file name stops electron-updater from swapping the file in place, so it has none.
        config.appImage = { artifactName: `${ARTIFACT_STEM}-\${arch}.\${ext}` };
        // Electron's runtime libraries. Newer Debian/Ubuntu renamed several for 64-bit time_t (the t64 names); the
        // old names stay as alternatives for older releases.
        config.deb = {
            depends: [
                'libasound2t64 | libasound2',
                'libatspi2.0-0t64 | libatspi2.0-0',
                'libgbm1',
                'libgtk-3-0t64 | libgtk-3-0',
                'libnotify4',
                'libnss3',
                'libsecret-1-0',
                'libuuid1',
                'libxss1',
                'libxtst6',
                'xdg-utils',
            ],
        };
    }
    if (platform === 'win') {
        config.nsis = {
            // Per-user, no UAC (electron-builder's one-click default: %LOCALAPPDATA%\Programs\<name>).
            oneClick: true,
            perMachine: false,
            differentialPackage: true,
            include: 'resources/installer.nsh',
        };
        const win: Record<string, unknown> = {
            target: [target],
            icon: 'icon.ico',
            // Smart App Control checks unpacked native libraries on their own: sign them too.
            signExts: ['.node', '.dll'],
            // Resource editing sets the exe's icon and version info even when signing is off.
            signAndEditExecutable: true,
        };
        if (signed) {
            // D4: Azure Artifact Signing (the ChannelGuide setup), values from the CI's secrets.
            win.azureSignOptions = {
                endpoint: process.env.AZURE_SIGNING_ENDPOINT,
                codeSigningAccountName: process.env.AZURE_SIGNING_ACCOUNT,
                certificateProfileName: process.env.AZURE_SIGNING_PROFILE,
                // The identity this build is signed by (one of WINDOWS_PUBLISHER_NAMES); the update check accepts them all.
                publisherName: process.env.AZURE_SIGNING_PUBLISHER,
            };
            // A signing failure stops the build instead of shipping an unsigned file.
            config.forceCodeSigning = true;
        }
        config.win = win;
    }
    return config;
}

/**
 * Runs a command, streaming its output; exits the script when it fails.
 * @param cmd the executable
 * @param args its arguments
 * @param cwd where
 * @param env its environment (default: this process's)
 */
function run(cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env): void {
    console.log(`[desktop-artifact] ${cmd} ${args.join(' ')}  (in ${cwd})`);
    const r = spawnSync(cmd, args, {
        cwd,
        env,
        stdio: 'inherit',
        shell: process.platform === 'win32' && !cmd.endsWith('.exe'),
    });
    if (r.status !== 0) {
        console.error(`[desktop-artifact] failed: ${cmd} ${args.join(' ')} (exit ${r.status ?? r.signal})`);
        process.exit(1);
    }
}

/** Extensions of the Windows files that carry an Authenticode signature (code, not data). */
const WINDOWS_SIGNABLE = ['.exe', '.dll', '.node'];

/**
 * Every Windows code file under a folder (exe, dll and node add-ons).
 * @param dir the folder (missing: none)
 * @returns absolute paths
 */
function windowsCodeFiles(dir: string): string[] {
    if (!existsSync(dir)) return [];
    const out: string[] = [];
    for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) out.push(...windowsCodeFiles(p));
        else if (WINDOWS_SIGNABLE.some((ext) => e.name.toLowerCase().endsWith(ext))) out.push(p);
    }
    return out;
}

/**
 * Signs files with Azure Artifact Signing, or checks their signatures, through scripts/sign-windows.ps1 (Windows only;
 * the account comes from AZURE_SIGNING_* in the environment, credentials from the Azure CLI login in CI).
 * @param mode `sign` (files a vendor already signed keep that signature) or `verify` (fails the build unless every
 *     file is validly signed and timestamped, ours by `publisher`)
 * @param files absolute paths
 * @param listDir where to write the path list the script reads
 * @param publisher verify: the expected signer of the files this build signed
 */
function signWindowsFiles(mode: 'sign' | 'verify', files: string[], listDir: string, publisher = ''): void {
    if (!files.length) return;
    const list = join(listDir, `sign-${mode}-${Date.now()}.txt`);
    writeFileSync(list, files.join('\n') + '\n');
    // pwsh where it exists (CI runners), else Windows PowerShell; both run the TrustedSigning module.
    const ps = spawnSync('pwsh.exe', ['-NoProfile', '-Command', 'exit 0']).status === 0 ? 'pwsh.exe' : 'powershell.exe';
    const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File'];
    args.push(join(ROOT, 'scripts', 'sign-windows.ps1'), '-Mode', mode, '-ListFile', list);
    if (publisher) args.push('-Publisher', publisher);
    run(ps, args, ROOT);
    rmSync(list, { force: true });
}

/**
 * Copies rpf's package (what npm publishes, minus the npm self-update helper: the app updates itself) into a folder.
 * @param to the destination
 * @param voice voice input's packages for the target
 */
function copyRpfPackage(to: string, voice: Record<string, string>): void {
    mkdirSync(to, { recursive: true });
    for (const name of ['dist', 'skills', 'examples', 'assets', 'package.json', 'LICENSE', 'README.md'])
        if (existsSync(join(RPF, name)))
            cpSync(join(RPF, name), join(to, name), {
                recursive: true,
                filter: (src) => !src.endsWith('.map') && !src.endsWith(`${sep}update-helper.mjs`),
            });
    // What gets installed: rpf's runtime dependencies plus the Forge add-on's (its native PTY, the Agent SDK) and voice
    // input's engine, which is this app's own dependency (npm rpf-forge doesn't have it). The workspace's devDependencies (workspace:* links) are build-time only.
    const pkg = JSON.parse(readFileSync(join(to, 'package.json'), 'utf8'));
    pkg.dependencies = { ...pkg.dependencies, ...forgeDependencies(), ...voice };
    delete pkg.devDependencies;
    writeFileSync(join(to, 'package.json'), JSON.stringify(pkg, null, 4) + '\n');
}

/** The Forge add-on's runtime dependencies. */
function forgeDependencies(): Record<string, string> {
    return JSON.parse(readFileSync(join(FORGE, 'package.json'), 'utf8')).dependencies || {};
}

/**
 * Puts the Forge add-on (its published files) where rpf finds it: node_modules/@quixomatic/rpf-forge beside rpf's
 * dependencies, so `rpf forge` resolves it the way a global install does.
 * @param nodeModules the node_modules folder rpf resolves from
 */
function copyForgePackage(nodeModules: string): void {
    const to = join(nodeModules, '@quixomatic', 'rpf-forge');
    mkdirSync(to, { recursive: true });
    for (const name of ['dist', 'package.json', 'LICENSE', 'README.md'])
        if (existsSync(join(FORGE, name)))
            cpSync(join(FORGE, name), join(to, name), { recursive: true, filter: (src) => !src.endsWith('.map') });
}

/**
 * Installs rpf's production dependencies for the target OS/CPU (rpf's own lockfile, so the versions are the ones
 * rpf's tests ran with; lifecycle scripts don't run, as nothing in rpf's tree needs one).
 * @param dir the folder with rpf's package.json and bun.lock
 * @param platform the target OS
 * @param arch the target CPU
 * @param frozen whether the lockfile must match (true when the package.json is rpf's own)
 */
function installProduction(dir: string, platform: Platform, arch: Arch, frozen: boolean): void {
    const os = platform === 'win' ? 'win32' : platform === 'mac' ? 'darwin' : 'linux';
    run(
        'bun',
        [
            'install',
            '--production',
            '--linker=hoisted',
            `--os=${os}`,
            `--cpu=${arch}`,
            '--ignore-scripts',
            ...(frozen ? ['--frozen-lockfile'] : []),
        ],
        dir
    );
}

/**
 * The files an asar archive marks as unpacked.
 * @param dir a header directory node
 * @param base its path
 * @param out the list
 */
function unpackedEntries(dir: any, base = '', out: string[] = []): string[] {
    for (const [name, entry] of Object.entries<any>(dir.files || {})) {
        const p = base ? `${base}/${name}` : name;
        if (entry.files) unpackedEntries(entry, p, out);
        else if (entry.unpacked) out.push(p);
    }
    return out;
}

/**
 * Packs the staged rpf into the Windows sidecar archive, with native code unpacked beside it.
 * @param from the staged rpf folder
 * @param asarPath where the archive goes
 */
async function packSidecar(from: string, asarPath: string): Promise<void> {
    mkdirSync(dirname(asarPath), { recursive: true });
    await createPackageWithOptions(from, asarPath, {
        dot: true,
        unpack: NATIVE_UNPACK_GLOB,
        // glob resolves ignores against the cwd; anchor them at the source.
        globOptions: { cwd: from, ignore: [...SIDECAR_IGNORE_GLOBS] },
    } as any);
    if (!existsSync(`${asarPath}.unpacked`)) throw new Error(`No native files were unpacked next to ${asarPath}`);
}

/**
 * Counts files under a folder.
 * @param dir the folder
 */
function countFiles(dir: string): number {
    let n = 0;
    for (const e of readdirSync(dir, { withFileTypes: true })) n += e.isDirectory() ? countFiles(join(dir, e.name)) : 1;
    return n;
}

/**
 * A folder's size in bytes.
 * @param p a file or folder
 */
function sizeOf(p: string): number {
    const s = statSync(p);
    if (!s.isDirectory()) return s.size;
    let n = 0;
    for (const e of readdirSync(p)) n += sizeOf(join(p, e));
    return n;
}

/** Bytes → "12.3 MB". */
const mb = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MB`;

/**
 * Checks the Windows payload (the reference app's validateWindowsPackagedPayload): the sidecar holds rpf's CLI, every
 * file it marks unpacked exists, the esbuild, terminal and keyring natives are there, and the loose file count stays
 * under the ceiling.
 * @param unpackedDir dist/win-unpacked
 * @returns the unpacked files, for the report
 */
export function validateWindowsPayload(unpackedDir: string, arch: Arch): string[] {
    const resources = join(unpackedDir, 'resources');
    const asarPath = join(resources, RPF_SIDECAR);
    if (!existsSync(asarPath)) throw new Error(`${RPF_SIDECAR} is missing from ${resources}`);
    statFile(asarPath, join('dist', 'cli.mjs'));
    const unpacked = unpackedEntries(getRawHeader(asarPath).header).sort();
    const missing = unpacked.filter((f) => !existsSync(join(resources, `${RPF_SIDECAR}.unpacked`, ...f.split('/'))));
    if (missing.length) throw new Error(`Unpacked native files are missing: ${missing.join(', ')}`);
    validateVoiceNatives(`${asarPath}.unpacked`, 'win', arch);
    if (!existsSync(join(resources, NOTICES_FILE))) throw new Error(`${NOTICES_FILE} is missing from ${resources}`);
    const required = [
        `node_modules/@esbuild/win32-${arch}/esbuild.exe`,
        `node_modules/@lydell/node-pty-win32-${arch}/conpty.node`,
        `node_modules/@napi-rs/keyring-win32-${arch}-msvc/keyring.win32-${arch}-msvc.node`,
    ];
    const absent = required.filter((f) => !unpacked.includes(f));
    if (absent.length) throw new Error(`Native files that must be unpacked aren't: ${absent.join(', ')}`);
    const claude = unpacked.filter((f) => f.includes('claude-agent-sdk-'));
    if (claude.length) throw new Error(`The SDK's bundled Claude Code got in: ${claude.join(', ')}`);
    const files = countFiles(unpackedDir);
    if (files > WINDOWS_PAYLOAD_FILE_LIMIT)
        throw new Error(`The Windows payload has ${files} loose files (limit ${WINDOWS_PAYLOAD_FILE_LIMIT}).`);
    return unpacked;
}

/**
 * The app's resources folder in electron-builder's unpacked output (merged layout).
 * @param dist electron-builder's output folder
 * @returns the folder holding app.asar, or undefined when there is no unpacked output
 */
function mergedResources(dist: string): string | undefined {
    for (const name of readdirSync(dist)) {
        const dir = join(dist, name);
        if (!/^mac(-|$)|-unpacked$/.test(name) || !statSync(dir).isDirectory()) continue;
        const bundle = readdirSync(dir).find((n) => n.endsWith('.app'));
        const resources = bundle ? join(dir, bundle, 'Contents', 'Resources') : join(dir, 'resources');
        if (existsSync(join(resources, 'app.asar'))) return resources;
    }
    return undefined;
}

/** The script. */
async function main(): Promise<void> {
    const { values } = parseArgs({
        options: {
            platform: { type: 'string' },
            arch: { type: 'string' },
            target: { type: 'string' },
            version: { type: 'string' },
            'output-dir': { type: 'string' },
            'skip-build': { type: 'boolean' },
            'keep-stage': { type: 'boolean' },
            signed: { type: 'boolean' },
            layout: { type: 'string' },
            'test-identity': { type: 'boolean' },
            'release-identity': { type: 'boolean' },
            identity: { type: 'string' },
        },
    });
    const host: Platform = process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'mac' : 'linux';
    const platform = (values.platform || host) as Platform;
    const arch = (values.arch || (process.arch === 'arm64' ? 'arm64' : 'x64')) as Arch;
    const target = values.target || (platform === 'win' ? 'nsis' : platform === 'mac' ? 'dmg' : 'AppImage');
    const layout = (values.layout || (platform === 'win' ? 'sidecar' : 'merged')) as 'sidecar' | 'merged';
    const signed = !!values.signed;
    const identity =
        IDENTITIES[
            buildIdentityKind({
                identity: values.identity,
                releaseIdentity: values['release-identity'],
                testIdentity: values['test-identity'],
                env: process.env,
            })
        ];
    // Only the official app is ever signed: a signed dev or test build would pass for a release.
    if (signed && identity.kind !== 'release')
        throw new Error(`--signed builds only the official identity (this build is ${identity.productName}).`);
    const desktopPkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
    const rpfPkg = JSON.parse(readFileSync(join(RPF, 'package.json'), 'utf8'));
    const version = values.version || desktopPkg.version;
    const outputDir = resolve(values['output-dir'] || join(ROOT, 'release'));
    if (!['win', 'mac', 'linux'].includes(platform) || !['x64', 'arm64'].includes(arch))
        throw new Error(`Unsupported platform/arch: ${platform}/${arch}`);
    if (platform !== host && target !== 'dir')
        console.warn(
            `[desktop-artifact] Building ${platform} on ${host}: electron-builder may refuse (CI builds each OS on its own runner).`
        );

    if (!values['skip-build']) {
        run('bun', ['run', 'build'], FORGE);
        run('bun', ['run', 'build'], RPF);
        run('bun', ['run', 'build'], ROOT);
    }
    for (const p of [
        join(RPF, 'dist', 'cli.mjs'),
        join(FORGE, 'dist', 'server.mjs'),
        join(ROOT, 'dist-electron', 'main.cjs'),
    ])
        if (!existsSync(p)) throw new Error(`Missing build output: ${p} (run without --skip-build)`);

    // Everything the build writes (the stage, electron-builder's temp files and tool cache, the installers) stays in
    // this package (gitignored): antivirus flags freshly built executables in %TEMP%, and the repo folder is the one
    // excluded from scanning on the build machine.
    // Not a dot folder: asar's unpack globs are matched against full paths, and `**` skips dot segments.
    const work = join(ROOT, 'stage');
    mkdirSync(join(work, 'tmp'), { recursive: true });
    const stageRoot = mkdtempSync(join(work, `${platform}-${arch}-`));
    const app = join(stageRoot, 'app');
    console.log(
        `[desktop-artifact] Staging in ${stageRoot} (${platform}/${arch}/${target}, ${layout}, ${identity.productName} v${version})`
    );
    mkdirSync(app, { recursive: true });
    cpSync(join(ROOT, 'dist-electron'), join(app, 'dist-electron'), {
        recursive: true,
        filter: (src) => !src.endsWith('.map'),
    });
    cpSync(join(ROOT, 'resources'), join(app, 'resources'), { recursive: true });
    cpSync(join(ROOT, NOTICES_FILE), join(app, NOTICES_FILE));
    writeFileSync(
        join(app, 'resources', 'installer.nsh'),
        installerInclude(readFileSync(join(ROOT, 'resources', 'installer.nsh'), 'utf8'), identity)
    );

    const voice = voiceDependencies(platform, arch);
    let dependencies: Record<string, string> = {};
    if (layout === 'sidecar') {
        const sidecar = join(stageRoot, 'rpf');
        copyRpfPackage(sidecar, voice);
        installProduction(sidecar, platform, arch, false);
        copyForgePackage(join(sidecar, 'node_modules'));
        await packSidecar(sidecar, join(app, 'prod-resources', 'rpf', RPF_SIDECAR));
        // electron-builder signs only the app's own folder and app.asar.unpacked, so the sidecar's native files
        // (esbuild.exe, the terminal and keyring add-ons) are signed here, before they're packaged. Smart App Control
        // checks each one when it loads.
        if (signed && platform === 'win')
            signWindowsFiles(
                'sign',
                windowsCodeFiles(join(app, 'prod-resources', 'rpf', `${RPF_SIDECAR}.unpacked`)),
                join(work, 'tmp')
            );
        console.log(
            `[desktop-artifact] Packed ${RPF_SIDECAR} (${mb(statSync(join(app, 'prod-resources', 'rpf', RPF_SIDECAR)).size)})`
        );
    } else {
        copyRpfPackage(join(app, 'rpf'), voice);
        // The app's package.json is the one installed from: rpf's dependencies, the Forge add-on's and voice input's.
        dependencies = { ...rpfPkg.dependencies, ...forgeDependencies(), ...voice };
    }

    const stagePkg = {
        name: identity.executableName,
        productName: identity.productName,
        version,
        private: true,
        description: APP_IDENTITY.description,
        author: APP_IDENTITY.author,
        license: 'UNLICENSED',
        main: 'dist-electron/main.cjs',
        // For logs and About: which rpf this build bundles.
        rpfVersion: rpfPkg.version,
        // Which copy this is (src/identity.ts resolveIdentity reads it at start).
        [IDENTITY_PACKAGE_FIELD]: identity.kind,
        build: createBuildConfig(platform, target, version, signed, arch, layout, identity),
        dependencies,
        devDependencies: { electron: desktopPkg.devDependencies.electron },
    };
    writeFileSync(join(app, 'package.json'), JSON.stringify(stagePkg, null, 4) + '\n');
    if (layout === 'merged') {
        installProduction(app, platform, arch, false);
        copyForgePackage(join(app, 'node_modules'));
    }

    // The tool cache and temp folder live under this "type": "module" package, so Node would load the CommonJS helper
    // scripts electron-builder downloads there (the macOS icon tool) as ES modules and fail; mark the folder CommonJS.
    writeFileSync(join(work, 'package.json'), '{ "type": "commonjs" }\n');
    // electron-builder reads empty signing variables as "on"; unsigned builds must not discover a certificate.
    const env: NodeJS.ProcessEnv = {
        ...process.env,
        TMP: join(work, 'tmp'),
        TEMP: join(work, 'tmp'),
        TMPDIR: join(work, 'tmp'),
        ELECTRON_BUILDER_CACHE: process.env.ELECTRON_BUILDER_CACHE || join(work, 'cache'),
        // The Electron zip electron-builder downloads (else %LOCALAPPDATA%\electron\Cache) stays here too.
        ELECTRON_CACHE: process.env.ELECTRON_CACHE || join(work, 'cache', 'electron'),
    };
    for (const [k, v] of Object.entries(env)) if (v === '') delete env[k];
    if (platform === 'win') {
        delete env.CSC_LINK;
        delete env.CSC_KEY_PASSWORD;
    }
    if (!signed) {
        env.CSC_IDENTITY_AUTO_DISCOVERY = 'false';
        delete env.CSC_LINK;
        delete env.CSC_KEY_PASSWORD;
        delete env.APPLE_API_KEY;
        delete env.APPLE_API_KEY_ID;
        delete env.APPLE_API_ISSUER;
    }
    const builder = join(
        ROOT,
        'node_modules',
        '.bin',
        process.platform === 'win32' ? 'electron-builder.exe' : 'electron-builder'
    );
    const builderCmd = existsSync(builder) ? builder : join(ROOT, 'node_modules', '.bin', 'electron-builder');
    // Targets named on the command line replace the config's list, so name the companions too: the macOS zip feeds
    // updates (Squirrel.Mac installs from it), the deb goes with the AppImage.
    const cliTargets =
        platform === 'mac' && target === 'dmg'
            ? ['dmg', 'zip']
            : platform === 'linux' && target === 'AppImage'
              ? ['AppImage', 'deb']
              : [target];
    run(
        builderCmd,
        ['--projectDir', app, `--${platform}`, ...cliTargets, `--${arch}`, '--publish', 'never'],
        ROOT,
        env
    );

    const dist = join(app, 'dist');
    const unpackedDir = readdirSync(dist)
        .map((n) => join(dist, n))
        .find((p) => p.endsWith('-unpacked') && statSync(p).isDirectory());
    let unpackedList: string[] = [];
    if (platform === 'win' && unpackedDir && layout === 'sidecar')
        unpackedList = validateWindowsPayload(unpackedDir, arch);
    if (layout === 'merged') {
        // electron-builder's app folder: <os>-unpacked, or mac-<arch> with the .app bundle inside.
        const resources = mergedResources(dist);
        if (resources) validateVoiceNatives(join(resources, 'app.asar.unpacked'), platform, arch);
    }
    // A signed build ships nothing unsigned: every code file of the app (sidecar natives included) and the installer.
    if (signed && platform === 'win') {
        const installers = readdirSync(dist)
            .filter((n) => n.toLowerCase().endsWith('.exe'))
            .map((n) => join(dist, n));
        signWindowsFiles(
            'verify',
            [...(unpackedDir ? windowsCodeFiles(unpackedDir) : []), ...installers],
            join(work, 'tmp'),
            process.env.AZURE_SIGNING_PUBLISHER
        );
    }

    // Copy the artifacts out (installers, blockmaps, update manifests; the unpacked folder for `dir` builds).
    mkdirSync(outputDir, { recursive: true });
    const copied: string[] = [];
    for (const n of readdirSync(dist)) {
        const from = join(dist, n);
        const isDir = statSync(from).isDirectory();
        if (isDir && target !== 'dir') continue;
        if (n === 'builder-debug.yml' || n === 'builder-effective-config.yaml') continue;
        const to = join(outputDir, n);
        rmSync(to, { recursive: true, force: true });
        cpSync(from, to, { recursive: true });
        copied.push(to);
    }

    // What this build is, for scripts/check-identity.ts (the release workflow refuses anything but the official app).
    const record = {
        kind: identity.kind,
        productName: identity.productName,
        appId: identity.appId,
        scheme: identity.scheme,
        version,
        platform,
        arch,
        artifacts: copied.map((p) => relative(outputDir, p)),
    };
    writeFileSync(join(outputDir, BUILD_IDENTITY_FILE), JSON.stringify(record, null, 4) + '\n');

    console.log('\n[desktop-artifact] Size report');
    for (const p of copied) console.log(`  ${relative(outputDir, p).padEnd(48)} ${mb(sizeOf(p))}`);
    if (unpackedDir) {
        const res = join(unpackedDir, 'resources');
        console.log(`  installed size (${relative(dist, unpackedDir)})`.padEnd(50) + ` ${mb(sizeOf(unpackedDir))}`);
        for (const n of readdirSync(res)) console.log(`    resources/${n}`.padEnd(50) + ` ${mb(sizeOf(join(res, n)))}`);
        console.log(`    loose files: ${countFiles(unpackedDir)}`);
    }
    if (unpackedList.length) {
        console.log(`  ${RPF_SIDECAR}.unpacked (${unpackedList.length} files):`);
        for (const f of unpackedList) console.log(`    ${f}`);
    }
    if (values['keep-stage']) console.log(`\n[desktop-artifact] Stage kept: ${stageRoot}`);
    else rmSync(stageRoot, { recursive: true, force: true, maxRetries: 5 });
    console.log(`\n[desktop-artifact] Done: ${outputDir}`);
}

if (import.meta.main)
    await main().catch((e) => {
        console.error(`[desktop-artifact] ${(e as Error).stack || e}`);
        process.exit(1);
    });
