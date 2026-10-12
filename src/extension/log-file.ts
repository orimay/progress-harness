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
import { AsyncLocalStorage } from 'node:async_hooks';
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { mkdir, rename, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';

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

/**
 * QUEUED, WRITTEN ONCE PER TICK OFF THE EVENT LOOP. A stat, a mkdir and an append per line, all
 * blocking, cost ~10 ms a line in the real window and 251 ms of `activate()` (harness.log,
 * 2026-10-06). The line keeps the time it was logged; `flushLogLines` writes the rest on exit.
 */
const pending: { file: string; text: string }[] = [];
let writing = false;
/** The batch the async writer took and has not started appending yet. `flushLogLines` writes it
 *  too: a line taken off `pending` would otherwise be invisible to a flush until its await ends. */
let held = new Map<string, string>();
/** The async context this module loaded in, which no caller's work has entered. The writer runs in
 *  it: scheduled in the caller's, it would be timed as that caller's own block (startup-timing.ts),
 *  and a preempted `appendFileSync` under CPU load read as 112 ms of the extension's code. */
const outside = AsyncLocalStorage.snapshot();

export function appendLogLine(line: string): void {
  if (!file) return;
  pending.push({ file, text: `${new Date().toISOString()} ${line}\n` });
  if (!writing) {
    writing = true;
    outside(() => setImmediate(() => void writePending()));
  }
}

/** Write every queued line now, blocking — for process exit and for tests that read the file. */
export function flushLogLines(): void {
  const taken = [...held, ...takePending()];
  held.clear();
  for (const [path, text] of taken) {
    try {
      rollIfBigSync(path);
      mkdirSync(dirname(path), { recursive: true });
      appendFileSync(path, text);
    } catch {
      // Deliberately silent — see the file comment.
    }
  }
}
process.on('exit', flushLogLines);

async function writePending(): Promise<void> {
  try {
    for (held = takePending(); held.size > 0; held = takePending()) {
      for (const path of [...held.keys()]) {
        try {
          await rollIfBig(path);
          await mkdir(dirname(path), { recursive: true });
          const text = held.get(path);
          if (text === undefined) continue; // A flush wrote it meanwhile.
          // Taken and written in one synchronous step: an awaited append would leave the batch in
          // neither `held` nor the file, where a flush can neither see it nor wait for it.
          held.delete(path);
          appendFileSync(path, text);
        } catch {
          // Deliberately silent — see the file comment.
        }
      }
    }
  } finally {
    writing = false;
  }
}

/** The queued text per file, in logged order, and the queue emptied. */
function takePending(): Map<string, string> {
  const byFile = new Map<string, string>();
  for (const { file: path, text } of pending.splice(0)) byFile.set(path, (byFile.get(path) ?? '') + text);
  return byFile;
}

async function rollIfBig(path: string): Promise<void> {
  try {
    if ((await stat(path)).size < MAX_BYTES) return;
    await rename(path, `${path}.1`);
  } catch {
    // No file yet (the normal first call), or no permission to roll: either way, just append.
  }
}

function rollIfBigSync(path: string): void {
  try {
    if (statSync(path).size < MAX_BYTES) return;
    renameSync(path, `${path}.1`);
  } catch {
    // As `rollIfBig`.
  }
}
