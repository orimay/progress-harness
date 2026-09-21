import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { trackedFiles } from './checkspace.ts';

/**
 * WAS THE TREE STILL THE SAME ONE WHEN THE VALIDATOR LOOKED AT IT?
 *
 * The validate lane's whole worth is that a second pair of eyes re-ran the check. But the two runs
 * happen minutes apart, and the task lane keeps working the whole time — so the validator can
 * quite easily re-run a check against a tree that has moved under it since the builder stamped its
 * completion. When that happens the verdict is about something else: a green that belongs to
 * nobody's work, or a red the builder never caused. Nothing in the receipt said which of those it
 * was, because nothing recorded the state of the tree at the moment of the claim.
 *
 * A footprint is that record. It is taken when the builder completes, stored on the task, and
 * taken again when the validator rules — and the two are printed side by side. It does NOT stop
 * the validator: parallel lanes mean the tree legitimately moves, and a lane that refused to rule
 * on a moved tree would refuse almost always. It tells it, which is what a reader needs to weigh a
 * verdict.
 *
 * WHAT IS IN IT: every file the tree's own VCS tracks, by path, size and mtime — the cheapest
 * digest that notices an edit without reading gigabytes. It does NOT hash contents: a change that
 * restores a file byte-for-byte, same size, same timestamp, reads as no change. That is a known
 * and accepted blind spot, and the honest description of it is "nothing has been touched", which
 * is what the line says.
 *
 * NO VCS, NO FOOTPRINT. Without `jj` or `git` there is no definition of "the tree" that excludes
 * build output, and a digest over a `dist/` folder changes on every build for no reason worth
 * reporting. `null` is returned instead, and the receipt says freshness could not be established
 * rather than inventing a number that means nothing.
 */
export interface Footprint {
  /** Short hex of the digest — long enough to read and compare by eye, never a security claim. */
  digest: string;
  /** How many tracked files went into it, so a wildly different count is visible as such. */
  files: number;
}

/** The tree as of now, or null when nothing defines what "the tree" is here. */
export function treeFootprint(root: string): Footprint | null {
  const files = trackedFiles(root);
  if (!files) return null;
  const hash = createHash('sha256');
  let counted = 0;
  for (const rel of files.slice().sort()) {
    let size = -1;
    let mtime = -1;
    try {
      const st = statSync(join(root, rel));
      size = st.size;
      mtime = Math.round(st.mtimeMs);
    } catch {
      // A tracked file that is not there is itself a fact about the tree, and it is the SAME fact
      // on both sides of a comparison — recorded as the -1/-1 pair rather than skipped, so a file
      // appearing or vanishing moves the digest.
    }
    hash.update(`${rel}\0${size}\0${mtime}\n`);
    counted += 1;
  }
  return { digest: hash.digest('hex').slice(0, 12), files: counted };
}

/** How a footprint is stored on the task row and read back — one string, its own parser. */
export function formatFootprint(fp: Footprint): string {
  return `${fp.digest}/${fp.files}`;
}

/** The stored form back into a footprint, or null for anything this module did not write. */
export function parseFootprint(stored: string | undefined): Footprint | null {
  if (!stored) return null;
  const [digest, files] = stored.split('/');
  if (!digest || !files) return null;
  const count = Number.parseInt(files, 10);
  return Number.isFinite(count) ? { digest, files: count } : null;
}

/**
 * The one line the validator reads about freshness, in the words a reader needs.
 *
 * `stamped` is what the builder's completion recorded; `now` is what this call measured. Either
 * can be absent — an older task carries no footprint at all, and a tree under no VCS yields none —
 * and saying so plainly is the point: "not established" must never look like "unchanged".
 */
export function freshnessLine(stamped: Footprint | null, now: Footprint | null): string {
  if (!stamped)
    return 'Tree freshness: not established — this task was completed without a footprint, so there is nothing to compare against. Judge the artifact itself.';
  if (!now)
    return `Tree freshness: cannot be checked here — the tree has no jj/git file list, so no footprint can be taken now (at completion it was ${formatFootprint(stamped)}).`;
  if (stamped.digest === now.digest)
    return `Tree freshness: UNCHANGED since this was completed (${formatFootprint(now)}) — what you are judging is what was stamped.`;
  return (
    `Tree freshness: the tree has MOVED since this was completed (${formatFootprint(stamped)} → ${formatFootprint(now)}). ` +
    'Another lane has been working. A green here may belong to somebody else’s change and a red may not be this task’s fault — read what moved before you rule.'
  );
}
