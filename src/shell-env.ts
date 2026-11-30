import { spawn } from 'node:child_process';
import { basename } from 'node:path';

/**
 * Shell environment discovery (.plans/forge-desktop.md §4.6, after the reference app's DesktopShellEnvironment): an
 * app started from Finder, the Dock or the Start menu doesn't get the terminal's PATH, so `claude`, `git` and `node`
 * installed through Homebrew, nvm, npm or `~/.local/bin` aren't found. Before the server starts, the app asks the
 * user's shell once (with a time limit) and merges what it says into the server's environment.
 *
 * - macOS / Linux: the login shell (`$SHELL -ilc`) prints the variables between markers.
 * - Windows: PowerShell reads PATH from the process, machine and user scopes (a PATH changed by an install after
 *   Explorer started is only in the registry), with and without the user's profile, plus the folders CLI installers
 *   commonly use.
 */

/** The variables taken from a login shell. */
export const LOGIN_SHELL_ENV_NAMES = [
    // Finding tools, and the ones rpf itself reads.
    'PATH',
    'PNPM_HOME',
    'HOMEBREW_PREFIX',
    'HOMEBREW_REPOSITORY',
    'HOMEBREW_CELLAR',
    'CLAUDE_CONFIG_DIR',
    'RPF_CHROME',
    // Networks behind a proxy or a private CA.
    'HTTPS_PROXY',
    'HTTP_PROXY',
    'NO_PROXY',
    'NODE_EXTRA_CA_CERTS',
    'SSL_CERT_DIR',
    'SSL_CERT_FILE',
    // Locale, git over SSH, and the XDG folders tools keep their config in.
    'LANG',
    'LC_CTYPE',
    'LC_ALL',
    'SSH_AUTH_SOCK',
    'XDG_RUNTIME_DIR',
    'XDG_CONFIG_HOME',
    'XDG_DATA_HOME',
] as const;

/** The variables taken from PowerShell on Windows. */
export const WINDOWS_ENV_NAMES = ['PATH', 'CLAUDE_CONFIG_DIR', 'RPF_CHROME', 'FNM_DIR', 'FNM_MULTISHELL_PATH'] as const;

/** How long one shell probe may take (a slow login shell must not hold the app's start for long). */
export const SHELL_PROBE_TIMEOUT_MS = 5_000;

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const start = (name: string) => `__RPFORGE_ENV_${name}_START__`;
const end = (name: string) => `__RPFORGE_ENV_${name}_END__`;

/**
 * The POSIX shell command that prints each variable between markers (`printenv` works the same in bash, zsh and fish).
 * @param names the variable names
 */
export function posixCaptureCommand(names: readonly string[]): string {
    return names
        .map((n) => {
            if (!NAME.test(n)) throw new Error(`Unsupported variable name: ${n}`);
            return `printf '%s\\n' '${start(n)}'; printenv ${n}; printf '%s\\n' '${end(n)}'`;
        })
        .join('; ');
}

/**
 * The PowerShell command that prints each variable between markers. PATH joins the process, machine and user scopes;
 * other names take the first scope that has them.
 * @param names the variable names
 */
export function windowsCaptureCommand(names: readonly string[]): string {
    return [
        "$ErrorActionPreference = 'Stop'",
        // Redirected output uses the console code page, which mangles non-ASCII paths.
        'try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}',
        ...names.flatMap((n) => {
            if (!NAME.test(n)) throw new Error(`Unsupported variable name: ${n}`);
            const value =
                n === 'PATH'
                    ? "$value = (@([Environment]::GetEnvironmentVariable('PATH','Process'),[Environment]::GetEnvironmentVariable('PATH','Machine'),[Environment]::GetEnvironmentVariable('PATH','User')) | Where-Object { $_ }) -join ';'"
                    : `$value = @([Environment]::GetEnvironmentVariable('${n}','Process'),[Environment]::GetEnvironmentVariable('${n}','User'),[Environment]::GetEnvironmentVariable('${n}','Machine')) | Where-Object { $_ } | Select-Object -First 1`;
            return [
                `Write-Output '${start(n)}'`,
                value,
                'if ($null -ne $value -and $value.Length -gt 0) { Write-Output $value }',
                `Write-Output '${end(n)}'`,
            ];
        }),
    ].join('; ');
}

/**
 * Reads the values a capture command printed (anything a profile prints around them is ignored).
 * @param output the shell's output
 * @param names the names asked for
 * @returns the non-empty values
 */
export function extractEnv(output: string, names: readonly string[]): Record<string, string> {
    const env: Record<string, string> = {};
    for (const n of names) {
        const s = output.indexOf(start(n));
        if (s < 0) continue;
        const from = s + start(n).length;
        const e = output.indexOf(end(n), from);
        if (e < 0) continue;
        const v = output
            .slice(from, e)
            .replace(/^\r?\n/, '')
            .replace(/\r?\n$/, '');
        if (v) env[n] = v;
    }
    return env;
}

/**
 * Merges PATH values: earlier ones first, duplicates dropped (case-insensitively on Windows), empty entries dropped.
 * @param platform the OS (separator and case rules)
 * @param values PATH strings in priority order
 * @returns the merged PATH, or undefined when all were empty
 */
