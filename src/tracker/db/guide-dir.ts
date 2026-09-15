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
  const dir = join(root, '.guide');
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
