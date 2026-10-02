import { GuideError } from './guide.ts';

/**
 * WHY THE THING THE USER JUST DID DID NOT HAPPEN, in words they can act on.
 *
 * A refused `step` page throws `GuideError('guide-cli exited 2', 2, <the page text>)`. The message
 * is the exit code; the REASON is the output — "before task \"abc123\" not found", "both before and
 * after given", "this question is already answered". Reporting the message alone tells the user a
 * number, so the output wins whenever there is one.
 *
 * The page prints its refusal first and its usage hints after, and a banner is not a terminal: only
 * the leading lines are kept, which is the sentence that says what went wrong. The `STEP {…}` echo
 * a page opens with is the request, not the reason, so it does not take one of those lines.
 */
const KEPT_LINES = 3;

export function intentFailureMessage(err: unknown): string {
  if (err instanceof GuideError && err.output.trim()) {
    const lines = err.output
      .trim()
      .split('\n')
      .map(l => l.trim())
      .filter(l => l !== '' && !l.startsWith('STEP {'));
    return lines.slice(0, KEPT_LINES).join(' ');
  }
  return err instanceof Error ? err.message : String(err);
}

/**
 * A `loadTask` for a task the tracker does not hold — dropped, or never there. The link that asked
 * shows this in place of the row, so it is no reason to raise the board's banner.
 */
export class TaskNotFound extends Error {
  constructor(taskId: string) {
    super(`no task ${taskId} in this tracker`);
  }
}