export function mergePaths(platform: NodeJS.Platform, values: (string | undefined)[]): string | undefined {
    const sep = platform === 'win32' ? ';' : ':';
    const seen = new Set<string>();
    const out: string[] = [];
    for (const v of values) {
        for (const raw of (v || '').split(sep)) {
            const entry = raw.trim();
            if (!entry) continue;
            const key = platform === 'win32' ? entry.replace(/[\\/]+$/, '').toLowerCase() : entry;
            if (seen.has(key)) continue;
            seen.add(key);
            out.push(entry);
        }
    }
    return out.length ? out.join(sep) : undefined;
}

/**
 * Folders Windows CLI installers commonly use (npm globals, Node, Volta, pnpm, Claude Code's and Bun's installers,
 * Scoop), so `claude` is found even when the PATH Explorer handed down is older than the install.
 * @param env the environment
 */
export function knownWindowsCliDirs(env: NodeJS.ProcessEnv): string[] {
    const out: string[] = [];
    if (env.APPDATA) out.push(`${env.APPDATA}\\npm`);
    if (env.LOCALAPPDATA)
        out.push(
            `${env.LOCALAPPDATA}\\Programs\\nodejs`,
            `${env.LOCALAPPDATA}\\Volta\\bin`,
            `${env.LOCALAPPDATA}\\pnpm`
        );
    if (env.USERPROFILE)
        out.push(
            `${env.USERPROFILE}\\.local\\bin`,
            `${env.USERPROFILE}\\.bun\\bin`,
            `${env.USERPROFILE}\\scoop\\shims`
        );
    return out;
}

/**
 * Runs a command and returns its stdout ('' on error or timeout; the probe never fails the app's start).
 * @param cmd the executable
 * @param args its arguments
 * @param env its environment
 * @param timeoutMs the limit
 */
export function runForOutput(cmd: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number): Promise<string> {
    return new Promise((resolve) => {
        let out = '';
        let done = false;
        const finish = () => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            resolve(out);
        };
        let child: ReturnType<typeof spawn>;
        try {
            child = spawn(cmd, args, { env, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
        } catch {
            resolve('');
            return;
        }
        const timer = setTimeout(() => {
            child.kill();
            finish();
        }, timeoutMs);
        child.stdout!.setEncoding('utf8');
        child.stdout!.on('data', (d: string) => {
            // A profile that prints without end must not fill memory.
            if (out.length < 1_000_000) out += d;
        });
        child.once('error', finish);
        child.once('close', finish);
    });
}

/** What discovery found. */
export interface ShellEnvResult {
    /** Variables to set on the server's environment (PATH merged with the app's own). */
    env: Record<string, string>;
    /** Where it came from, for the log. */
    source: string;
}

/**
 * Discovers the user's shell environment.
 * @param platform the OS
 * @param env the app's environment
 * @param run the command runner (tests)
 * @returns the variables to merge into the server's environment
 */
export async function discoverShellEnv(
    platform: NodeJS.Platform,
    env: NodeJS.ProcessEnv,
    run: typeof runForOutput = runForOutput
): Promise<ShellEnvResult> {
    const own = env.PATH ?? env.Path;
    if (platform === 'win32') {
        const names = [...WINDOWS_ENV_NAMES];
        const cmd = windowsCaptureCommand(names);
        // The profile can add to PATH (fnm, nvm-windows, conda); without it is the fast, always-there answer.
        const ps = async (profile: boolean) => {
            const args = ['-NoLogo', ...(profile ? [] : ['-NoProfile']), '-NonInteractive', '-Command', cmd];
            for (const exe of ['pwsh.exe', 'powershell.exe']) {
                const got = extractEnv(await run(exe, args, env, SHELL_PROBE_TIMEOUT_MS), names);
                if (Object.keys(got).length) return got;
            }
            return {} as Record<string, string>;
        };
        const [noProfile, profile] = await Promise.all([ps(false), ps(true)]);
        const merged: Record<string, string> = {};
        for (const n of names)
            if (n !== 'PATH' && !env[n] && (profile[n] || noProfile[n])) merged[n] = (profile[n] || noProfile[n])!;
        const path = mergePaths('win32', [profile.PATH, knownWindowsCliDirs(env).join(';'), noProfile.PATH, own]);
        if (path) merged.PATH = path;
        return { env: merged, source: Object.keys(profile).length ? 'powershell (profile)' : 'powershell' };
    }
    const shell = env.SHELL || (platform === 'darwin' ? '/bin/zsh' : '/bin/sh');
    const names = [...LOGIN_SHELL_ENV_NAMES];
    const got = extractEnv(await run(shell, ['-ilc', posixCaptureCommand(names)], env, SHELL_PROBE_TIMEOUT_MS), names);
    const merged: Record<string, string> = {};
    // The app's own values win for everything but PATH (a value set for the app on purpose stays).
    for (const n of names) if (n !== 'PATH' && got[n] && !env[n]) merged[n] = got[n]!;
    const path = mergePaths(platform, [got.PATH, own]);
    if (path) merged.PATH = path;
    return { env: merged, source: got.PATH ? basename(shell) : 'none (the login shell gave no PATH)' };
}
