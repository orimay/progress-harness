/**
 * OPENCODE'S SERVER FAILED THE RUN BEFORE IT STARTED — and the harness used to read that as a lazy
 * agent.
 *
 * REPORTED 2026-10-16/17 by the supervisor, ten times over (refs err_43671622, err_72778b6f,
 * err_48426a2e, err_b89a3650, err_3c2b74ff, err_c9d63f09, err_ef550bb5, err_7d4228b5, err_2b49163f,
 * err_2c1aa336): task and validate runs died 1-3s in with opencode's generic `Unexpected server
 * error`, before any tracker call. Such a run has the footprint of a worker that did nothing, so
 * it went to the judge, which wrote handoffs and parked questions about tasks nobody had touched.
 * The cause is the server, not the task — the same shape as a provider refusal
 * (`model-refusal.ts`), and handled the same way: recognised, said out loud, never judged.
 *
 * A LONE CRASH IS RETRIED AFTER A SHORT WAIT (`SERVER_ERROR_WAIT_MS.retry`). It is transient: the
 * next request is a fresh one, but a hot retry lands on the same hiccup.
 *
 * A STREAK PAUSES THE SUBJECT, AND STILL DOES NOT REACH THE JUDGE. Here a wait does decide
 * something, unlike the refusal's (see `NO_WAITING` there): a server that failed three requests in
 * a row is down, it comes back with time, and hot-retrying into it only adds crashes to the log.
 * So `SERVER_ERRORS_BEFORE_THE_PAUSE` in a row on one subject is reported as an infrastructure
 * failure and the lane waits `SERVER_ERROR_WAIT_MS.pause` on that subject before trying again.
 * The judge is not asked: it rules on tasks, and nothing here is about the task.
 *
 * NEITHER IS AN ATTEMPT. The lanes answer `crashed` / `serverDown` without touching the task's
 * dispatch count (`DISPATCH_CAP`), so a task whose work is finished is not capped by crashes.
 */

import { NO_RULING_WAIT_MS } from './retry-wait.ts';
import { readReset, type SessionLimit } from './session-limit.ts';

/** A server error read off a worker's output. `ref` is present when the log line was in the tail;
 *  the error is recognised without it. */
export interface ServerError {
  /** `err_…` — the id opencode's own log files the failure under. */
  ref?: string;
}

/**
 * The three shapes the failure takes, any one of which is enough — each is the CLI's own error
 * line, never prose a worker wrote, so a worker that got a turn and only QUOTED the words (reading
 * a task about this very error, say) is still an empty run and still judged:
 *
 * 1. the JSON event `opencode run --format json` prints on stdout: `{"type":"error",…"Unexpected
 *    server error…"}`;
 * 2. opencode's log line: `level=ERROR … error="Unexpected server error"`, which carries the ref;
 * 3. the plain-text form: a line starting `Error: Unexpected server error`, ANSI-coloured on a TTY.
 *
 * `Model is unavailable` (opencode's `Upstream request failed: Model is unavailable.`) is the same
 * failure one hop further: the provider's model is down, not the task. MEASURED 2026-10-26: 15
 * tasks parked for the user after two such deaths each, every one judged `release`.
 */
