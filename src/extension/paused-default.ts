/**
 * What the start/pause switch is at ACTIVATION, kept out of `index.ts` so it can be tested
 * without `vscode`.
 *
 * WHY IT OPENS RUNNING (the user's message hpe08doll1rxg8duftau, 2026-09-26: "harness should no
 * longer be paused by default"): an earlier build opened every window stopped and made the user
 * press "Continue work" each session. That ruling is retired — a window now opens with automatic
 * spawning on, and "Pause" on the board is how the user stops it.
 *
 * WHY NOTHING IS REMEMBERED (the user's answer to question 49izvw2ae79j5s64wg6t / qn5ddje, still
 * in force): a press of Pause is valid for THIS session only, and `applyPaused` keeps the switch
 * in memory. There is no stored preference to resolve: every activation opens running.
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
 * The switch a window opens with, given how many live workers it took over from the previous
 * window (`adoptForeignWorkers`). Always running; the count only changes what the log says.
 */
export function pausedAtActivation(tookOver: number): PausedAtActivation {
  if (tookOver > 0) {
    return {
      paused: false,
      reason: `took over ${tookOver} running worker${tookOver === 1 ? '' : 's'} from the previous window, so this session carries on running — press Pause on the board to stop it`,
    };
  }
  return {
    paused: false,
    reason: 'every window opens running and nothing is remembered — press Pause on the board to stop this session',
  };
}
