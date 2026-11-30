import type { DesktopUpdateChannel, DesktopUpdateReleaseNote } from './update-machine.ts';

/**
 * The offered release's notes as the page shows them (after the reference app's updates/releaseNotes.ts): GitHub's
 * release body (HTML from the atom feed, or Markdown) reduced to a few plain items per release.
 */

/** One release's notes as electron-updater reports them (fullChangelog gives a list). */
interface ElectronReleaseNoteInfo {
    readonly version: string;
    readonly note: string | null | undefined;
}

/**
 * Whether a value is one release's notes.
 * @param value anything
 */
function isElectronReleaseNoteInfo(value: unknown): value is ElectronReleaseNoteInfo {
    if (typeof value !== 'object' || value === null) return false;
    const candidate = value as { readonly version?: unknown; readonly note?: unknown };
    return (
        typeof candidate.version === 'string' &&
        (typeof candidate.note === 'string' || candidate.note === null || candidate.note === undefined)
    );
}

const MAX_RELEASE_NOTE_GROUPS = 6;
const MAX_RELEASE_NOTE_ITEMS_PER_GROUP = 8;
const MAX_RELEASE_NOTE_ITEM_LENGTH = 220;

const HTML_ENTITY_REPLACEMENTS: ReadonlyMap<string, string> = new Map([
    ['amp', '&'],
    ['apos', "'"],
    ['gt', '>'],
    ['lt', '<'],
    ['nbsp', ' '],
    ['quot', '"'],
]);

/**
 * A numeric entity's character (or the entity unchanged when it is out of range).
 * @param codePoint the code point
 * @param entity the entity's text
 */
function decodeCodePoint(codePoint: number, entity: string): string {
    if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) {
        return `&${entity};`;
    }
    return String.fromCodePoint(codePoint);
}

/**
 * One entity's text.
 * @param entity the name or number between `&` and `;`
 */
function decodeHtmlEntity(entity: string): string {
    const named = HTML_ENTITY_REPLACEMENTS.get(entity);
    if (named) return named;
    if (entity.startsWith('#x')) {
        return decodeCodePoint(Number.parseInt(entity.slice(2), 16), entity);
    }
    if (entity.startsWith('#')) {
        return decodeCodePoint(Number.parseInt(entity.slice(1), 10), entity);
    }
    return `&${entity};`;
}

/**
 * Decodes the HTML entities in a text.
 * @param input the text
 */
