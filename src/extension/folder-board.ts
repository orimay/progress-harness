import type { BoardSnapshot } from '../shared/protocol.ts';

/**
 * WHAT THE BOARD PAINTS AROUND A FOLDER SWITCH. Every tab renders one snapshot, so a frame that
 * belongs to the folder the user just left keeps that folder's tasks and inbox on screen under the
 * new folder's tab — the 2026-09-30 report. These rules decide, per frame, that only the active
 * folder's data is ever posted.
 */

/**
 * The frame to paint the moment `root` is picked: what its live session last read, with the tab
 * strip as it is now, or — a folder never read in this window — `pending`, a board with none of the
 * tracker lists for `root` that says it is still reading.
 */
export function switchBoard(
  last: BoardSnapshot | undefined,
  pending: BoardSnapshot,
): BoardSnapshot {
  if (!last || last.root !== pending.root) return pending;
  return { ...last, tabs: pending.tabs, error: pending.error };
}

/** Whether a finished read may paint: only a read of the folder the board is pointed at now. */
export function mayPaint(read: BoardSnapshot, activeRoot: string): boolean {
  return read.root === activeRoot;
}

/**
 * The frame for a read that failed: the active folder's own board — its last read, or blank when
 * it has none — carrying the reason. Posting nothing would leave whatever is on screen, which after
 * a switch is the previous folder's lists, up for good.
 */
export function failedBoard(
  last: BoardSnapshot | undefined,
  pending: BoardSnapshot,
  error: string,
): BoardSnapshot {
  if (last && last.root === pending.root) return { ...switchBoard(last, pending), error };
  const { trackerPending: _, ...blank } = pending;
  return { ...blank, connected: false, error };
}

/**
 * BACKGROUND PRELOAD: read every folder but `active`, one at a time, each after the host has had a
 * turn, so a later switch paints from that folder's last read at once. A failed read is skipped:
 * the switch then reads it as before.
 */
export async function preloadFolders(
  roots: readonly string[],
  active: string,
  read: (root: string) => Promise<unknown>,
): Promise<void> {
  for (const root of roots) {
    if (root === active) continue;
    await new Promise(resolve => setImmediate(resolve));
    await read(root).catch(() => undefined);
  }
}

/**
 * A TRACKER WRITE IN ONE FOLDER: the opened folder repaints; a folder not open has its whole board
 * re-read behind, so its last read stays current and a switch to it paints the live state at once
 * (user, 2026-11-24). A failed background read is dropped: the switch reads it as before.
 */
export async function onFolderWrite(
  active: boolean,
  io: { paint: () => Promise<unknown>; readBehind: () => Promise<unknown> },
): Promise<void> {
  if (active) await io.paint();
  else await io.readBehind().catch(() => undefined);
}
