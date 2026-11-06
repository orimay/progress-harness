import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stampGuideIgnore } from './db/guide-dir.ts';
import { CHECK_TIMEOUT_MS } from './gate.ts';

/**
 * THE WINDOW A CHECK THAT CANNOT BE ISOLATED GETS.
 *
 * Most checks run in a private copy of the tree, so nobody editing the real one can affect them
 * (`checkspace.ts`). Some cannot: a check that reaches a container, a port, a database socket or a
 * browser is bound to the real paths and to the one port this machine has, so it runs in the tree
 * itself. While it does, a worker started on another task edits the files under it — and the red
 * that comes back is about the edit, not about the work.
 *
 * The answer is NOT a lock. Nothing here can lock the user's own editor, and a mutex between lanes
 * would cost throughput for a collision that is usually not happening. What CAN be held is the one
 * thing the harness owns outright: the next spawn. A running worker is never interrupted; the lane
 * simply does not start ANOTHER one while an exclusive check is in its window.
 *
 * This module is the note the two halves pass: the tracker (inside the worker) writes it before
 * such a check and removes it after, and the harness reads it before it spawns.
 *
 * EVERY UNCERTAINTY RESOLVES TO "NOT HELD". An unreadable note, a note from a process that has
 * since died, a note older than a check could possibly run — all read as no hold, because a stuck
 * note would stop the lane forever and a missed one costs a single check its clean window.
 */
export interface ExclusiveHold {
  /** The command that claimed the window, for the line the board shows a human. */
  cmd: string;
  /** The process running it — the hold dies with it, whatever it managed to write. */
  pid: number;
  /** How long it has held the window, so a reader can see a run that is dragging. */
  ageMs: number;
}

/** A note older than a check could possibly still be running is not a hold, it is litter. */
const STALE_MS = CHECK_TIMEOUT_MS + 60_000;

function noteFile(root: string): string {
  return join(root, '.guide', 'exclusive-check');
}

/**
 * Claim the window for `cmd`, and hand back the release. The release is called from a `finally`
 * and must never throw: losing the note costs nothing but an early spawn, while throwing here
 * would lose the check's own verdict.
 */
export function holdExclusive(root: string, cmd: string): () => void {
  const file = noteFile(root);
  try {
    mkdirSync(join(root, '.guide'), { recursive: true });
    // `recursive: true` may have just created `.guide/` — stamp its self-ignore, or the note and
    // everything the tracker writes beside it shows up as new files in the repo.
    stampGuideIgnore(root);
    writeFileSync(file, JSON.stringify({ at: Date.now(), cmd, pid: process.pid }));
  } catch {
    // A window that cannot be claimed is the behaviour that existed before this file: the check
    // runs anyway, and may be raced. Never a reason to fail the check.
    return () => undefined;
  }
  return () => {
    try {
      rmSync(file, { force: true });
    } catch {
      // Left behind, it expires — see STALE_MS and the liveness check below.
    }
  };
}

/** Is a process alive? Signal 0 is the ask-don't-send probe; EPERM means alive but not ours. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** The live hold on this tree, or null — which is also the answer to every doubt. */
export function exclusiveHold(root: string, now = Date.now()): ExclusiveHold | null {
  const file = noteFile(root);
  if (!existsSync(file)) return null;
  let note: { at?: unknown; cmd?: unknown; pid?: unknown };
  try {
    note = JSON.parse(readFileSync(file, 'utf8')) as typeof note;
  } catch {
    return null;
  }
  const at = typeof note.at === 'number' ? note.at : null;
  const pid = typeof note.pid === 'number' ? note.pid : null;
  const cmd = typeof note.cmd === 'string' ? note.cmd : null;
  if (at === null || pid === null || cmd === null) return null;
  const ageMs = now - at;
  if (ageMs < 0 || ageMs > STALE_MS) return null;
  if (!alive(pid)) return null;
  return { ageMs, cmd, pid };
}
