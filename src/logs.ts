import { appendFileSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The desktop log: one file a day in the rpf home (`logs/desktop-<date>.log`, .plans/forge-desktop.md §4.2), the main
 * process's lines and the server child's output. Old days are removed at start. Electron-free (tests).
 */

/** How many days of desktop logs stay. */
export const LOG_KEEP_DAYS = 14;

/** File names this module owns (other logs in the folder, such as rpf's update logs, are never touched). */
const LOG_NAME = /^desktop-(\d{4}-\d{2}-\d{2})\.log$/;

/**
 * Today's log file name.
 * @param now the date
 */
export function logFileName(now = new Date()): string {
    return `desktop-${now.toISOString().slice(0, 10)}.log`;
}

/**
 * The desktop logs older than the keep window.
 * @param names the folder's file names
 * @param now today
 * @param keepDays how many days stay (today included)
 * @returns the names to remove
 */
export function staleLogs(names: string[], now = new Date(), keepDays = LOG_KEEP_DAYS): string[] {
    const cutoff = new Date(now.getTime() - (keepDays - 1) * 86_400_000).toISOString().slice(0, 10);
    return names.filter((n) => {
        const m = LOG_NAME.exec(n);
        return !!m && m[1]! < cutoff;
    });
}

/** A line logger bound to a folder. */
export interface DesktopLog {
    /** The logs folder (Help › Open Logs Folder). */
    dir: string;
    /** Today's file. */
    file: string;
    /** Appends one line (timestamped); never throws. */
    write(line: string): void;
}

/**
 * Opens the desktop log and prunes old days.
 * @param dir the logs folder (`<rpf home>/logs`)
 * @param echo also print each line (unpackaged runs)
 * @returns the logger
 */
export function openDesktopLog(dir: string, echo: boolean): DesktopLog {
    try {
        mkdirSync(dir, { recursive: true });
        for (const n of staleLogs(readdirSync(dir))) rmSync(join(dir, n), { force: true });
    } catch {
        // A read-only home only costs the log.
    }
    const log: DesktopLog = {
        dir,
        file: join(dir, logFileName()),
        write(line) {
            const text = `${new Date().toISOString()} ${line}`;
            if (echo) process.stdout.write(text + '\n');
            // A run that passes midnight moves to the next day's file.
            log.file = join(dir, logFileName());
            try {
                appendFileSync(log.file, text + '\n');
            } catch {
                // As above.
            }
        },
    };
    return log;
}