const ERROR_LINE =
  // oxlint-disable-next-line no-control-regex -- ANSI colour codes before `Error:` are matched.
  /^(?:.*"type"\s*:\s*"error".*|.*\blevel=ERROR\b.*|\s*(?:\x1b\[[0-9;]*m)*Error:\s.*)(?:Unexpected server error|Model is unavailable).*$/m;
const REF = /\b(err_[0-9a-f]{6,})\b/;

/**
 * Read a worker's output tail for a server error. `undefined` — the ordinary answer — means "this
 * run's silence is not this", and the run goes on to the refusal read and the judge as before.
 */
export function detectServerError(output: string): ServerError | undefined {
  if (!output) return undefined;
  const line = ERROR_LINE.exec(output);
  if (!line) return undefined;
  return { ref: REF.exec(line[0])?.[1] ?? REF.exec(output)?.[1] };
}

/** Read the whole run: opencode prints the error on stdout with `--format json`, on stderr
 *  without it, and `ended` carries stderr's last lines. */
export function runServerError(result: { stdoutTail: string; ended?: string }): ServerError | undefined {
  return detectServerError(`${result.stdoutTail}\n${result.ended ?? ''}`);
}

/**
 * THE PROVIDER'S MODEL IS DOWN — read as a HOLD ON THAT MODEL, not as a crash to retry.
 *
 * SUPERVISOR REPORT, 2026-10-26: validate runs on 6s10rl725nwo3vt3lrmw died twice on
 * `Upstream request failed: Model is unavailable.` (opencode / nemotron-3-ultra-free). Read as a
 * crash, the lane retried the same model after 15s and then paused on the task, and the step the
 * user had configured below it never ran. So the lanes read this before the crash
 * (`reportSessionLimit` in `index.ts`) and hold the pair like a cap: the chain's next step runs at
 * once, and the model is asked again after `LIMIT_WAIT_UNKNOWN_MS`. Only the CLI's own error lines
 * count — the same three shapes as `ERROR_LINE` — so a worker quoting the words is not an outage.
 */
const UNAVAILABLE_LINE =
  // oxlint-disable-next-line no-control-regex -- ANSI colour codes before `Error:` are matched.
  /^(?:.*"type"\s*:\s*"error".*|.*\blevel=ERROR\b.*|\s*(?:\x1b\[[0-9;]*m)*Error:\s.*)Model is unavailable.*$/m;

export function modelUnavailable(
  result: { stdoutTail: string; ended?: string },
  now = Date.now(),
): SessionLimit | undefined {
  const text = `${result.stdoutTail}\n${result.ended ?? ''}`;
  if (!UNAVAILABLE_LINE.exec(text)) return undefined;
  const { resetsAt, resetLabel } = readReset(text.replace(/\s+/g, ' '), now);
  return { kind: 'unavailable', raw: 'Upstream request failed: Model is unavailable.', resetsAt, resetLabel };
}

/** The note a task gets when its run died on an unavailable model and no other step could run:
 *  without it the run leaves nothing on the task, which reads as a run that never happened. */
export function unavailableTaskNote(opts: { lane: string; profile: string; model: string }): string {
  return (
    `The ${opts.lane} run died before it got a turn: the provider answered "Model is unavailable" for ` +
    `${opts.profile} (${opts.model}). The task was not judged and nothing in it is in question. ` +
    "No fallback step in the lane's chain can run right now, so the lane waits and asks the model " +
    'again later. To keep working meanwhile, add another step to the lane\'s chain.'
  );
}

/** How long a lane waits on a crashed subject before serving it again: `retry` after a lone crash,
 *  `pause` once the streak says the server is down. */
export const SERVER_ERROR_WAIT_MS = { retry: 15_000, pause: NO_RULING_WAIT_MS };

/**
 * How many crashes IN A ROW on one subject stop being a blip and become a server that is down.
 * Three: one or two are retried after a short wait, which is what a transient error wants; the third pauses
 * the subject instead of feeding the same dead server.
 */
export const SERVER_ERRORS_BEFORE_THE_PAUSE = 3;

/** The streak, per `lane:subject`. Not persisted: it is about the server right now. */
const serverErrorStreak = new Map<string, number>();

/** Count this crash and answer how many in a row the subject has now had, this one included. */
export function countServerError(key: string): number {
  const streak = (serverErrorStreak.get(key) ?? 0) + 1;
  serverErrorStreak.set(key, streak);
  return streak;
}

/** Forget the streak — called whenever a run on that subject got through to its turn. */
export function clearServerErrors(key: string): void {
  serverErrorStreak.delete(key);
}

/** ONE SENTENCE FOR THE LOG AND THE ACTIVITY FEED: what happened, that the task is untouched, and
 *  what the lane does next. */
export function serverErrorLine(opts: {
  lane: string;
  subject?: string;
  ref?: string;
  streak: number;
}): string {
  const on = opts.subject ? ` on ${opts.subject}` : '';
  const ref = opts.ref ? ` (ref ${opts.ref})` : '';
  const head =
    `the ${opts.lane} run${on} died on opencode's "Unexpected server error"${ref} before it got a turn — ` +
    'an infrastructure error, not a fact about the task: the judge is not asked and nothing is written on the task.';
  if (opts.streak >= SERVER_ERRORS_BEFORE_THE_PAUSE) {
    return (
      `INFRASTRUCTURE FAILURE: ${head} That is ${opts.streak} in a row on this subject, so the server ` +
      'looks down and the lane pauses on it before trying again.'
    );
  }
  const streak = opts.streak > 1 ? ` That is ${opts.streak} in a row on this subject.` : '';
  return `${head} The lane tries again shortly.${streak}`;
}
