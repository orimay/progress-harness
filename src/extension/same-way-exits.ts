/**
 * A TASK THAT DIES THE SAME WAY TWICE COMES TO THE USER, NOT THE QUEUE.
 *
 * MEASURED 2026-09-28: task na2t2z5uthux11ecju7s was stopped at the context hard cap four runs in a
 * row (263K, 257K, 257K, 258K), and after each the judge answered `release`. Every release served
 * the task first again, into the same wall. `exitStreak` counted the runs but remembered nothing
 * about how they ended, so a second identical death looked exactly like a first one.
 *
 * "The same way" is how the session ended — the part of `WorkerResult.ended` before its first `;`
 * (`endedHow` in `agent-runtime.ts`): "stopped at the context hard cap", "exited with code 1". The
 * stderr tail after it carries timestamps and request ids, so it is left out of the comparison.
 *
 * Two is the threshold: one identical death is a coincidence the judge may release, the second is
 * a pattern, and the loop above ran four times before anyone noticed.
 */

/** Consecutive same-way endings at which a `release` becomes a question for the user. */
export const SAME_WAY_EXITS_BEFORE_THE_USER = 2;

/** How a session ended, without the stderr tail that differs run to run. */
export function endedWay(ended: string): string {
  return ended.split(';')[0].trim();
}

/** Per lane + subject: how the last run ended and how many runs in a row ended that way. */
export type SameWayStreaks = Map<string, { way: string; count: number }>;

/**
 * Record one ended run and return how many consecutive runs on `key` ended this way. An ending that
 * differs from the previous one starts the count over at 1.
 */
export function countSameWay(streaks: SameWayStreaks, key: string, ended: string): number {
  const way = endedWay(ended);
  const prev = streaks.get(key);
  const count = prev?.way === way ? prev.count + 1 : 1;
  streaks.set(key, { way, count });
  return count;
}

/** The question a task is frozen with once its runs keep ending the same way. */
export function sameWayQuestion(opts: {
  title?: string;
  way: string;
  /** The whole ending (`WorkerResult.ended`): what the last run printed is quoted from it. */
  ended?: string;
  count: number;
  reason: string;
}): { ask: string; summary: string; verify: string } {
  const names = opts.title ? `the task "${opts.title}"` : 'this task';
  const printed = opts.ended?.match(/(?:stderr|stdout) ended with:\n([\s\S]+)$/)?.[1].trim();
  return {
    ask: `The last ${opts.count} workers on ${names} all ended the same way: ${opts.way}. The supervisor would have released it again (${opts.reason}), but a third run would most likely end the same way, so it is with you instead. Nothing picks the task up until you answer. Should it be tried again as it stands, or does something need to change first?${printed ? `\n\nThe last run printed:\n\n~~~\n${printed}\n~~~` : ''}`,
    summary: `${opts.count} runs ended "${opts.way}" — retry, or change it first?`,
    verify: 'the user has said whether this task is retried as-is or reworked',
  };
}
