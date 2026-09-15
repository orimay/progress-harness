import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Everything guide-cli persists (the SurrealKV database, the presence heartbeat, the wizard lock,
 * the hooks' per-session counters) lives in `<root>/.guide/` — machine-local state, never source.
 * A committed `.guide/` would leak one machine's tracker into everyone else's checkout, so the
 * folder ships its own ignore file: a `.gitignore` containing `*` ignores the whole folder from
 * the inside, without touching the repo's own `.gitignore`.
 *
 * Every path that creates `.guide/` goes through here instead of a bare `mkdirSync`, so the
 * ignore file appears the moment the folder does — and existing folders (created before this
 * existed, ignored by hand) get one on the next guide-cli run, since presence is stamped on
 * every connect. Idempotent: an ignore file that is already there is left alone.
 */
export function ensureGuideDir(root: string): string {
  const dir = guideDirPath(root);
  if (!existsSync(dir)) {
    if (!creationAllowed)
      throw new GuideDirMissingError(
        `no tracker in ${root} — .guide/ is created only when you explicitly ask for one ` +
          `(pick a different root, or add a task here)`,
        root,
      );
    mkdirSync(dir, { recursive: true });
  }
  const ignorePath = join(dir, '.gitignore');
  if (!existsSync(ignorePath)) writeFileSync(ignorePath, '*\n');
  return dir;
}

/** Where a folder's tracker WOULD live. Pure path arithmetic — reads nothing, creates nothing. */
export function guideDirPath(root: string): string {
  return join(root, '.guide');
}

/** Whether this folder already holds a tracker. The read every open/enumerate path uses instead of
 *  calling `ensureGuideDir` and finding out by having created one. */
export function hasGuideDir(root: string): boolean {
  return existsSync(guideDirPath(root));
}

/**
 * Thrown by `ensureGuideDir` when the folder has no tracker AND implicit creation is switched off.
 * Carries the folder so a caller can say WHICH one in a message the user can act on.
 */
export class GuideDirMissingError extends Error {
  constructor(
    message: string,
    readonly root: string,
  ) {
    super(message);
    this.name = 'GuideDirMissingError';
  }
}

/**
 * THE INTERLOCK behind "opening the board never mints a tracker".
 *
 * Creation used to be a side effect of connecting: `ensureGuideDir` is reached from the daemon
 * open, the namespace/port registry, the presence stamp and the transcript sweep, so merely
 * pointing the runtime at a folder created `.guide/` there. For the CLI that is right — you ran a
 * command in that folder, you meant it. For a GUI it is not: the panel opens on whatever folder
 * VSCode happens to have open, and that is a read, not a request for a new tracker.
 *
 * So the gate defaults to OPEN (the CLI keeps behaving exactly as before) and the extension host
 * closes it at activation. With it closed, any path that would have created a tracker as a side
 * effect fails loudly with `GuideDirMissingError` instead of succeeding quietly in the wrong
 * folder — and the one path that is allowed to create goes through `createGuideDir`.
 */
let creationAllowed = true;

export function setGuideDirCreation(allowed: boolean): void {
  creationAllowed = allowed;
}

/** Whether implicit creation is currently permitted. For tests and diagnostics. */
export function guideDirCreationAllowed(): boolean {
  return creationAllowed;
}

/**
 * Create a tracker in `root` BECAUSE THE USER ASKED — the only path that may do so while the gate
 * is closed. Idempotent, and returns the folder either way, so the caller can log the exact path
 * it just brought into existence.
 */
export function createGuideDir(root: string): string {
  const dir = guideDirPath(root);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const ignorePath = join(dir, '.gitignore');
  if (!existsSync(ignorePath)) writeFileSync(ignorePath, '*\n');
  return dir;
}

/**
 * The doorbell for the PUSH channel (`guide push-notice`). Parallel triage stamps a change notice
 * on the task somebody is executing right now; the harness hook that delivers it runs before EVERY
 * tool call, so it cannot afford to open the tracker each time just to learn there is nothing to
 * say. This file is the cheap "there is something pending" flag — one `test -f` in the common case.
 * The database stays the source of truth: the file only decides whether it is worth looking.
 */
export function changeBellPath(root: string): string {
  return join(root, '.guide', 'change-notice-pending');
}

export function ringChangeBell(root: string): void {
  writeFileSync(join(ensureGuideDir(root), 'change-notice-pending'), '');
}

/** Rung once, answered once: cleared by the same call that hands the notice over. */
export function clearChangeBell(root: string): void {
  rmSync(changeBellPath(root), { force: true });
}
