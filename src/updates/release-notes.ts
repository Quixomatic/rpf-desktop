import type { ReleaseNoteGroup } from './update-machine.ts';

/**
 * Release notes for the update offer. electron-updater hands over a GitHub release body: HTML from the releases Atom
 * feed, or Markdown, and with fullChangelog a list of them. The page shows a few short plain lines per release, so this
 * flattens the markup, drops GitHub's generated boilerplate (headings, "Full Changelog" and compare links, the "New
 * Contributors" section) and caps everything.
 */

/** Releases shown at most; the rest are counted. */
const GROUP_LIMIT = 6;
/** Items kept per release (the newest ones). */
const ITEM_LIMIT = 8;
/** Characters per item, ellipsis included. */
const ITEM_LENGTH_LIMIT = 220;

/** The few named entities GitHub's feed uses; numeric ones are decoded generically. */
const NAMED_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** Block-level HTML that ends a line. */
const BLOCK_END = /<\/(?:p|div|li|ul|ol|blockquote|h[1-6])\s*>/gi;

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
 * One release body as plain lines: list items become `- ` lines, headings stay `#` lines (so they can be skipped),
 * emphasis, tags and link targets go.
 * @param body HTML or Markdown
 */
function toPlainLines(body: string): string[] {
    const text = body
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<li(?:\s[^>]*)?>/gi, '\n- ')
        .replace(/<h([1-6])(?:\s[^>]*)?>/gi, (_m, level: string) => `\n${'#'.repeat(+level)} `)
        .replace(BLOCK_END, '\n')
        .replace(/<[^>]+>/g, '')
        // [label](url) keeps the label.
        .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
        .replace(/\*\*([^*]+)\*\*/g, '$1');
    return decodeEntities(text).split('\n');
}

/**
 * A line ready to show: list marker and numbering gone, whitespace collapsed.
 * @param line a plain line
 */
function cleanItem(line: string): string {
    return line
        .trim()
        .replace(/^(?:[-*]\s+)?(?:\d+[.)]\s+)?/, '')
        .replace(/\s+/g, ' ');
}

/**
 * The line without Markdown punctuation, lowercased, to recognize GitHub's generated lines.
 * @param line a cleaned line
 */
function comparable(line: string): string {
    return line
        .replace(/[*_`#]/g, '')
        .trim()
        .toLowerCase();
}

/** What a line means for the list. */
type LineKind = 'item' | 'skip' | 'stop';

/**
 * Sorts a cleaned line: an item, boilerplate to skip, or the start of a section that ends the list.
 * @param line a cleaned line
 */
function classify(line: string): LineKind {
    const plain = comparable(line);
    // GitHub's generated notes end with these; nothing after them is a change.
    if (plain === 'new contributors' || plain === 'full changelog') return 'stop';
    if (plain === '' || /^#{1,6}\s/.test(line)) return 'skip';
    if (plain === "what's changed" || plain === 'whats changed') return 'skip';
    // Compare links in either form; once the link markup is gone, the footer is just "full changelog: a...b".
    if (plain.startsWith('compare: ') || plain.includes('/compare/')) return 'skip';
    if (/^full changelog: \S+\.\.\.\S+$/.test(plain)) return 'skip';
    return 'item';
}

/**
 * Cuts an item to the length limit on a whole character (a dangling half of a surrogate pair would render as junk).
 * @param item the item
 */
function shorten(item: string): string {
    if (item.length <= ITEM_LENGTH_LIMIT) return item;
    const cut = item.slice(0, ITEM_LENGTH_LIMIT - 3).replace(/[\ud800-\udbff]$/, '');
    return `${cut.trimEnd()}...`;
}

/**
 * One release body's items, newest first (GitHub lists changes oldest first), at most ITEM_LIMIT, plus how many there
 * were in all.
 * @param body the release body
 */
function itemsOf(body: string): { items: string[]; totalItems: number } {
    const all: string[] = [];
    for (const raw of toPlainLines(body)) {
        const line = cleanItem(raw);
        const kind = classify(line);
        if (kind === 'stop') break;
        if (kind === 'item') all.push(shorten(line));
    }
    return { items: all.slice(-ITEM_LIMIT).reverse(), totalItems: all.length };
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
 * The offer's release notes as the page's groups: at most GROUP_LIMIT releases that have something to say, and how
 * many more were left out.
 * @param releaseNotes electron-updater's notes: one body, or a list of per-release entries
 * @param offeredVersion the offered version (a single body belongs to it)
 * @param releaseDate the feed's date for the offered version
 */
export function releaseNoteGroups(
    releaseNotes: unknown,
    offeredVersion: string,
    releaseDate?: string
): { releaseNotes: ReleaseNoteGroup[]; omittedReleaseCount: number } {
    let entries: ReleaseEntry[] = [];
    if (typeof releaseNotes === 'string') entries = [{ version: offeredVersion, note: releaseNotes }];
    else if (Array.isArray(releaseNotes)) entries = releaseNotes.filter(isReleaseEntry);

    const groups: ReleaseNoteGroup[] = [];
    for (const entry of entries) {
        const { items, totalItems } = itemsOf(entry.note ?? '');
        if (totalItems === 0) continue;
        const group: ReleaseNoteGroup = { version: entry.version, items, totalItems };
        if (entry.version === offeredVersion && releaseDate) group.releasedAt = releaseDate;
        groups.push(group);
    }
    return {
        releaseNotes: groups.slice(0, GROUP_LIMIT),
        omittedReleaseCount: Math.max(0, groups.length - GROUP_LIMIT),
    };
}
