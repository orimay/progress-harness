/**
 * THE ONE WAIT LEFT IN THE LANES, and what killed the other ones.
 *
 * The history in one paragraph. All three lanes used to COUNT attempts and latch: three
 * back-to-back tries that moved nothing and the lane went `held` until a human pressed "Look
 * again" (user ruling, 2026-09-20: the cap decides nothing, it only puts sticks in the wheels).
 * That cap was replaced by a growing backoff — and the backoff was wrong for the same reason, as
 * the user put it the next day: skipping time to what end? Nothing about a run that did nothing
 * changes because the lane sat out twenty seconds. The task comes back to the same wall, later.
 *
 * WHAT ACTUALLY DECIDES IS THE JUDGE (`supervisor.ts`). It already ruled on a LIVE worker that had
 * gone quiet; it now also rules on a worker that EXITED having done nothing (`ruleOnExit`), which
 * is the event the cap and then the backoff were standing in for. It can hand the task straight
 * back, write into its context what the next worker has to deal with first, split it, or freeze it
 * with a question for the user — all of which change something. A delay changes nothing.
 *
 * So the only wait that survives is this one: the floor for when the judge itself could not rule —
 * no profile bound to any lane, the CLI missing, the ruling unreadable. Flat, not growing: it is
 * not a punishment that escalates, it is the interval at which a lane re-asks a question nobody
 * could answer. And it is a re-look, never a give-up.
 */

/**
 * How long a lane waits before trying again when NO ruling could be had.
 *
 * A minute, because the things that make a judge unavailable are things a person fixes in the
 * Profiles tab while looking at the board — and a lane that comes back a minute after the fix
 * feels self-healing, while one that comes back in five looks broken.
 */
export const NO_RULING_WAIT_MS = 60_000;

/**
 * How long a lane waits on a hold NOTHING WILL REPORT: an unbound profile, a spawn that would not
 * start. Longer than the floor above, because there is a person in the loop and a `retry()` button
 * that skips it — this is only so the lane heals by itself if nobody presses anything.
 */
export const UNATTENDED_HOLD_MS = 300_000;

/** "5s" / "2m" — for the one sentence the board paints while a lane is waiting. */
export function waitInWords(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.round(seconds / 60)}m`;
}
