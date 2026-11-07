import { type BoardOwnership, Ownership } from '../shared/protocol.ts';

/**
 * WHAT A BLOCKED BOARD SAYS — the words, kept out of the component so they can be read and proven
 * without a renderer (this tree has no component renderer under the test runner; see the test config).
 *
 * Four states, three of which block the board, and each of them is a different thing that happened
 * to the person reading it:
 *   · `blocked`  — they opened a second window on a folder another window is working. Nothing has
 *                  happened to them; they are being told why this board is not theirs to drive, and
 *                  offered the one act that changes it.
 *   · `yielding` — they were working the folder and somebody at ANOTHER window asked for it. They
 *                  pressed nothing, so the screen has to say what happened and who did it, and then
 *                  say what it is waiting for before the hand-off finishes.
 *   · `waiting`  — they pressed **Take over** and it is in progress. No button: it has been
 *                  pressed, and pressing it again would do nothing.
 *
 * The SECOND line under each heading is the host's own sentence (`BoardOwnership.detail`), which
 * carries the live part — how many workers are still finishing, whether the other window has
 * answered. This file carries only what does not change.
 */
export const OWNERSHIP_COPY: Record<Ownership, { heading: string; hint: string }> = {
  [Ownership.owner]: {
    heading: 'This window is working this folder',
    hint: 'Nothing is blocked.',
  },
  [Ownership.blocked]: {
    heading: 'Another editor window is working this folder',
    hint: 'Only one window may run workers in a folder at a time, so this board does not drive anything. Take over moves the work here: the other window stops, and this board unblocks once the workers it started have finished.',
  },
  [Ownership.yielding]: {
    heading: 'Another window asked to take this folder over',
    hint: 'Work here is paused — no new worker starts. A worker already running is not cut off: it finishes what it is doing, and the folder moves to the other window after it has. You can take the folder back from there.',
  },
  [Ownership.waiting]: {
    heading: 'Taking this folder over',
    hint: 'The other window has been asked to stop. This board stays blocked until the workers it started have actually exited — two windows running in one folder is exactly what this prevents.',
  },
};

/** Is the whole board blocked? An absent rollup is NOT blocked: a board that blocked itself on a
 *  missing field would be a window unable to work a folder nobody else has. */
export function isBlocked(ownership: BoardOwnership | undefined): boolean {
  return ownership !== undefined && ownership.state !== Ownership.owner;
}

/** Is **Take over** the thing to press? Only on `blocked` — `waiting` has already pressed it, and
 *  `yielding` is the window being taken FROM, which gets its button back once the hand-off lands. */
export function canTakeOver(ownership: BoardOwnership | undefined): boolean {
  return ownership?.state === Ownership.blocked;
}

export const TAKE_OVER_TITLE =
  'Move the work to this window. The other window stops taking new work immediately; a worker it already started is left to finish rather than being cut off mid-edit, and this board unblocks once that worker has exited.';
