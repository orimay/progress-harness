import { intentFailureMessage, TaskNotFound } from './intent-failure.ts';
import { ownTime } from './startup-timing.ts';

/**
 * THE ONE `onDidReceiveMessage` LISTENER BOTH BOARDS USE.
 *
 * A board intent that fails has to end up somewhere the user is looking. `handleIntent` answers
 * the SENDER (`intentFailed`/`error`) and writes the output channel, then rethrows — the sticky
 * board line, and the `error` frame that reaches the OTHER board too, is `reportBoardIssue`, and
 * only the caller can add it.
 *
 * It was wired twice, and the two copies disagreed: the activity-bar view reported, the panel
 * caught and threw the error away under a comment asserting it had already been reported. So the
 * same createTask failure was a visible line in the sidebar and silence in the panel. There is one
 * listener now, so the two cannot drift again.
 */
export function intentListener<TIntent extends { type: string }>(
  handle: (msg: TIntent) => Promise<void>,
  report: (message: string) => void,
): (msg: TIntent) => void {
  return msg => {
    void ownTime(() => handle(msg)).catch((err: unknown) => {
      // Already answered to the sender as `intentFailed`, which shows it where the link was.
      if (err instanceof TaskNotFound) return;
      report(`intent ${msg.type} failed: ${intentFailureMessage(err)}`);
    });
  };
}
