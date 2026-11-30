import { join } from 'node:path';
import { APP_IDENTITY } from './config.ts';

/**
 * Which copy of the app this is. Electron-free, so the build script and the tests read the same table as the app.
 *
 * - `release`: the official app ("React Portal Forge"), the only identity CI ships;
 * - `dev`: a local build or an unpackaged dev run ("React Portal Forge Dev"). It installs side by side with the official
 *   app and shares nothing with it: its own app id, executable, install folder, uninstall entry, Electron profile,
 *   deep-link scheme (`rpforge-dev://`) and rpf home (`~/.rpforge-dev`), and it never updates itself;
 * - `test`: the updater tests' side-by-side copy ("React Portal Forge Test"): the release's scheme (registration is
 *   turned off for it with FORGE_DESKTOP_REGISTER_PROTOCOL=0), home and update feed, its own install.
 */
export type IdentityKind = 'release' | 'dev' | 'test';

/** Everything that names an installed copy and the data it keeps. */
export interface DesktopIdentity {
    kind: IdentityKind;
    /** The window title, menus, installer, Start menu entry and Electron profile folder. */
    productName: string;
    /** The OS-level app id (Windows AppUserModelID and uninstall entry, macOS bundle id). */
    appId: string;
    /** The executable's base name, and the install folder on Windows (`%LOCALAPPDATA%\Programs\<name>`). */
    executableName: string;
    /** The deep-link scheme the copy registers and answers. */
    scheme: string;
    /** The rpf home's folder name in the user's home folder (RPFORGE_HOME still overrides it). */
    homeDirName: string;
    /** Whether the copy has an update feed and updates itself. */
    updates: boolean;
    /** A short tag shown on the window and in About ('' for the official app). */
    badge: string;
}

/** The identities, by kind. */
export const IDENTITIES: Readonly<Record<IdentityKind, DesktopIdentity>> = {
    release: {
        kind: 'release',
        productName: APP_IDENTITY.productName,
        appId: APP_IDENTITY.appId,
        executableName: APP_IDENTITY.executableName,
        scheme: APP_IDENTITY.scheme,
        homeDirName: '.rpforge',
        updates: true,
        badge: '',
    },
    dev: {
        kind: 'dev',
        productName: `${APP_IDENTITY.productName} Dev`,
        appId: `${APP_IDENTITY.appId}.dev`,
        // Not "react-portal-forge-dev": electron-builder's installer and uninstaller find a copy's running processes by
        // install path prefix, and the official app's folder (Programs\react-portal-forge) is a prefix of that one,
        // so the official app's updates would close the dev copy. Install folder: %LOCALAPPDATA%\Programs\rpforge-dev.
        executableName: `${APP_IDENTITY.scheme}-dev`,
        scheme: `${APP_IDENTITY.scheme}-dev`,
        homeDirName: '.rpforge-dev',
        updates: false,
        badge: 'DEV',
    },
    test: {
        kind: 'test',
        productName: `${APP_IDENTITY.productName} Test`,
        appId: `${APP_IDENTITY.appId}.test`,
        executableName: `${APP_IDENTITY.executableName}-test`,
        scheme: APP_IDENTITY.scheme,
        homeDirName: '.rpforge',
        updates: true,
        badge: 'TEST',
    },
};

/** The staged package.json field that records a packaged build's identity (absent in builds before it: release). */
export const IDENTITY_PACKAGE_FIELD = 'forgeIdentity';

/**
 * True for a known identity name.
 * @param v anything
 */
export function isIdentityKind(v: unknown): v is IdentityKind {
    return v === 'release' || v === 'dev' || v === 'test';
}

/**
 * The running app's identity. A packaged build is what its package.json says (fixed at build time; nothing at run time
 * changes it, and a build without the field is the official app). An unpackaged run (`bun run start`) is the dev
 * identity unless FORGE_DESKTOP_IDENTITY names another, so working on the app never touches the official copy's data.
 * @param i whether the app is packaged, its package.json's identity field, and the environment
 * @returns the identity
 */
export function resolveIdentity(i: {
    packaged: boolean;
    packageField?: unknown;
    env: NodeJS.ProcessEnv;
}): DesktopIdentity {
    if (i.packaged) return IDENTITIES[isIdentityKind(i.packageField) ? i.packageField : 'release'];
    const asked = (i.env.FORGE_DESKTOP_IDENTITY || '').trim().toLowerCase();
    return IDENTITIES[isIdentityKind(asked) ? asked : 'dev'];
}

/**
 * The rpf home this copy's server uses: RPFORGE_HOME when set, else the identity's folder in the user's home.
 * @param identity the app's identity
 * @param env the environment
 * @param userHome the user's home folder
 */
export function identityHome(identity: DesktopIdentity, env: NodeJS.ProcessEnv, userHome: string): string {
    return env.RPFORGE_HOME || join(userHome, identity.homeDirName);
}

/**
 * The stylesheet that puts a copy's badge on every page of its window: a small fixed tag at the bottom left that
 * ignores the mouse, so it never covers a control's clicks. Pure CSS (no script runs in the page).
 * @param badge the tag text (letters, digits and spaces only)
 * @returns the CSS
 */
export function badgeCss(badge: string): string {
    const text = badge.replace(/[^A-Za-z0-9 ]/g, '');
    return (
        `html::after{content:"${text}";position:fixed;left:8px;bottom:8px;z-index:2147483647;pointer-events:none;` +
        'padding:2px 8px;border-radius:999px;background:#d97706;color:#fff;font:600 11px/16px system-ui,sans-serif;' +
        'letter-spacing:.06em;opacity:.9;box-shadow:0 1px 3px rgba(0,0,0,.35)}'
    );
}

/**
 * The identity a desktop build gets. Explicit choices win (`--identity`, `--release-identity`, `--test-identity`; two
 * different ones are an error). Otherwise CI builds (CI set, as on GitHub Actions) are the official app and local builds
 * are the dev copy, so a build on a developer's machine can't replace or update the installed official app by mistake.
 * @param o the flags and the environment
 * @returns the identity kind
 * @throws on an unknown name or conflicting flags
 */
export function buildIdentityKind(o: {
    identity?: string;
    releaseIdentity?: boolean;
    testIdentity?: boolean;
    env: NodeJS.ProcessEnv;
}): IdentityKind {
    const picked: IdentityKind[] = [];
    if (o.identity !== undefined) {
        const v = o.identity.trim().toLowerCase();
        if (!isIdentityKind(v)) throw new Error(`Unknown --identity "${o.identity}" (release, dev or test).`);
        picked.push(v);
    }
    if (o.releaseIdentity) picked.push('release');
    if (o.testIdentity) picked.push('test');
    const distinct = [...new Set(picked)];
    if (distinct.length > 1) throw new Error(`Conflicting identity flags: ${distinct.join(', ')}.`);
    if (distinct.length) return distinct[0]!;
    const ci = (o.env.CI || '').trim().toLowerCase();
    return ci && ci !== '0' && ci !== 'false' ? 'release' : 'dev';
}
