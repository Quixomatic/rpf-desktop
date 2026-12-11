/**
 * Writes THIRD_PARTY_NOTICES.txt: the licenses of voice input's engine, whose native files this app ships (the build
 * puts the file in the app's resources folder). Read from the installed packages, so a version change shows up here.
 *
 *   bun run scripts/third-party-notices.ts          write the file
 *   bun run scripts/third-party-notices.ts --check  fail when it differs (test/voice.ts does the same)
 */
import { readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
/** The notices file. */
export const NOTICES_PATH = join(ROOT, 'THIRD_PARTY_NOTICES.txt');

/**
 * A text file with LF line ends, trimmed.
 * @param parts the path
 */
const text = (...parts: string[]) =>
    readFileSync(join(...parts), 'utf8')
        .replace(/\r\n/g, '\n')
        .trim();

/**
 * The notices, from the installed packages. Every platform package of transcribe-cpp carries the same license texts,
 * so any machine's install gives the same file.
 * @returns the file's text
 */
export function expectedNotices(): string {
    const engine = realpathSync(join(ROOT, 'node_modules', 'transcribe-cpp'));
    const koffi = realpathSync(join(ROOT, 'node_modules', 'koffi'));
    /** A package's version. */
    const version = (dir: string) => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version as string;
    // The installed platform package sits beside transcribe-cpp.
    const scope = join(dirname(engine), '@transcribe-cpp');
    const licenses = join(scope, readdirSync(scope)[0]!, 'licenses');
    const entries = [
        {
            name: `transcribe-cpp ${version(engine)}, with its native libraries for Windows x64 and macOS arm64`,
            url: 'https://github.com/handy-computer/transcribe.cpp',
            text: text(licenses, 'LICENSE'),
        },
        {
            name: 'ggml (ggml libraries, part of transcribe-cpp)',
            url: 'https://github.com/ggml-org/ggml',
            text: text(licenses, 'LICENSE.ggml'),
        },
        {
            name: 'miniz (inside the transcribe library)',
            url: 'https://github.com/richgel999/miniz',
            text: text(licenses, 'LICENSE.miniz'),
        },
        {
            name: 'Silero VAD (code inside the transcribe library; its model is downloaded, not shipped)',
            url: 'https://github.com/snakers4/silero-vad',
            text: text(licenses, 'LICENSE.silero_vad'),
        },
        {
            name: `koffi ${version(koffi)}, with its native add-on`,
            url: 'https://koffi.dev',
            text: text(koffi, 'LICENSE.txt'),
        },
        {
            name: 'node-addon-api (inside koffi)',
            url: 'https://github.com/nodejs/node-addon-api',
            text: text(koffi, 'vendor', 'node-addon-api', 'LICENSE.md'),
        },
        {
            name: 'node-api-headers (inside koffi)',
            url: 'https://github.com/nodejs/node-api-headers',
            text: text(koffi, 'vendor', 'node-api-headers', 'LICENSE'),
        },
    ];
    const rule = '='.repeat(78);
    return (
        [
            'Third-party software in React Portal Forge (desktop): the speech engine behind voice input.',
            '',
            "The app's own code is under the MIT license. Electron's and Chromium's licenses come with the app's files; the",
            'licenses of the packages bundled in the Forge server are in Settings › Open-source licenses.',
            '',
            'Speech models are not part of the app. They are downloaded from Hugging Face when you turn voice input on,',
            'each under its own license, which Settings › Voice shows beside the model.',
        ].join('\n') +
        entries.map((e) => `\n\n${rule}\n${e.name}\n${e.url}\n\n${e.text}`).join('') +
        '\n'
    );
}

if (import.meta.main) {
    const expected = expectedNotices();
    if (process.argv.includes('--check')) {
        if (readFileSync(NOTICES_PATH, 'utf8').replace(/\r\n/g, '\n') !== expected) {
            console.error('THIRD_PARTY_NOTICES.txt differs from the installed packages: run pnpm notices.');
            process.exit(1);
        }
        console.log('THIRD_PARTY_NOTICES.txt is up to date.');
    } else writeFileSync(NOTICES_PATH, expected);
}
