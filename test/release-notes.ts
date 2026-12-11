/**
 * The release notes' way from the CHANGELOGs to the app: scripts/release-notes.ts writes the GitHub release body
 * (a missing section fails, lockstep entries are dropped, the packages' order, five versions, the size limit), and
 * src/updates/release-notes.ts reads it back, as Markdown and as the HTML GitHub's releases feed carries.
 *
 *   bun run test/release-notes.ts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { APP_NOTES_PACKAGES, plainItem, type ReleaseNotes } from '@quixomatic/rpf-core/update/release-notes.ts';
import { readChangelogs, releaseBody, releaseNotesFor } from '../scripts/release-notes.ts';
import { offerNotes } from '#src/updates/release-notes.ts';

let failures = 0;
/** One assertion line. */
function ok(label: string, cond: unknown, detail?: unknown): void {
    if (!cond) failures++;
    console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : '  ' + JSON.stringify(detail)}`);
}

const LOCKSTEP = 'Lockstep release with the other rpf packages. No changes in this package.';
/**
 * A CHANGELOG with versions 1.0.3 to 1.0.10.
 * @param items the entries of some versions; the others are lockstep releases
 */
const changelog = (items: Record<string, string[]>) =>
    `# Changelog\n\n${[10, 9, 8, 7, 6, 5, 4, 3]
        .map(
            (n) => `## 1.0.${n} (2026-01-${String(n).padStart(2, '0')})\n\n- ${(items[n] ?? [LOCKSTEP]).join('\n- ')}\n`
        )
        .join('\n')}`;
const logs = {
    'rpf-forge': changelog({
        10: [
            '**Faster chats.** They open in `0.1 s` and show "<button#save>".',
            'A [guide](https://example.com/a?b=1&c=2).',
        ],
        9: ['Nine.'],
        8: ['Eight.'],
        7: ['Seven.'],
        6: ['Six.'],
        5: ['Five.'],
    }),
    'rpf-core': changelog({ 10: ['Sign-in lasts longer.'] }),
    'rpf-cli': changelog({ 10: ['`rpf api <symbol>` says more.'] }),
    'rpf-mcp': changelog({}),
    'rpf-dev-host': changelog({}),
    'rpf-desktop': changelog({ 10: ['The window opens faster.'] }),
};

/**
 * HTML as GitHub's releases feed has it, for the Markdown this package writes (headings, lists, bold, code, links).
 * @param md the body
 */
function githubHtml(md: string): string {
    const escape = (s: string) =>
        s
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    const inline = (s: string) =>
        s
            .split(/(`[^`]+`)/)
            .map((part, i) =>
                i % 2
                    ? `<code>${escape(part.slice(1, -1))}</code>`
                    : escape(part.replace(/\\</g, '<'))
                          .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
                          .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>')
            )
            .join('');
    const out: string[] = [];
    let list = false;
    for (const line of md.split('\n')) {
        const item = /^- (.*)$/.exec(line);
        if (!!item !== list && (item || line)) out.push((list = !!item) ? '<ul>' : '</ul>');
        const heading = /^(#+) (.*)$/.exec(line);
        if (item) out.push(`<li>${inline(item[1]!)}</li>`);
        else if (heading) out.push(`<h${heading[1]!.length}>${inline(heading[2]!)}</h${heading[1]!.length}>`);
        else if (line) out.push(`<p>${inline(line)}</p>`);
    }
    if (list) out.push('</ul>');
    return out.join('\n');
}

/**
 * Notes as comparable lines: "1.0.10/Forge/plain text".
 * @param notes the notes
 */
const flat = (notes: ReleaseNotes[]) =>
    notes.flatMap((n) => n.sections.flatMap((s) => s.items.map((i) => `${n.version}/${s.title}/${plainItem(i)}`)));