function decodeHtmlEntities(input: string): string {
    return input.replace(/&([a-zA-Z]+|#\d+|#x[0-9a-fA-F]+);/g, (_, entity: string) => decodeHtmlEntity(entity));
}

/**
 * HTML and Markdown links to plain lines (bold kept as `**` when asked).
 * @param input the note
 * @param keepBold keep `**bold**`
 */
function stripMarkup(input: string, keepBold = false): string {
    const markdown = decodeHtmlEntities(
        input
            .replace(/<br\s*\/?>/gi, '\n')
            .replace(/<li\b[^>]*>/gi, '\n- ')
            .replace(/<h([1-6])\b[^>]*>/gi, (_, level: string) => `\n${'#'.repeat(Number(level))} `)
            .replace(/<\/(?:p|div|li|h[1-6]|ul|ol|blockquote)>/gi, '\n')
            .replace(/<\/?(?:strong|b)\b[^>]*>/gi, '**')
            .replace(/<[^>]*>/g, '')
            .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    );
    return keepBold ? markdown : markdown.replace(/\*\*([^*]+)\*\*/g, '$1');
}

/**
 * Shortens a long item.
 * @param item the item
 */
function truncateReleaseNoteItem(item: string): string {
    if (item.length <= MAX_RELEASE_NOTE_ITEM_LENGTH) return item;
    return `${item
        .slice(0, MAX_RELEASE_NOTE_ITEM_LENGTH - 3)
        .replace(/\p{Surrogate}$/u, '')
        .trimEnd()}...`;
}

/**
 * A line without Markdown marks, lowercased, for comparisons.
 * @param line the line
 */
function normalizeReleaseNoteLine(line: string): string {
    return line
        .toLowerCase()
        .replace(/[*_`#]/g, '')
        .trim();
}

/**
 * GitHub's generated headings and footers, which aren't notes.
 * @param line the line
 */
function isIgnoredReleaseNoteLine(line: string): boolean {
    const normalized = normalizeReleaseNoteLine(line);
    return (
        normalized === '' ||
        normalized === "what's changed" ||
        normalized === 'whats changed' ||
        normalized.startsWith('compare: ') ||
        normalized.includes('/compare/') ||
        // The feed's HTML footer loses its compare URL to stripMarkup, leaving only the range.
        /^full changelog: \S+\.\.\.\S+$/.test(normalized)
    );
}

type ExtractedReleaseNoteItems = Omit<DesktopUpdateReleaseNote, 'version' | 'releasedAt'>;

/**
 * A highlights paragraph followed by a list of fixes.
 * @param summary the summary part of the note
 */
function extractReleaseNoteSummary(summary: string): ExtractedReleaseNoteItems {
    let stats: string | undefined;
    let footer: string | undefined;
    const intro: string[] = [];
    const items: string[] = [];
    for (const rawLine of stripMarkup(summary, true).split('\n')) {
        const line = rawLine
            .trim()
            .replace(/\s+/g, ' ')
            .replace(/\s*\((?:#\d+(?:,\s*)?)+\)\.?$/, '')
            .trim();
        const plain = line.replace(/\*\*([^*]+)\*\*/g, '$1');
        if (/^### Plus \d+ more /.test(plain)) {
            footer = plain.slice(4);
            continue;
        }
        if (plain === '' || /^#{1,6}\s+/.test(plain)) continue;
        if (stats === undefined && /^v\S+ · /.test(plain)) {
            stats = plain.slice(plain.indexOf(' · ') + 3);
            continue;
        }
        if (/^[-*]\s+/.test(line)) {
            items.push(line.replace(/^[-*]\s+/, ''));
        } else {
            intro.push(plain);
        }
    }
    return {
        items,
        totalItems: items.length + intro.length,
        ...(intro.length > 0 ? { intro: intro.join(' ') } : {}),
        ...(stats ? { stats } : {}),
        ...(footer ? { footer } : {}),
    };
}

/**
 * A note's items (the last ones when there are many).
 * @param note the note
 */
function extractReleaseNoteItems(note: string | null | undefined): ExtractedReleaseNoteItems {
    if (!note) return { items: [], totalItems: 0 };

    // Generated summaries fold GitHub's full list under this exact <details> block.
    const summaryEnd = note.search(/<details>\s*<summary>\s*Full changelog\s*<\/summary>/i);
    if (summaryEnd >= 0) return extractReleaseNoteSummary(note.slice(0, summaryEnd));
    const items: string[] = [];
    let totalItems = 0;
    for (const rawLine of stripMarkup(note).split('\n')) {
        const item = rawLine
            .trim()
            .replace(/^[-*]\s+/, '')
            .replace(/^\d+[.)]\s+/, '')
            .replace(/\s+/g, ' ');
        const normalized = normalizeReleaseNoteLine(item);
        if (normalized === 'new contributors' || normalized === 'full changelog') break;
        if (/^#{1,6}\s+/.test(item)) continue;
        if (isIgnoredReleaseNoteLine(item)) continue;
        totalItems += 1;
        items.push(truncateReleaseNoteItem(item));
        if (items.length > MAX_RELEASE_NOTE_ITEMS_PER_GROUP) items.shift();
    }
    return { items: items.toReversed(), totalItems };
}

/**
 * When a release came out: the feed dates only the offered version.
 * @param version the release
 * @param offeredVersion the offered release
 * @param releaseDate the feed's date for the offered one
 */
function resolveReleasedAt(version: string, offeredVersion: string, releaseDate?: string): string | undefined {
    if (version === offeredVersion && releaseDate) return releaseDate;
    return undefined;
}

/** Notes for the offer, and how many releases were left out. */
interface NormalizedDesktopUpdateReleaseNotes {
    readonly releaseNotes: DesktopUpdateReleaseNote[];
    readonly omittedReleaseCount: number;
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Untagged notes come from the feed entry named by releaseName, which is the newest entry when the offered release is
 * not on the feed's first page. Keep them only when that entry is the offered one.
 * @param info the update info
 * @returns the notes to use
 */
export function releaseNotesOfOfferedVersion(info: {
    readonly version: string;
    readonly releaseNotes?: unknown;
    readonly releaseName?: string | null | undefined;
}): unknown {
    if (typeof info.releaseNotes !== 'string' || !info.releaseName) return info.releaseNotes;
    const namesVersion = new RegExp(`(?:^|[^\\w.-])v?${escapeRegExp(info.version)}(?![\\w.-])`);
    return namesVersion.test(info.releaseName) ? info.releaseNotes : undefined;
}

/**
 * electron-updater's notes (a string, or a list with fullChangelog) as the page's release-note groups.
 * @param releaseNotes the notes
 * @param fallbackVersion the offered version (a plain string's version)
 * @param _channel the feed channel (stable only for now; the reference app filters the other track's notes)
 * @param releaseDate the offered release's date
 */
export function normalizeDesktopUpdateReleaseNotes(
    releaseNotes: unknown,
    fallbackVersion: string,
    _channel: DesktopUpdateChannel,
    releaseDate?: string
): NormalizedDesktopUpdateReleaseNotes {
    const rawNotes =
        typeof releaseNotes === 'string'
            ? [{ version: fallbackVersion, note: releaseNotes }]
            : Array.isArray(releaseNotes)
              ? releaseNotes.filter(isElectronReleaseNoteInfo)
              : [];

    const normalizedNotes = rawNotes.flatMap((entry) => {
        const note = extractReleaseNoteItems(entry.note);
        if (note.totalItems === 0 && !note.stats) return [];
        const releasedAt = resolveReleasedAt(entry.version, fallbackVersion, releaseDate);
        return [
            {
                version: entry.version,
                ...note,
                ...(releasedAt ? { releasedAt } : {}),
            },
        ];
    });

    return {
        releaseNotes: normalizedNotes.slice(0, MAX_RELEASE_NOTE_GROUPS),
        omittedReleaseCount: Math.max(0, normalizedNotes.length - MAX_RELEASE_NOTE_GROUPS),
    };
}
