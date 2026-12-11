import { join, resolve } from 'node:path';

/**
 * Where the app's parts are, packaged or not (after the reference app's DesktopEnvironment). Electron-free so tests
 * can check every layout.
 *
 * The bundled rpf (its built `dist/`, skills, examples, assets and its own node_modules) is the Forge server:
 *
 * - Windows: `resources/rpf.asar`, a sidecar archive next to app.asar, with native code (`.node`, `.dll`, `.exe`) in
 *   `rpf.asar.unpacked` (the reference app's server.asar: NSIS installs one archive much faster than thousands of
 *   loose files);
 * - macOS and Linux: inside app.asar at `rpf/`, its packages merged into the app's node_modules, natives unpacked to
 *   app.asar.unpacked by electron-builder;
 * - unpackaged (dev): the rpf-cli build next to this repo in the TurboForge workspace.
 */
export interface DesktopLayout {
    /** The rpf package root (holds dist/, skills/, assets/). */
    rpfRoot: string;
    /** rpf's CLI, the server child's script. */
    entry: string;
    /** The node_modules folder rpf resolves its packages from. */
    nodeModules: string;
    /**
     * The esbuild executable on a real path (esbuild can't run a binary from inside an archive, and doesn't look in
     * `.asar.unpacked` by itself): passed as ESBUILD_BINARY_PATH. Undefined unpackaged, where esbuild finds its own.
     */
    esbuildBinary?: string;
    /**
     * The folder whose `node_modules` holds voice input's engine (transcribe-cpp and koffi, this app's own
     * dependencies): the Forge server loads it from here (RPFORGE_SPEECH_RUNTIME). Packaged, it sits beside rpf's
     * packages, with its native files unpacked like theirs.
     */
    speechRuntime: string;
}

/** What the layout depends on (Electron's app paths, or a test's). */
export interface LayoutInput {
    packaged: boolean;
    platform: NodeJS.Platform;
    arch: string;
    /** process.resourcesPath */
    resourcesPath: string;
    /** app.getAppPath() (the app.asar path when packaged) */
    appPath: string;
    /** This file's folder when unpackaged (dist-electron), to find the repo. */
    devDir: string;
    /** FORGE_DESKTOP_RPF: a cli.mjs to run instead (dev and tests). */
    rpfOverride?: string;
}

/**
 * Maps an archive path to the folder electron-builder / @electron/asar unpack its native files into.
 * @param p a path inside an `.asar`
 * @returns the same path under `.asar.unpacked`
 */
export function unpackedPath(p: string): string {
    return p.replace(/\.asar(?=$|[\\/])/, '.asar.unpacked');
}

/**
 * The esbuild executable for a platform and arch inside a node_modules folder (esbuild's own package naming).
 * @param nodeModules the node_modules folder
 * @param platform the OS
 * @param arch the CPU
 */
export function esbuildBinaryIn(nodeModules: string, platform: NodeJS.Platform, arch: string): string {
    const pkg = join(nodeModules, '@esbuild', `${platform}-${arch}`);
    return platform === 'win32' ? join(pkg, 'esbuild.exe') : join(pkg, 'bin', 'esbuild');
}

/**
 * Resolves the app's layout.
 * @param i Electron's paths and the platform
 * @returns where rpf and its native parts are
 */
export function resolveLayout(i: LayoutInput): DesktopLayout {
    // devDir is dist-electron/, in this package.
    const devRuntime = resolve(i.devDir, '..');
    if (i.rpfOverride) {
        const entry = resolve(i.rpfOverride);
        const rpfRoot = resolve(entry, '..', '..');
        return { rpfRoot, entry, nodeModules: join(rpfRoot, 'node_modules'), speechRuntime: devRuntime };
    }
    if (!i.packaged) {
        // The workspace sibling rpf-cli (it finds rpf-forge through the workspace links).
        const rpfRoot = resolve(i.devDir, '..', '..', 'rpf-cli');
        return {
            rpfRoot,
            entry: join(rpfRoot, 'dist', 'cli.mjs'),
            nodeModules: join(rpfRoot, 'node_modules'),
            speechRuntime: devRuntime,
        };
    }
    const sidecar = i.platform === 'win32';
    const rpfRoot = sidecar ? join(i.resourcesPath, 'rpf.asar') : join(i.appPath, 'rpf');
    const nodeModules = sidecar ? join(rpfRoot, 'node_modules') : join(i.appPath, 'node_modules');
    return {
        rpfRoot,
        entry: join(rpfRoot, 'dist', 'cli.mjs'),
        nodeModules,
        esbuildBinary: unpackedPath(esbuildBinaryIn(nodeModules, i.platform, i.arch)),
        speechRuntime: sidecar ? rpfRoot : i.appPath,
    };
}
