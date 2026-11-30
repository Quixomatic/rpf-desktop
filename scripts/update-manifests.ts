/**
 * Gathers the per-platform build outputs of a release into one folder and makes its update feed whole (D4).
 *
 * Every CI build job writes its own electron-updater manifest (`latest.yml`, `latest-mac.yml`, ...). Two jobs of the
 * same platform (macOS arm64 and x64) each write a `latest-mac.yml` listing only their own files, and the release can
 * carry only one: uploading both would leave the feed with whichever came last. This script copies the jobs' files
 * into one folder, merges same-named manifests (their `files` lists joined), and checks every manifest against the
 * files it names (size and sha512), so a feed never points at a file that isn't there or was changed after it was
 * hashed (a signature added after electron-builder wrote the feed, for example).
 *
 *   bun run scripts/update-manifests.ts --out <dir> <job-output-dir>...
 */
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

/** One file of an electron-updater manifest. */
export interface ManifestFile {
    url: string;
    sha512: string;
    size: number;
    blockMapSize?: number;
    [key: string]: unknown;
}

/** An electron-updater manifest (latest*.yml). */
export interface UpdateManifest {
    version: string;
    files: ManifestFile[];
    path?: string;
    sha512?: string;
    releaseDate?: string;
    [key: string]: unknown;
}

/** Whether a file name is an electron-updater manifest. */
export const isManifestName = (name: string) => /^latest(-[a-z0-9-]+)?\.yml$/i.test(name);

/**
 * Joins manifests of one platform written by different jobs: one version, their files listed once each. The legacy
 * top-level `path`/`sha512` (read by old updaters) stay the first manifest's.
 * @param manifests the jobs' manifests, in job order
 * @returns the merged manifest
 * @throws when the versions differ or one file name has two hashes
 */
export function mergeManifests(manifests: UpdateManifest[]): UpdateManifest {
    if (!manifests.length) throw new Error('No manifests to merge');
    const versions = new Set(manifests.map((m) => m.version));
    if (versions.size > 1) throw new Error(`Manifests of different versions: ${[...versions].join(', ')}`);
    const byUrl = new Map<string, ManifestFile>();
    for (const m of manifests)
        for (const f of m.files || []) {
            const seen = byUrl.get(f.url);
            if (seen && seen.sha512 !== f.sha512) throw new Error(`${f.url} is listed twice with different hashes`);
            if (!seen) byUrl.set(f.url, f);
        }
    // The newest build date: the release is as new as its last build.
    const dates = manifests.map((m) => m.releaseDate).filter((d): d is string => !!d);
    const merged: UpdateManifest = { ...manifests[0], files: [...byUrl.values()] };
    if (dates.length) merged.releaseDate = dates.sort().at(-1);
    return merged;
}

/**
 * Writes a manifest as YAML. Strings are double-quoted (JSON style is valid YAML), so values such as the release date
 * stay strings when electron-updater reads them back.
 * @param m the manifest
 * @returns the YAML text
 */
export function manifestToYaml(m: UpdateManifest): string {
    /**
     * One scalar.
     * @param v a string, number or boolean
     */
    const scalar = (v: unknown) => (typeof v === 'string' ? JSON.stringify(v) : String(v));
    const lines: string[] = [];
    for (const [k, v] of Object.entries(m)) {
        if (v === undefined) continue;
        if (k === 'files') {
            lines.push('files:');
            for (const f of m.files) {
                const entries = Object.entries(f).filter(([, x]) => x !== undefined);
                entries.forEach(([fk, fv], i) => lines.push(`${i === 0 ? '  - ' : '    '}${fk}: ${scalar(fv)}`));
            }
        } else lines.push(`${k}: ${scalar(v)}`);
    }
    return lines.join('\n') + '\n';
}

/**
 * The base64 sha512 of a file (electron-updater's format).
 * @param path the file
 */
function sha512Of(path: string): string {
    return createHash('sha512').update(readFileSync(path)).digest('base64');
}

/**
 * Checks a manifest against the files beside it.
 * @param m the manifest
 * @param dir the folder holding the files it names
 * @returns problems found (none: it's good)
 */
export function verifyManifest(m: UpdateManifest, dir: string): string[] {
    const problems: string[] = [];
    if (!m.files?.length) problems.push('lists no files');
    for (const f of m.files || []) {
        const p = join(dir, decodeURIComponent(f.url));
        if (!existsSync(p)) {
            problems.push(`${f.url}: missing`);
            continue;
        }
        if (statSync(p).size !== f.size) problems.push(`${f.url}: size ${statSync(p).size}, manifest ${f.size}`);
        if (sha512Of(p) !== f.sha512) problems.push(`${f.url}: sha512 differs from the manifest`);
    }
    if (m.path && m.sha512) {
        const file = m.files?.find((f) => f.url === m.path);
        if (file && file.sha512 !== m.sha512) problems.push(`top-level sha512 differs from ${m.path}'s`);
    }
    return problems;
}

/** The script. */
function main(): void {
    const { values, positionals } = parseArgs({ options: { out: { type: 'string' } }, allowPositionals: true });
    if (!values.out || !positionals.length)
        throw new Error('Usage: update-manifests.ts --out <dir> <job-output-dir>...');
    const out = resolve(values.out);
    mkdirSync(out, { recursive: true });
    const manifests = new Map<string, UpdateManifest[]>();
    const sources = new Map<string, string>();
    for (const dir of positionals.map((d) => resolve(d))) {
        for (const name of readdirSync(dir)) {
            const from = join(dir, name);
            if (!statSync(from).isFile()) continue;
            if (isManifestName(name)) {
                const list = manifests.get(name) || [];
                list.push(Bun.YAML.parse(readFileSync(from, 'utf8')) as UpdateManifest);
                manifests.set(name, list);
                continue;
            }
            // Two jobs must never produce different files of one name (they'd overwrite each other on the release).
            const earlier = sources.get(name);
            if (earlier && sha512Of(earlier) !== sha512Of(from))
                throw new Error(`${name} comes from two jobs with different contents (${earlier}, ${from})`);
            sources.set(name, from);
            cpSync(from, join(out, name));
        }
    }
    let failed = false;
    for (const [name, list] of manifests) {
        const merged = mergeManifests(list);
        writeFileSync(join(out, name), manifestToYaml(merged));
        const problems = verifyManifest(merged, out);
        console.log(
            `[update-manifests] ${name}: v${merged.version}, ${merged.files.length} file(s) from ${list.length} job(s)` +
                (problems.length ? '' : ', hashes match')
        );
        for (const p of problems) console.error(`  ${p}`);
        if (problems.length) failed = true;
    }
    if (!manifests.size) throw new Error('No update manifests (latest*.yml) in the job outputs');
    if (failed) throw new Error('The update feed does not match the files');
    console.log(`[update-manifests] ${readdirSync(out).length} files in ${basename(out)}`);
}

if (import.meta.main) {
    try {
        main();
    } catch (e) {
        console.error(`[update-manifests] ${(e as Error).message}`);
        process.exit(1);
    }
}
