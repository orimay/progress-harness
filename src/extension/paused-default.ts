/**
 * What the start/pause switch is at ACTIVATION, kept out of `index.ts` so it can be tested
 * without `vscode`.
 *
 * WHY IT IS ALWAYS PAUSED: opening the board is a read. The user opens the panel to look at the
 * backlog, to answer a parked question, or to continue work they left — none of which should hand
 * their working tree to a worker subprocess they never asked for. Work starts on an explicit
 * press of the board's "Continue work" action, and nothing else.
 *
 * WHY NOTHING IS REMEMBERED (the user's answer to question 49izvw2ae79j5s64wg6t / qn5ddje):
 * "Continue work" is valid for THIS session only. An earlier build persisted the switch per
 * workspace, so a workspace the user had once resumed began spawning as soon as the extension
 * activated — the one remaining way that merely opening the panel could start work. The user
 * chose "every session starts stopped" and explicitly accepted the extra press each time. So
 * there is no stored preference to resolve any more: activation is unconditionally paused, and
 * `applyPaused` keeps the switch in memory only.
 */

/**
 * The key an earlier build persisted the switch under, kept ONLY so activation can delete a value
 * left behind in an existing workspace. Nothing reads it as a preference — a stored `false` must
 * never look like a resume signal somebody forgot to honour.
 */
export const LEGACY_PAUSED_KEY = 'progressHarness.paused';

export interface PausedAtActivation {
  /** True = no worker will be spawned until the user presses "Continue work" in this session. */
  paused: boolean;
  /** Log-ready explanation of why, written for someone reading the output channel. */
  reason: string;
}

/** The switch every window opens with. Not a lookup: there is nothing to look up. */
export const PAUSED_AT_ACTIVATION: PausedAtActivation = {
  paused: true,
  reason:
    'every window opens stopped and nothing is remembered — press Continue work on the board to start this session',
};
