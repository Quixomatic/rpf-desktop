import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * Keeps the app's own settings across an update's relaunch. The installer starts the new version through the Windows
 * shell (NSIS `ExecShellAsUser`), so it gets Explorer's environment, not the one the old version ran with: an app
 * started with RPFORGE_HOME (another rpf home) or a test profile would come back on the default home. Before
 * quitAndInstall the app writes these few variables to a file at a fixed place; the relaunched app (`--updated` in its
 * arguments) takes them back once, if the file is fresh, and deletes it. Not part of the reference app (its home
 * doesn't come from the environment).
 */

/** The variables that carry over (the rpf home, the app's profile, the updater's and deep links' switches). */
export const RELAUNCH_ENV_KEYS = [
    'RPFORGE_HOME',
    'FORGE_DESKTOP_USER_DATA',
    'FORGE_DESKTOP_MOCK_UPDATES',
    'FORGE_DESKTOP_MOCK_UPDATE_SERVER_PORT',
    'FORGE_DESKTOP_DISABLE_AUTO_UPDATE',
    'FORGE_DESKTOP_REGISTER_PROTOCOL',
] as const;

/** A saved environment is used only this soon after it was written. */
export const RELAUNCH_ENV_MAX_AGE_MS = 5 * 60_000;

/**
 * Saves the carried variables that are set. Writes nothing (and removes an old file) when none is.
 * @param file where
 * @param env the environment
 * @param now the clock
 * @returns whether a file was written
 */
export function saveRelaunchEnv(file: string, env: NodeJS.ProcessEnv, now = Date.now()): boolean {
    const carried: Record<string, string> = {};
    for (const k of RELAUNCH_ENV_KEYS) if (typeof env[k] === 'string' && env[k]) carried[k] = env[k]!;
    if (!Object.keys(carried).length) {
        rmSync(file, { force: true });
        return false;
    }
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ savedAt: now, env: carried }));
    return true;
}

/**
 * Takes the saved variables back after an update's relaunch: only with `--updated` in the arguments, only from a fresh
 * file, only the known keys, never over a value that is already set. The file is deleted either way.
 * @param file where
 * @param argv the process arguments
 * @param env the environment (values already set win)
 * @param now the clock
 * @returns the variables to set
 */
export function takeRelaunchEnv(
    file: string,
    argv: string[],
    env: NodeJS.ProcessEnv,
    now = Date.now()
): Record<string, string> {
    let raw: { savedAt?: unknown; env?: Record<string, unknown> } | null = null;
    try {
        raw = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
        return {};
    }
    rmSync(file, { force: true });
    if (!argv.includes('--updated')) return {};
    if (typeof raw?.savedAt !== 'number' || now - raw.savedAt > RELAUNCH_ENV_MAX_AGE_MS || now < raw.savedAt) return {};
    const out: Record<string, string> = {};
    for (const k of RELAUNCH_ENV_KEYS) {
        const v = raw.env?.[k];
        if (typeof v === 'string' && v && !env[k]) out[k] = v;
    }
    return out;
}
