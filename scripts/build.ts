/**
 * Builds the desktop app's main process and preload into dist-electron/ (CommonJS, as Electron loads them), with
 * forge-core's lock and rpf's hand-off client bundled in (the same source files rpf uses, so the app and npm rpf can't
 * disagree about the lock). Electron itself stays external.
 *
 *   bun run build
 */
import { build } from 'esbuild';
import { rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CORE = resolve(ROOT, '..', 'forge-core', 'src');

rmSync(join(ROOT, 'dist-electron'), { recursive: true, force: true });
const common = {
    bundle: true,
    platform: 'node' as const,
    format: 'cjs' as const,
    target: 'node24',
    external: ['electron'],
    sourcemap: true,
    logLevel: 'info' as const,
    // rpf's sources import forge-core by package name (a workspace alias, not an installed package).
    alias: { '@quixomatic/forge-core': CORE },
};
await build({
    ...common,
    entryPoints: [join(ROOT, 'src', 'main.ts')],
    outfile: join(ROOT, 'dist-electron', 'main.cjs'),
});
await build({
    ...common,
    entryPoints: [join(ROOT, 'src', 'preload.ts')],
    outfile: join(ROOT, 'dist-electron', 'preload.cjs'),
});
