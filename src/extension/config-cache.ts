/**
 * A VALUE THAT IS RE-READ ON A CONFIG EVENT, NOT ON EVERY TRACKER WRITE.
 *
 * The board's settings half — profiles, roles, accounts, model rosters, the tracker-root list —
 * comes from `vscode.workspace.getConfiguration` and from SYNCHRONOUS directory reads on the
 * extension host thread (`discoverAccounts`, `enumerateRoots`, `hasGuideDir`). None of it can be
 * changed by a tracker write, and yet a single `task.work_log` line rebuilt all of it: while a
 * worker runs, that is several full config+disk passes a second on the thread the whole editor UI
 * shares.
 *
 * Both doors are kept open on purpose:
 *   - `invalidate()` for the changes the host KNOWS about — a settings write, a root switch, model
 *     discovery settling. These are exact, and take effect on the next read.
 *   - a TTL for the ones nobody tells us about: a `.guide/` folder created by another process is
 *     supposed to appear in the root picker without a window reload, and no event fires for it.
 *     Short enough that the picker still feels live, long enough that a busy lane stops paying for
 *     it on every row it writes.
 */
export interface Cached<T> {
  /** `key` is what the value is ABOUT — the tracker root here. A different key is a different
   *  answer, so it is recomputed whatever the TTL says; a root switch can never serve the previous
   *  folder's accounts, profiles and picker list for as long as the window lasts. */
  read: (key?: unknown) => T;
  /** The last value computed, whatever its key and age; never computes. For a frame that must
   *  paint now and is corrected by a fresh read right behind it. */
  peek: () => T | undefined;
  invalidate: () => void;
}

export function cachedFor<T>(
  ttlMs: number,
  compute: () => T,
  now: () => number = () => Date.now(),
): Cached<T> {
  let held: undefined | { at: number; key: unknown; value: T };
  return {
    read: (key?: unknown) => {
      const at = now();
      if (held && held.key === key && at - held.at < ttlMs) return held.value;
      const value = compute();
      held = { at, key, value };
      return value;
    },
    peek: () => held?.value,
    invalidate: () => {
      held = undefined;
    },
  };
}
