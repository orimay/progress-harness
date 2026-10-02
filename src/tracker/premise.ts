import { statSync } from 'node:fs';
import { isAbsolute, join, normalize, relative } from 'node:path';
import { msOf, type TaskRecord } from './db/schema.ts';

/**
 * IS THE PROBLEM THIS TASK DESCRIBES STILL THERE?
 *
 * A task is written against the tree as it stood when it was triaged. The code it is about can move
 * under it — refactored, fixed by another task, deleted — and a worker that starts it later works
 * from a premise nobody re-read: it fixes what is already fixed, or chases a done-when that a later
 * edit now fails for an unrelated reason. Re-checking the premise on EVERY start costs a whole
 * investigation per run for a task nothing touched, so the check is asked for only when something
 * did move.
 *
 * What the task is about is `files`: every file the triager read to understand the problem, and
 * every one a worker adds while confirming it. Every file read before triage is older than the
 * triage itself, so the triage time is the stamp, and each confirmation moves it to that moment. A
 * listed file written after the stamp, or gone, means the premise may be stale. No VCS is needed:
 * it is file mtimes only.
 */

/**
 * `files` as given by a triager or worker, as root-relative paths, each once. Absolute paths under
 * `root` are made relative; anything that resolves outside `root` is dropped.
 */
export function normalizeFiles(root: string, files: readonly string[]): string[] {
  const out = new Set<string>();
  for (const raw of files) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const rel = normalize(relative(root, isAbsolute(trimmed) ? trimmed : join(root, trimmed)));
    if (rel === '.' || rel.startsWith('..') || isAbsolute(rel)) continue;
    out.add(rel);
  }
  return [...out];
}

/**
 * `files` entries that are not files under `root`: outside it, or missing. A task is about the
 * folder its tracker lives in; a triager that names `tools/progress-harness/...` from a
 * sibling app's root has filed it against the wrong project (`fjnij8v89hh6c57c0b8u`).
 */
export function filesNotUnderRoot(root: string, files: readonly string[]): string[] {
  return files
    .map(raw => raw.trim())
    .filter(raw => {
      if (!raw) return false;
      const rel = normalize(relative(root, isAbsolute(raw) ? raw : join(root, raw)));
      return rel === '.' || rel.startsWith('..') || isAbsolute(rel) || mtimeOf(root, rel) === undefined;
    });
}

/** The mtime of a listed file, or undefined when it is gone. */
function mtimeOf(root: string, rel: string): number | undefined {
  try {
    return Math.round(statSync(join(root, rel)).mtimeMs);
  } catch {
    return undefined;
  }
}

/** A listed file written after the premise was last confirmed — `at` undefined when it is gone. */
export interface MovedFile {
  path: string;
  at?: number;
}

/**
 * The task's files that moved after its stamp: written since, newest first, then the gone ones.
 * Never confirmed = measured from triage, which is when the task was created.
 */
export function premiseMoved(root: string, task: TaskRecord): MovedFile[] {
  const files = task.files ?? [];
  if (files.length === 0) return [];
  const since = task.premise_at ?? msOf(task.created_at);
  const moved: MovedFile[] = [];
  for (const path of files) {
    const at = mtimeOf(root, path);
    if (at === undefined || at > since) moved.push({ path, at });
  }
  return moved.sort((a, b) => (b.at ?? -1) - (a.at ?? -1));
}

/** What `start` prints when the premise may be stale: which files moved, and the two ways out. */
export function premiseLines(sid: string, moved: readonly MovedFile[]): string[] {
  if (moved.length === 0) return [];
  const shown = moved.slice(0, 5);
  return [
    '',
    `PREMISE CHECK FIRST — ${moved.length} file(s) this task is about changed after it was last confirmed:`,
    ...shown.map(f => `  ${f.path} (${f.at === undefined ? 'gone' : `written ${new Date(f.at).toISOString()}`})`),
    ...(moved.length > shown.length ? [`  … and ${moved.length - shown.length} more`] : []),
    'Before any other work, check that the problem this task describes still exists in the current code.',
    `  Still there: {"page":"enrich","task":"${sid}","premise":"holds","note":"<what you checked and saw>","files":["<any other file you read for it>"]} — records it and stamps the task, then carry on.`,
    `  Gone or changed: rewrite the ask with {"page":"revise","task":"${sid}",...}, or close it with {"page":"complete","task":"${sid}",...} citing what now satisfies it.`,
  ];
}
