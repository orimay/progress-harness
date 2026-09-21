import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Everything guide-cli persists (the SurrealKV database, the presence heartbeat, the wizard lock,
 * the hooks' per-session counters) lives in `<root>/.guide/` — machine-local state, never source.
 * A committed `.guide/` would leak one machine's tracker into everyone else's checkout, so the
 * folder ships its own ignore file: a `.gitignore` containing `*` ignores the whole folder from
 * the inside, without touching the repo's own `.gitignore`.
 *
 * Every path that creates `.guide/` goes through this module instead of a bare `mkdirSync` — the
 * ones that want the folder call `ensureGuideDir`, the ones that make it while reaching for a
 * subfolder call `stampGuideIgnore` — so the ignore file appears the moment the folder does, no
 * matter which of them got there first. Existing folders (created before this
 * existed, ignored by hand) get one on the next guide-cli run, since presence is stamped on
 * every connect. Idempotent: an ignore file that is already there is left alone.
 */
export function ensureGuideDir(root: string): string {
  const dir = guideDirPath(root);
  if (!existsSync(dir)) {
    if (!creationAllowed)
      throw new GuideDirMissingError(
        `no tracker in ${root} — .guide/ is created only when you explicitly ask for one ` +
          '(pick a different root, or add a task here)',
        root,
      );
    mkdirSync(dir, { recursive: true });
  }
  stampGuideIgnore(root);
  return dir;
}

/**
 * Write the self-ignore beside an EXISTING `.guide/`, and never throw.
 *
 * Split out of `ensureGuideDir` because the folder is also created as a SIDE EFFECT, by paths that
 * want a subfolder of it: the checkspace copy pool and the exclusive-check note both `mkdirSync`
 * their own path with `recursive: true`, which brings `.guide/` into being without asking anyone.
 * Those cannot go through `ensureGuideDir` — a check run is not a request for a tracker, so the
 * creation gate would refuse them — but the folder they just made still has to be ignored. It is
 * the checkspace pool that makes this urgent rather than tidy: it rsyncs the whole tracked tree
 * into `.guide/checkspace/`, so an unignored `.guide/` does not leak a file or two, it offers the
 * repo thousands of them at once (task yr6lagahaxf3ejmzinq4, measured in apps/focus-assistant).
 */
export function stampGuideIgnore(root: string): void {
  try {
    const ignorePath = join(guideDirPath(root), '.gitignore');
    if (!existsSync(ignorePath)) writeFileSync(ignorePath, '*\n');
  } catch {
    // The folder is gone or unwritable. A missing ignore file is never a reason to fail the check
    // that created it — the same trade `learnRealTree` and `holdExclusive` already make.
  }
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
  stampGuideIgnore(root);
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

/**
 * THE GRACEFUL STOP. A flag file that means "quiesce at the next safe boundary": stop spawning
 * lane workers, let whatever is in flight run to its normal end, and allow the session to end
 * idle even while open tasks remain. It is a REQUEST, never a kill — nothing reads it mid-unit,
 * so the triage message and the task being worked right now still land their tracker writes.
 *
 * A FILE rather than a row, for the two properties the switch has to have: it can be flipped
 * (and read) when the daemon is down or wedged, which is exactly when someone reaches for a stop
 * button, and it costs no DB round-trip in the hook path that reads it on every turn. Same
 * `.guide/` sentinel shape as the change bell above. Persists until cleared: a graceful stop
 * outlives the session that asked for it, so tomorrow's run stays stopped until it is resumed.
 *
 * The state is reported by `counts --json` as `stop_requested`, which is how it reaches the
 * decision engine in `src/engine/` — the only side that spawns lanes — and how the webview's stop
 * button knows which way to point.
 */
export function stopRequestPath(root: string): string {
  return join(root, '.guide', 'stop-requested');
}

export function requestStop(root: string): void {
  writeFileSync(join(ensureGuideDir(root), 'stop-requested'), '');
}

/** Clears the request, so the next stop gate spawns lanes as normal again. Idempotent. */
export function clearStopRequest(root: string): void {
  rmSync(stopRequestPath(root), { force: true });
}

export function stopRequested(root: string): boolean {
  return existsSync(stopRequestPath(root));
}
