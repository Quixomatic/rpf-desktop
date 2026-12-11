import { compareVersions } from '@quixomatic/rpf-core/update/update-check.ts';
import { ITEM_LENGTH_LIMIT, shortenItem, type ReleaseNotes } from '@quixomatic/rpf-core/update/release-notes.ts';

/**
 * Release notes for the update offer. electron-updater hands over the GitHub release's body: HTML from the releases
 * Atom feed (GitHub's rendering of the Markdown), or Markdown as written, and with fullChangelog a list of bodies.
 *
 * Our bodies (scripts/release-notes.ts) hold several versions, the offered one first, each under a heading with its
 * version and date, with a heading per product part below it. This splits a body back into those versions and sections,
 * every item one line of inline Markdown (bold, `code`, links) for the page to render. Other bodies still read as one
 * release: GitHub's generated boilerplate ("What's changed", "Full Changelog" and compare links, the "New
 * Contributors" section) is dropped.
 */

/** Releases kept at most; the rest are counted. */
const VERSION_LIMIT = 6;
/** Items kept per release. A cap for a body that isn't ours; our own have fewer. */
const ITEM_LIMIT = 60;
/** Characters per item: the notes' own limit, with room for the escapes this adds. */
const ITEM_LENGTH = ITEM_LENGTH_LIMIT + 40;

/** The few named entities GitHub's feed uses; numeric ones are decoded generically. */
const NAMED_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** One line of a body: a heading or an item, as inline Markdown. */
interface Line {
    heading: boolean;
    text: string;
}

/**
 * Decodes `&name;`, `&#123;` and `&#x7b;`. Anything unknown or out of range stays as written.
 * @param text the text
 */
function decodeEntities(text: string): string {
    return text.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (whole, body: string) => {
        if (body[0] !== '#') return NAMED_ENTITIES[body] ?? whole;
        const hex = body[1] === 'x' || body[1] === 'X';
        const code = parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
        return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    });
}

/**
 * A code span holding the text, whatever backticks are in it.
 * @param code the code
 */
function codeSpan(code: string): string {
    const text = code.replace(/\s+/g, ' ');
    if (!text.trim()) return '';
    if (!text.includes('`')) return `\`${text}\``;
    return `\`\` ${text} \`\``;
}

