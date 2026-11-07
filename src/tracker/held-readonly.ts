import { type Footprint, formatFootprint, treeFootprint } from './footprint.ts';

/**
 * READ-ONLY WORK IN A HELD LANE.
 *
 * While a check holds the real tree, a lane may still survey, plan and read. A toolset alone does
 * not prove the work only read — a shell can always write — so the tree is fingerprinted before
 * and after, and any difference fails the run. No fingerprint (no file list) means read-only
 * cannot be proven, so that fails too.
 */
export interface ReadOnlyRun<T> {
  ok: boolean;
  result?: T;
  before: Footprint | null;
  after: Footprint | null;
  /** Why the run failed; absent when it passed. */
  reason?: string;
}

export async function runReadOnly<T>(root: string, work: () => Promise<T> | T): Promise<ReadOnlyRun<T>> {
  const before = treeFootprint(root);
  const result = await work();
  const after = treeFootprint(root);
  if (!before || !after)
    return { ok: false, result, before, after, reason: 'no tree fingerprint here, so read-only cannot be proven' };
  if (before.digest !== after.digest)
    return {
      ok: false,
      result,
      before,
      after,
      reason: `tree fingerprint changed during read-only run (${formatFootprint(before)} → ${formatFootprint(after)}): the work wrote to the tree`,
    };
  return { ok: true, result, before, after };
}
