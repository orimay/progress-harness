/**
 * THE API WAS OVERLOADED — and the harness used to read the run it killed as an empty one.
 *
 * REPORTED 2026-10-24 by the supervisor: a task run wrote a failing test, a fix and docs, logged
 * each with `progress`, ran the suites green, and then died on the Claude CLI's
 * `API Error: 529 … overloaded_error` before it could `complete`. Its footprint was `logged`, so it
 * went to the judge as a worker that had "accomplished nothing".
 *
 * A 529 IS RETRIED, AFTER A PAUSE, UP TO A CAP. It says the provider is busy right now, not that the
 * task is wrong, and the next request usually gets through. Each try short of `OVERLOAD_TRIES` is
 * answered `crashed` by the lane: it waits `SERVER_ERROR_WAIT_MS.retry` and serves the subject again,
 * without counting an attempt or asking the judge. The run's work stays on the tracker, so the
 * retry resumes from its log.
 *
 * AT THE CAP IT IS AN INFRASTRUCTURE FAILURE, AND THE JUDGE IS TOLD SO. Unlike opencode's server
 * error (`server-error.ts`), a 529 often lands mid-work: there is a work log to read, and something
 * has to decide what the next run gets. So the judge does rule, but on `ExitFacts.overloaded`, which
 * opens its case file with what happened and points it at the work log the run wrote.
 */

import { SERVER_ERROR_WAIT_MS } from './server-error.ts';

/**
 * The CLI's own error line, never a worker's prose: `API Error: 529` at the start of a line, or the
 * API's `overloaded_error` type inside an error object. A worker that only QUOTES the words mid-line
 * (reading this very task, say) is not a 529.
 */
const OVERLOAD_LINE = /^\s*API Error:\s*529\b|"type"\s*:\s*"overloaded_error"/m;

/** Read the whole run: `claude -p` prints the error as its result on stdout, and on stderr. */
export function runOverloaded(result: { stdoutTail: string; ended?: string }): boolean {
  return OVERLOAD_LINE.test(`${result.stdoutTail}\n${result.ended ?? ''}`);
}

/** Tries on one subject that may end on a 529 before the last one goes to the judge. */
export const OVERLOAD_TRIES = 3;

/** The streak, per `lane:subject`. Not persisted: it is about the API right now. */
const overloadStreak = new Map<string, number>();

/** Forget the streak — the subject moved, or a run on it got through. */
export function clearOverloads(key: string): void {
  overloadStreak.delete(key);
}

export interface OverloadReading {
  /** 529s in a row on this subject, this one included. */
  streak: number;
  /** True: wait `waitMs` and serve the subject again. False: the cap is reached, the judge rules. */
  retry: boolean;
  /** The pause before the retry — the lane's `crashed` wait. */
  waitMs: number;
}

/**
 * Read one finished run. `undefined` — the ordinary answer — means it was not a 529, and the streak
 * is cleared because requests are getting through.
 */
export function readOverload(
  result: { stdoutTail: string; ended?: string },
  key: string,
): OverloadReading | undefined {
  if (!runOverloaded(result)) {
    clearOverloads(key);
    return undefined;
  }
  const streak = (overloadStreak.get(key) ?? 0) + 1;
  const retry = streak < OVERLOAD_TRIES;
  // The judge has the case from here; a later 529 starts a fresh round of retries.
  if (retry) overloadStreak.set(key, streak);
  else clearOverloads(key);
  return { streak, retry, waitMs: SERVER_ERROR_WAIT_MS.retry };
}

/** One sentence for the log and the activity feed. */
export function overloadLine(opts: { lane: string; subject?: string; streak: number }): string {
  const on = opts.subject ? ` on ${opts.subject}` : '';
  const head = `the ${opts.lane} run${on} died on the API's 529 (overloaded) — ${opts.streak} of ${OVERLOAD_TRIES} tries.`;
  if (opts.streak >= OVERLOAD_TRIES) {
    return `INFRASTRUCTURE FAILURE: ${head} The judge rules on it, told that the API failed the run and pointed at the work log it wrote.`;
  }
  return `${head} Not an attempt and not judged: the lane retries after ${Math.round(SERVER_ERROR_WAIT_MS.retry / 1000)}s, resuming from the run's work log.`;
}
