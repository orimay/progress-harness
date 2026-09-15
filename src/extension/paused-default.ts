/**
 * The start/pause switch's DEFAULT, kept out of `index.ts` so it can be tested without `vscode`.
 *
 * WHY THE DEFAULT IS PAUSED: opening the board is a read. The user opens the panel to look at the
 * backlog, to answer a parked question, or to continue work they left — none of which should hand
 * their working tree to a worker subprocess they never asked for. Work starts on an explicit
 * press of the board's "Continue work" action, and nothing else.
 *
 * NEVER-SET vs STORED-FALSE: `workspaceState.get(KEY, false)` cannot tell them apart, which is why
 * this function takes `boolean | undefined` and the caller must read the key WITHOUT a default.
 * `undefined` means this workspace has never had the switch touched -> PAUSED (the new default).
 * A stored `true`/`false` is the user's own past press in THIS workspace and is honoured as-is, so
 * flipping the default never overrides a choice somebody already made.
 */

/** Persisted in `workspaceState` — per workspace, not global. See the scope note in `index.ts`. */
export const PAUSED_KEY = 'progressHarness.paused';

export interface PausedDefault {
  /** True = no worker will be spawned until the user presses "Continue work". */
  paused: boolean;
  /** True when the value came from this workspace's stored preference rather than the default. */
  restored: boolean;
  /** Log-ready explanation of which of the three cases this was. */
  reason: string;
}

/**
 * Resolve the switch at activation from the RAW stored value (read with no fallback).
 * `undefined` -> paused by default; a stored boolean wins over the default either way.
 */
export function resolvePaused(stored: boolean | undefined): PausedDefault {
  if (stored === undefined) {
    return {
      paused: true,
      restored: false,
      reason:
        'no stored preference in this workspace — opening the board never starts a worker by itself',
    };
  }
  return {
    paused: stored,
    restored: true,
    reason: stored
      ? 'restored from this workspace — you paused the lanes here'
      : 'restored from this workspace — you pressed Continue work here',
  };
}
