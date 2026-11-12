import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, relative } from 'node:path';
import { NEVER_COPIED, trackedFiles } from './checkspace.ts';
import { stampGuideIgnore } from './db/guide-dir.ts';

/**
 * WHAT DID THIS TASK CHANGE? USER, 2026-11-11: the validation gate checks every file a task
 * changed against a guide, so the tracker finds the list itself instead of trusting memory.
 *
 * At claim the tree is stamped (path → size:mtime); at completion it is compared. The VCS file
 * list defines the tree when there is one; without it, a walk skipping dependency, build and VCS
 * folders. Another lane editing the same tree meanwhile shows up too — the builder trims it.
 * The first stamp of a task wins, so a resumed claim does not forget the earlier edits.
 */

const SKIP = () => new Set(NEVER_COPIED);

function walk(root: string): string[] {
  const skip = SKIP();
  const out: string[] = [];
  const visit = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (skip.has(e.name)) continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) visit(p);
      else if (e.isFile()) out.push(relative(root, p));
    }
  };
  visit(root);
  return out;
}

function snapshot(root: string): Record<string, string> {
  const files = trackedFiles(root) ?? walk(root);
  const out: Record<string, string> = {};
  for (const f of files) {
    try {
      const st = statSync(join(root, f));
      out[f] = `${st.size}:${Math.round(st.mtimeMs)}`;
    } catch {}
  }
  return out;
}

const stampPath = (root: string, task: string) =>
  join(root, '.guide', 'stamps', `${task.replace(/^task:⟨?|⟩$/g, '')}.json`);

/** Stamp the tree for `task` unless it already has a stamp. */
export function stampTree(root: string, task: string): void {
  const p = stampPath(root, task);
  if (existsSync(p)) return;
  mkdirSync(join(root, '.guide', 'stamps'), { recursive: true });
  stampGuideIgnore(root);
  writeFileSync(p, JSON.stringify(snapshot(root)));
}

/** Files added, edited or removed since `task` was stamped, sorted; null when it never was. */
export function changedSince(root: string, task: string): null | string[] {
  let before: Record<string, string>;
  try {
    before = JSON.parse(readFileSync(stampPath(root, task), 'utf8')) as Record<string, string>;
  } catch {
    return null;
  }
  const now = snapshot(root);
  const changed = new Set<string>();
  for (const [f, s] of Object.entries(now)) if (before[f] !== s) changed.add(f);
  for (const f of Object.keys(before)) if (!(f in now)) changed.add(f);
  return [...changed].sort();
}

/** Forget the stamp once the task is done. */
export function dropStamp(root: string, task: string): void {
  rmSync(stampPath(root, task), { force: true });
}