// ---- the body
const body = releaseNotesFor('1.0.10', logs);
{
    let error = '';
    try {
        releaseNotesFor('1.0.10', { ...logs, 'rpf-mcp': '# Changelog\n\n## 1.0.9\n\n- Old.\n', 'rpf-cli': undefined });
    } catch (e) {
        error = (e as Error).message;
    }
    ok('body: a package without the version fails, named', /"## 1\.0\.10".*rpf-cli, rpf-mcp\./.test(error), error);
    ok('body: no lockstep entries', !/lockstep/i.test(body));
    const headings = body.match(/^#+ .*$/gm) ?? [];
    ok(
        'body: the version first, its sections in the packages’ order, then the four before it',
        headings.join('|') ===
            '## 1.0.10 (2026-01-10)|### Forge|### CLI and MCP|### Desktop app|## Full changelog|' +
                [9, 8, 7, 6].map((n) => `### 1.0.${n} (2026-01-0${n})|#### Forge`).join('|'),
        headings
    );
    const quiet = Object.fromEntries(APP_NOTES_PACKAGES.map((p) => [p.repo, changelog({ 9: ['Nine.'] })]));
    ok(
        'body: a release with nothing to tell says so',
        releaseNotesFor('1.0.10', quiet).startsWith('## 1.0.10\n\n- A maintenance release.')
    );
    const notes = [10, 9, 8].map((n) => ({
        version: `1.0.${n}`,
        sections: [{ title: 'Forge', items: ['x'.repeat(300)] }],
        totalItems: 1,
    }));
    const tight = releaseBody(notes, 1500);
    ok(
        'body: the oldest versions go to fit the limit',
        tight.includes('1.0.9') && !tight.includes('1.0.8') && tight.length <= 1500,
        tight.length
    );
}

// ---- read back by the app
for (const [name, text] of [
    ['Markdown', body],
    ['HTML', githubHtml(body)],
    ['a test build’s body', `Test build from a manual run. Not a release.\n\n${body}`],
] as const) {
    const { releaseNotes, omittedReleaseCount } = offerNotes(text, '1.0.10', '2026-02-02T10:00:00Z');
    ok(
        `${name}: every version with its sections`,
        flat(releaseNotes).join('\n') ===
            [
                '1.0.10/Forge/Faster chats. They open in 0.1 s and show "<button#save>".',
                '1.0.10/Forge/A guide.',
                '1.0.10/CLI and MCP/Sign-in lasts longer.',
                '1.0.10/CLI and MCP/rpf api <symbol> says more.',
                '1.0.10/Desktop app/The window opens faster.',
                '1.0.9/Forge/Nine.',
                '1.0.8/Forge/Eight.',
                '1.0.7/Forge/Seven.',
                '1.0.6/Forge/Six.',
            ].join('\n') && omittedReleaseCount === 0,
        flat(releaseNotes)
    );
    const first = releaseNotes[0]!.sections[0]!.items;
    ok(
        `${name}: bold, code and links are still Markdown, a tag still text`,
        first[0] === '**Faster chats.** They open in `0.1 s` and show "\\<button#save>".' &&
            first[1] === 'A [guide](https://example.com/a?b=1&c=2).',
        first
    );
    ok(
        `${name}: the CHANGELOG's dates`,
        releaseNotes[0]!.releasedAt === '2026-01-10' && releaseNotes[4]!.releasedAt === '2026-01-06'
    );
}

// ---- other bodies
{
    const br = offerNotes(
        '<ul>\n<li>One wraps<br>\nover lines with <code>a&lt;b</code></li>\n<li><p>Two</p>\n</li>\n</ul>',
        '1.0.0'
    );
    ok(
        'HTML: line breaks and paragraphs inside an item',
        flat(br.releaseNotes).join('|') === '1.0.0//One wraps over lines with a<b|1.0.0//Two',
        br
    );
    const unsafe = offerNotes('<ul><li><a href="javascript:alert(1)">x</a> <script>y</script></li></ul>', '1.0.0');
    ok('HTML: only http links stay links', !/javascript|<script/.test(JSON.stringify(unsafe)), unsafe);
    const list = offerNotes(
        [
            { version: '1.0.2', note: '## 1.0.2\n- b\n\n## Full changelog\n\n### 1.0.1\n- a' },
            { version: '1.0.1', note: '## 1.0.1\n- a' },
            { version: '1.0.0', note: null },
        ],
        '1.0.2'
    );
    ok('a list of bodies: each version once', flat(list.releaseNotes).join('|') === '1.0.2//b|1.0.1//a', list);
    const many = offerNotes(
        Array.from({ length: 9 }, (_, i) => ({ version: `1.0.${9 - i}`, note: '- x' })),
        '1.0.9'
    );
    ok('a long list: capped and counted', many.releaseNotes.length === 6 && many.omittedReleaseCount === 3, many);
    const newer = offerNotes('## 1.0.3\n- c\n## 1.0.2\n- b', '1.0.2');
    ok('a version newer than the offer is left out', flat(newer.releaseNotes).join() === '1.0.2//b', newer);
    ok(
        'no notes',
        offerNotes(undefined, '1.0.0').releaseNotes.length === 0 && offerNotes('', '1.0.0').releaseNotes.length === 0
    );
}

// ---- where the CHANGELOGs come from: dependencies, and dependencies of dependencies
{
    const root = mkdtempSync(join(process.env.RPF_TEST_TMP || tmpdir(), 'rpf-notes-'));
    /**
     * A package folder with a CHANGELOG.
     * @param dir the folder
     * @param name the npm name without scope
     */
    const pkg = (dir: string, name: string) => {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: `@quixomatic/${name}` }));
        writeFileSync(join(dir, 'CHANGELOG.md'), `# ${name}`);
    };
    const scope = (dir: string) => join(dir, 'node_modules', '@quixomatic');
    pkg(root, 'rpf-desktop');
    for (const name of ['rpf', 'rpf-core', 'rpf-forge']) pkg(join(scope(root), name), name);
    pkg(join(scope(join(scope(root), 'rpf')), 'rpf-mcp'), 'rpf-mcp');
    const found = readChangelogs(root);
    ok(
        'changelogs: found through the packages that depend on them',
        found['rpf-mcp'] === '# rpf-mcp' && found['rpf-cli'] === '# rpf' && found['rpf-desktop'] === '# rpf-desktop',
        found
    );
    ok('changelogs: a package that isn’t there has none', found['rpf-dev-host'] === undefined);
    rmSync(root, { recursive: true, force: true });
    ok(
        'changelogs: this checkout has all of them',
        APP_NOTES_PACKAGES.every((p) => readChangelogs()[p.repo])
    );
}

console.log(failures ? `\n${failures} FAILED` : '\nall passed');
process.exit(failures ? 1 : 0);
