/**
 * Checks what a desktop build installs as (src/identity.ts), from the build-identity.json the build writes beside its
 * artifacts. The release workflow runs it so a dev or test build can never be uploaded as a release:
 *
 *   bun run scripts/check-identity.ts --expect release [--dir release]
 *
 * Exits 1 with the problems listed when the record is missing, names another identity, or an artifact in the folder
 * carries another identity's name.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { IDENTITIES, isIdentityKind, type IdentityKind } from '#src/identity.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
/** The record's file name (build-desktop-artifact.ts BUILD_IDENTITY_FILE; repeated to keep this script light). */
const RECORD = 'build-identity.json';

/**
 * The artifact name stem of an identity (build-desktop-artifact.ts artifactStem).
 * @param kind the identity
 */
const stem = (kind: IdentityKind) => IDENTITIES[kind].productName.replace(/\s+/g, '-');

/**
 * Compares a build's record and artifact names with the identity it must have.
 * @param record build-identity.json's content (null when the file is missing)
 * @param files the names in the artifacts folder
 * @param expect the identity the build must be
 * @returns the problems ([] when the build is the expected identity)
 */
export function identityProblems(record: any, files: string[], expect: IdentityKind): string[] {
    const want = IDENTITIES[expect];
    if (!record) return [`${RECORD} is missing: was this folder written by scripts/build-desktop-artifact.ts?`];
    const problems: string[] = [];
    for (const key of ['kind', 'productName', 'appId', 'scheme'] as const) {
        const have = record[key];
        const should = key === 'kind' ? expect : want[key];
        if (have !== should) problems.push(`${key} is "${have}", expected "${should}"`);
    }
    // Another identity's artifacts lying beside this build's would be uploaded with them.
    for (const f of files) {
        const owner = artifactOwner(f);
        if (owner && owner !== expect) problems.push(`${f} is a ${IDENTITIES[owner].productName} artifact`);
    }
    return problems;
}

/**
 * Which identity an artifact's name belongs to. The official stem ("React-Portal-Forge") is a prefix of the others
 * ("React-Portal-Forge-Dev"), so the longest matching stem wins.
 * @param name a file name
 * @returns the identity, or null for files that aren't named after one (win-unpacked, the record)
 */
export function artifactOwner(name: string): IdentityKind | null {
    let best: IdentityKind | null = null;
    for (const k of Object.keys(IDENTITIES) as IdentityKind[])
        if (name.startsWith(`${stem(k)}-`) && (!best || stem(k).length > stem(best).length)) best = k;
    return best;
}

/** The script. */
function main(): void {
    const { values } = parseArgs({ options: { expect: { type: 'string' }, dir: { type: 'string' } } });
    const expect = (values.expect || 'release').trim().toLowerCase();
    if (!isIdentityKind(expect)) throw new Error(`Unknown --expect "${values.expect}" (release, dev or test).`);
    const dir = resolve(values.dir || join(ROOT, 'release'));
    const file = join(dir, RECORD);
    const record = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
    const files = existsSync(dir) ? readdirSync(dir) : [];
    const problems = identityProblems(record, files, expect);
    if (problems.length) {
        console.error(`[check-identity] ${dir} is not a ${IDENTITIES[expect].productName} build:`);
        for (const p of problems) console.error(`  - ${p}`);
        process.exit(1);
    }
    console.log(`[check-identity] ${dir}: ${record.productName} ${record.version} (${record.appId}), as expected.`);
}

if (import.meta.main) main();
