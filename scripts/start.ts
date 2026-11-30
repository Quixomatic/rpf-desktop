/**
 * Starts the unpacked app from dist-electron/ with this package's Electron (dev runs and the D0 spike). Extra
 * arguments go to Electron. The rpf home is RPFORGE_HOME when set, as everywhere in rpf.
 *
 *   bun run start
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
// The electron package's main export is the path of its downloaded binary.
const electron = createRequire(import.meta.url)('electron') as string;
const env = { ...process.env };
// A shell that itself runs as Node would turn the app into plain Node.
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(electron, [join(ROOT, 'dist-electron', 'main.cjs'), ...process.argv.slice(2)], {
    stdio: 'inherit',
    env,
});
child.on('exit', (code) => process.exit(code ?? 0));