/** The opening tags that end the line before them and start a new one. */
const BLOCK_TAGS = new Set(['p', 'div', 'li', 'ul', 'ol', 'blockquote', 'pre', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
/** Inline tags and their Markdown mark. */
const MARKS: Record<string, string> = { strong: '**', b: '**', em: '*', i: '*' };

/**
 * An HTML body's lines, its bold, code and links turned back into Markdown.
 * @param html GitHub's rendering of a release body
 */
function htmlLines(html: string): Line[] {
    const lines: Line[] = [];
    let text = '';
    let heading = false;
    /** The text of the code element being read, or null outside one. */
    let code: string | null = null;
    let href = '';
    const flush = () => {
        const line = text.replace(/\s+/g, ' ').trim();
        if (line) lines.push({ heading, text: line });
        text = '';
        heading = false;
    };
    for (const m of html.matchAll(/<(\/?)([a-z][a-z0-9]*)\b([^>]*)>|[^<]+|</gi)) {
        const tag = m[2]?.toLowerCase();
        if (!tag) {
            const decoded = decodeEntities(m[0]);
            // Characters GitHub shows as they are must not turn into marks or tags when the page renders the Markdown.
            if (code !== null) code += decoded;
            else text += decoded.replace(/[\\`*<[]/g, '\\$&');
            continue;
        }
        const closing = m[1] === '/';
        if (tag === 'code') {
            if (!closing) code = '';
            else if (code !== null) {
                text += codeSpan(code);
                code = null;
            }
        } else if (tag === 'br') text += ' ';
        else if (MARKS[tag]) text += MARKS[tag];
        else if (tag === 'a') {
            if (!closing) {
                href = decodeEntities(/\bhref="(https?:\/\/[^"\s()]+)"/i.exec(m[3] ?? '')?.[1] ?? '');
                if (href) text += '[';
            } else if (href) {
                text += `](${href})`;
                href = '';
            }
        } else if (BLOCK_TAGS.has(tag)) {
            flush();
            if (!closing && /^h[1-6]$/.test(tag)) heading = true;
        }
    }
    flush();
    return lines;
}

/**
 * A Markdown body's lines: wrapped lines joined, list marks gone.
 * @param markdown the body as written
 */
function markdownLines(markdown: string): Line[] {
    const lines: Line[] = [];
    let open = false;
    for (const raw of markdown.split(/\r?\n/)) {
        const line = raw.trim().replace(/\s+/g, ' ');
        const heading = /^#{1,6} (.*)$/.exec(line);
        const item = /^(?:[-*+]|\d+[.)]) (.*)$/.exec(line);
        if (!line) open = false;
        else if (heading) {
            lines.push({ heading: true, text: heading[1]! });
            open = false;
        } else if (open && !item) lines[lines.length - 1]!.text += ` ${line}`;
        else {
            lines.push({ heading: false, text: item ? item[1]! : line });
            open = true;
        }
    }
    return lines;
}

/** A version heading, with its date when it has one. */
const VERSION_HEADING = /^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?: \((\d{4}-\d{2}-\d{2})\))?$/;

/** What a line means for the notes. */
type LineKind = 'keep' | 'skip' | 'stop';

/**
 * Sorts a line: part of the notes, boilerplate to skip, or the start of a part that isn't notes.
 * @param line the line
 */
function classify(line: Line): LineKind {
    const plain = line.text
        .replace(/[*_`#]/g, '')
        .trim()
        .toLowerCase();
    if (plain === 'new contributors' || plain === 'full changelog') return 'stop';
    if (plain === '' || plain === "what's changed" || plain === 'whats changed') return 'skip';
    // Compare links in either form; without its link the footer is just "full changelog: a...b".
    if (plain.startsWith('compare: ') || plain.includes('/compare/')) return 'skip';
    if (/^full changelog: \S+\.\.\.\S+$/.test(plain)) return 'skip';
    return 'keep';
}

/**
 * Splits a release body into versions and their sections.
 * @param body HTML or Markdown
 * @param version the version the body belongs to, for a body without version headings
 */
function versionsOf(body: string, version: string): ReleaseNotes[] {
    // GitHub's HTML starts with a block element; a Markdown body may name tags anywhere.
    const lines = /^\s*<[a-z]/i.test(body) ? htmlLines(body) : markdownLines(body);
    const versioned = lines.some((l) => l.heading && VERSION_HEADING.test(l.text));
    const out: ReleaseNotes[] = versioned ? [] : [{ version, sections: [], totalItems: 0 }];
    let stopped = false;
    let title = '';
    for (const line of lines) {
        const heading = line.heading ? VERSION_HEADING.exec(line.text) : null;
        if (heading) {
            out.push({
                version: heading[1]!,
                ...(heading[2] ? { releasedAt: heading[2] } : {}),
                sections: [],
                totalItems: 0,
            });
            stopped = false;
            title = '';
            continue;
        }
        const current = out[out.length - 1];
        // Before the first version heading (a note about a test build) and after a stop, nothing is a change.
        if (!current || stopped) continue;
        const kind = classify(line);
        if (kind === 'stop') stopped = true;
        if (kind !== 'keep') continue;
        if (line.heading) {
            title = line.text;
            continue;
        }
        current.totalItems++;
        if (current.totalItems > ITEM_LIMIT) continue;
        let section = current.sections.find((s) => s.title === title);
        if (!section) current.sections.push((section = { title, items: [] }));
        section.items.push(shortenItem(line.text, ITEM_LENGTH));
    }
    return out;
}

/** electron-updater's per-release entry (fullChangelog). */
interface ReleaseEntry {
    version: string;
    note?: string | null;
}

/**
 * Whether a value is a per-release entry.
 * @param value one element of the list
 */
function isReleaseEntry(value: unknown): value is ReleaseEntry {
    if (!value || typeof value !== 'object') return false;
    const { version, note } = value as { version?: unknown; note?: unknown };
    return typeof version === 'string' && (note == null || typeof note === 'string');
}

/**
 * electron-updater takes a plain-string body from the Atom entry it names in releaseName, which is the newest entry,
 * not necessarily the offered release (when that one is off the feed's first page). Such notes would describe another
 * version: they are used only when releaseName names the offered version.
 * @param info the update-available info
 * @returns the notes, or undefined when they belong to another release
 */
export function notesForOffer(info: { version: string; releaseNotes?: unknown; releaseName?: string | null }): unknown {
    const { version, releaseNotes, releaseName } = info;
    if (typeof releaseNotes !== 'string' || !releaseName) return releaseNotes;
    // The version as a whole word ("v1.2.3", "Forge 1.2.3"), not as part of "1.2.30" or "11.2.3".
    const quoted = version.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
    const named = new RegExp(`(?:^|[^\\w.-])v?${quoted}(?![\\w.-])`).test(releaseName);
    return named ? releaseNotes : undefined;
}

/**
 * The offer's release notes for the page, newest version first: at most VERSION_LIMIT versions that have something to
 * say, and how many more were left out.
 * @param releaseNotes electron-updater's notes: one body, or a list of per-release entries
 * @param offeredVersion the offered version
 * @param releaseDate the feed's date for the offered version, when the notes don't have one
 */
export function offerNotes(
    releaseNotes: unknown,
    offeredVersion: string,
    releaseDate?: string
): { releaseNotes: ReleaseNotes[]; omittedReleaseCount: number } {
    let found: ReleaseNotes[] = [];
    if (typeof releaseNotes === 'string') found = versionsOf(releaseNotes, offeredVersion);
    else if (Array.isArray(releaseNotes)) {
        // Each release's own body may repeat the versions before it: the first mention of a version is enough.
        for (const entry of releaseNotes.filter(isReleaseEntry))
            for (const v of versionsOf(entry.note ?? '', entry.version))
                if (!found.some((f) => f.version === v.version)) found.push(v);
    }
    const shown = found
        .filter((v) => v.totalItems > 0 && compareVersions(v.version, offeredVersion) <= 0)
        .map((v) =>
            v.version === offeredVersion && !v.releasedAt && releaseDate ? { ...v, releasedAt: releaseDate } : v
        );
    return {
        releaseNotes: shown.slice(0, VERSION_LIMIT),
        omittedReleaseCount: Math.max(0, shown.length - VERSION_LIMIT),
    };
}
