/**
 * What the start/pause switch is at ACTIVATION, kept out of `index.ts` so it can be tested
 * without `vscode`.
 *
 * WHY IT OPENS RUNNING (the user's message hpe08doll1rxg8duftau, 2026-09-26: "harness should no
 * longer be paused by default"): an earlier build opened every window stopped and made the user
 * press "Continue work" each session. That ruling is retired — a window now opens with automatic
 * spawning on, and "Pause" on the board is how the user stops it.
 *
 * WHY A PAUSE THAT WAS ON STAYS ON (the user's message 3gnly2mbiq9wcgcp9mnb, 2026-09-28: "pause is
 * default if before window reload it was on pause already"): the remembered state is the
 * tracker's `.guide/stop-requested` sentinel, which the board's Pause and the terminal's
 * `guide pause` both write and Continue work / `guide resume` both delete. No separate preference
 * is stored — a folder whose sentinel is gone opens running.
 */

/**
 * The key an earlier build persisted the switch under, kept ONLY so activation can delete a value
 * left behind in an existing workspace. Nothing reads it as a preference — a stored `true` must
 * never look like a pause somebody forgot to honour.
 */
export const LEGACY_PAUSED_KEY = 'progressHarness.paused';

export interface PausedAtActivation {
  /** True = no worker will be spawned until the user presses "Continue work" in this session. */
  paused: boolean;
  /** Log-ready explanation of why, written for someone reading the output channel. */
  reason: string;
}

/**
 * The switch a window opens with, given whether the folder's stop sentinel is on disk and how
 * many live workers it took over from the previous window (`adoptForeignWorkers`). A standing
 * pause wins; otherwise running, and the count only changes what the log says.
 */
export function pausedAtActivation(tookOver: number, stopRequested: boolean): PausedAtActivation {
  if (stopRequested) {
    return {
      paused: true,
      reason:
        'the folder was paused before this window opened (.guide/stop-requested is on disk), so it stays paused — press Continue work on the board or run `guide resume` to start it',
    };
  }
  if (tookOver > 0) {
    return {
      paused: false,
      reason: `took over ${tookOver} running worker${tookOver === 1 ? '' : 's'} from the previous window, so this session carries on running — press Pause on the board to stop it`,
    };
  }
  return {
    paused: false,
    reason: 'the folder was not paused before this window opened, so it opens running — press Pause on the board to stop it',
  };
}

/**
 * What an ownership turn does to the switch (msg:fk2xfmwv61jln43g7j0o, 2026-10-26: a folder's lanes
 * "may not start"). A folder this window does not own is paused; that pause is lifted when the
 * window turns owner — but only a pause the ownership turn made, never one the user did.
 */
export function ownershipSwitch(now: {
  owner: boolean;
  paused: boolean;
  pausedByOwnership: boolean;
}): 'none' | 'pause' | 'resume' {
  if (!now.owner) return now.paused ? 'none' : 'pause';
  return now.paused && now.pausedByOwnership ? 'resume' : 'none';
}
