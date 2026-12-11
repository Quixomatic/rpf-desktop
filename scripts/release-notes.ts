/**
 * The notes of a desktop release: what changed in the packages the app ships, for the GitHub release's body. The app
 * reads that body back for its update offer (src/updates/release-notes.ts), so a release carries the version's own
 * notes and those of the versions before it, each under a version heading.
 *
 * Every package's CHANGELOG.md is read from where this package's dependencies resolve: the repositories checked out
 * beside this one and linked by the workspace (CI, a developer machine), or installed npm packages, which carry their
 * CHANGELOG too. A package without a section for the version fails the build: its changes would be missing from the
 * notes without anyone noticing.
 *
 *   bun run scripts/release-notes.ts [<x.y.z>] [--out <file>]   prints (or writes) the notes; default: package.json's version
 */
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
    APP_NOTES_PACKAGES,
    gatherReleaseNotes,
    type Changelogs,
    type ReleaseNotes,
} from '@quixomatic/rpf-core/update/release-notes.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** GitHub refuses a release body over 125,000 characters; the rest is room for what the workflow adds. */
const BODY_LIMIT = 100_000;

/** npm names that aren't the repository's. */
const NPM_NAMES: Record<string, string> = { 'rpf-cli': 'rpf' };

/**
 * Reads the CHANGELOGs of the packages the app ships. Some are dependencies of this package, the others of those, so
 * each package is looked up from every one found before it.
 * @param root this package's folder
 * @returns the texts by repository name; a package that isn't found has none
 */
export function readChangelogs(root = ROOT): Changelogs {
    const self = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { name: string };
    const dirs = new Map<string, string>();
    const names = APP_NOTES_PACKAGES.map((p) => p.repo);
    // This package itself, then what resolves from the packages known so far, until nothing new turns up.
    for (const repo of names) if (self.name === `@quixomatic/${NPM_NAMES[repo] ?? repo}`) dirs.set(repo, root);
    for (let found = true; found; ) {
        found = false;
        for (const repo of names) {
            if (dirs.has(repo)) continue;
            const from = [root, ...dirs.values()].map((d) =>
                join(d, 'node_modules', '@quixomatic', NPM_NAMES[repo] ?? repo)
            );
            const dir = from.find((d) => existsSync(join(d, 'package.json')));
            if (!dir) continue;
            dirs.set(repo, realpathSync(dir));
            found = true;
        }
    }
    const out: Changelogs = {};
    for (const [repo, dir] of dirs) {
        const file = join(dir, 'CHANGELOG.md');
        if (existsSync(file)) out[repo] = readFileSync(file, 'utf8');
    }
    return out;
}

/**
 * One version's notes as Markdown.
 * @param n the notes
 * @param level the version heading's level; its sections go one below
 */
function versionMarkdown(n: ReleaseNotes, level: number): string {
    const hashes = '#'.repeat(level);
    const sections = n.sections.map(
        (s) => `${s.title ? `${hashes}# ${s.title}\n\n` : ''}${s.items.map((i) => `- ${i}`).join('\n')}\n`
    );
    return `${hashes} ${n.version}${n.releasedAt ? ` (${n.releasedAt})` : ''}\n\n${sections.join('\n')}`;
}

/**
 * The release body. The earlier versions follow a "Full changelog" heading: app versions up to 1.0.10 read a body as
 * one release and stop at that heading, so they show this version's changes only.
 * @param notes the notes, the released version first
 * @param limit the most characters; the oldest versions are dropped to fit
 */
export function releaseBody(notes: ReleaseNotes[], limit = BODY_LIMIT): string {
    const [first, ...earlier] = notes;
    if (!first) return '';
    const links = APP_NOTES_PACKAGES.map(
        (p) => `[${p.repo}](https://github.com/Quixomatic/${p.repo}/blob/main/CHANGELOG.md)`
    ).join(', ');
    for (let keep = earlier.length; keep >= 0; keep--) {
        const body = [
            versionMarkdown(first, 2),
            `## Full changelog\n\nEvery change is in the packages' own changelogs: ${links}.\n`,
            ...earlier.slice(0, keep).map((n) => versionMarkdown(n, 3)),
        ].join('\n');
        if (body.length <= limit || keep === 0) return body;
    }
    return '';
}

/**
 * The release body for a version.
 * @param version the version being released
 * @param changelogs the packages' CHANGELOGs
 * @throws when a package has no section for the version
 */
export function releaseNotesFor(version: string, changelogs: Changelogs): string {
    const { notes, missing } = gatherReleaseNotes(APP_NOTES_PACKAGES, changelogs, version);
    if (missing.length)
        throw new Error(
            `No "## ${version}" section in the CHANGELOG of ${missing.join(', ')}. Every package the app ships needs one.`
        );
    // Lockstep entries everywhere: say so, rather than open with the previous version's changes.
    if (notes[0]?.version !== version)
        notes.unshift({ version, sections: [{ title: '', items: ['A maintenance release.'] }], totalItems: 1 });
    return releaseBody(notes);
}

if (import.meta.main) {
    const { values, positionals } = parseArgs({ options: { out: { type: 'string' } }, allowPositionals: true });
    const version: string = positionals[0] || JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;
    try {
        const body = releaseNotesFor(version, readChangelogs());
        if (values.out) writeFileSync(values.out, body);
        else process.stdout.write(body);
        console.error(`[release-notes] ${version}: ${body.length} characters`);
    } catch (e) {
        console.error(`[release-notes] ${(e as Error).message}`);
        process.exit(1);
    }
}
