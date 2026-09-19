/**
 * THE LOG THAT SURVIVES THE WINDOW.
 *
 * Everything the host knew about itself lived in one `OutputChannel`, which is cleared by a reload
 * and cannot be read at all once VS Code is closed. USER REPORT, 2026-09-19: the board went empty
 * (no counts, no tasks, no questions) and there was nothing left to look at afterwards — the state
 * that explained it had already been thrown away. So every line `log()` writes is also appended
 * here, next to the tracker it is about.
 *
 * It is a diagnostic, not a feature: it never throws, and a filesystem that refuses the write just
 * loses the line. A log that can take the extension host down is worse than no log.
 */
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** Rolled at 2 MB into ONE previous file: enough to hold the run before the one being debugged,
 *  bounded enough that it can never quietly eat a project folder. */
const MAX_BYTES = 2_000_000;

let file: null | string = null;

/** Point the log at the tracker the board is reading. Called on every snapshot — cheap, and it
 *  follows the root picker, so the log always sits beside the tracker whose story it tells. */
export function setLogFileRoot(root: string): void {
  file = join(root, '.guide', 'harness.log');
}

/** For tests and for the line the host prints at activation: where the lines are going. */
export function logFilePath(): null | string {
  return file;
}

export function appendLogLine(line: string): void {
  if (!file) return;
  try {
    rollIfBig(file);
    mkdirSync(join(file, '..'), { recursive: true });
    appendFileSync(file, `${new Date().toISOString()} ${line}\n`);
  } catch {
    // Deliberately silent — see the file comment.
  }
}

function rollIfBig(path: string): void {
  try {
    if (statSync(path).size < MAX_BYTES) return;
    renameSync(path, `${path}.1`);
  } catch {
    // No file yet (the normal first call), or no permission to roll: either way, just append.
  }
}
