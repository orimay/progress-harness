/**
 * THE PROVIDER SAID NO BEFORE THE WORK STARTED — and the harness used to read that as a lazy agent.
 *
 * MEASURED 2026-09-21 over the 554 worker briefs in
 * `~/.claude/projects/-Users-dmitriibaranov-Projects-private`: 12 runs died on their FIRST API call
 * with Claude Code's `model_refusal_no_fallback`, category `reasoning_extraction` — "blocked as it
 * seems to violate Anthropic's Terms of Service restrictions on reverse engineering or duplicating
 * model outputs". Every one of them was a `claude-opus-5` run of the fresh-start TASK brief; of 91
 * `claude-sonnet-5` runs in the same window, none was refused. The brief's text did not change
 * across the window (its hash is identical from 09-17 to 09-20) — 24 runs of that exact text on
 * 09-17/18 were fine and 12 of 52 on 09-19/20 were refused, so the classifier moved, not us.
 *
 * WHY IT NEEDS ITS OWN NAME. Such a run makes no tracker call at all, so it comes back with the
 * footprint of a worker that did nothing — and that event goes to the judge, which reads the run
 * and hands the task back, decomposes it or freezes it with a question. On task
 * 8mtljl5n0rwrb8h09h6n that produced two wasted runs and a parked question whose note said the
 * task page was "unreadable" (it reads fine — what was unreadable was a request that never ran).
 * The judge cannot help here: no wording a next worker could be handed changes whether the request
 * is admitted. So the lanes recognise the refusal, say so in the user's own words, and stop
 * pretending it is a fact about the task.
 *
 * NO_WAITING — the lanes re-serve a refused subject IMMEDIATELY. The first cut of this parked the
 * task for a minute (the lanes' one surviving wait, for a judge that could not be reached), and the
 * user threw it out on sight for the same reason the backoff went: skipping time decides nothing.
 * It is a stronger objection here than it was there. The refusal is the classifier's verdict on ONE
 * request, not on this task — 12 of 52 runs of one unchanged brief were rejected and the other 40
 * were served — so the next request is a fresh draw and a minute of silence does not improve it.
 * The cost of being wrong is also asymmetric: a retry that is refused again costs ~2s and one line
 * of log, while a minute of holding costs a minute of the lane's only task.
 *
 * A LANE THAT IS REFUSED OVER AND OVER IS A DIFFERENT EVENT, and it gets the judge that already
 * rules on lanes that get nowhere — user ruling, 2026-09-21 ("счётчик, который активирует того же
 * судью, что смотрит застревающие лейны"). One refusal says nothing about the task, so the judge
 * must not be asked about it; `REFUSALS_BEFORE_THE_JUDGE` in a row on the SAME subject is no longer
 * a bad draw (three of them by chance, at the measured 12-of-52 rate, is about 1.6%) but a fact
 * about this subject on this model — and a fact about a stuck lane is exactly what
 * `ruleOnStalledExit` exists to rule on. It is told what really happened, so it can freeze the
 * subject with a question the user can act on instead of writing a handoff to a worker that will
 * never get a turn. No new judge, no new slot, no cap: the streak resets the moment any run on that
 * subject is admitted.
 *
 * NO SILENT FALLBACK — user ruling, 2026-09-21. The obvious workaround is to re-run on a model that
 * is not being refused, and it is exactly what must NOT happen behind the user's back: the run they
 * are paying for and reading would quietly be a different model's. The harness reports and lets the
 * person decide, which is why everything here is words.
 */

/** A refusal read off a worker's own output. `category`/`requestId` are present when the CLI
 *  printed them; the refusal is recognised without them. */
export interface ModelRefusal {
  /** The provider's own label for WHY, e.g. `reasoning_extraction`. */
  category?: string;
  /** `req_…` — the id Anthropic support (and a bug report) asks for. */
  requestId?: string;
  /** The model as the refusal names it ("Opus 5"), which is not always the configured model id. */
  model?: string;
}

/**
 * The two things a refused run says about itself, either of which is enough.
 *
 * 1. Claude Code's message to the user: `API Error: Opus 5's safeguards flagged this message
 *    (https://www.anthropic.com/legal/aup)…` — what lands in stdout, and the only shape visible
 *    when the transcript is not readable.
 * 2. The transcript's own entry: `"subtype":"model_refusal_no_fallback"` (one fixed token, so it
 *    is matched as a plain substring) alongside `"apiRefusalCategory"`. `no_fallback` is the
 *    load-bearing half — it means the CLI did NOT silently answer with another model, so the run
 *    really did end here.
 *
 * Both are matched loosely on purpose: the model name, the punctuation and the URL are the
 * provider's wording and will drift, while "safeguards flagged this message" and the subtype are
 * what the two surfaces have kept.
 */
const SAFEGUARD_TEXT = /(?:^|[\s"'])([A-Za-z0-9][A-Za-z0-9.\- ]{0,30}?)'s safeguards flagged this/;
const CATEGORY = /apiRefusalCategory"?\s*[:=]\s*"?([A-Za-z0-9_-]+)/;
const REQUEST_ID = /\b(req_[A-Za-z0-9]{6,})\b/;

/**
 * Read a worker's output tail for a provider refusal. `undefined` — the ordinary answer — means
 * "this run's silence is not this", and the run goes on to the judge exactly as before.
 */
export function detectModelRefusal(output: string): ModelRefusal | undefined {
  if (!output) return undefined;
  const safeguard = SAFEGUARD_TEXT.exec(output);
  if (!safeguard && !output.includes('model_refusal_no_fallback')) return undefined;
  const category = CATEGORY.exec(output);
  const requestId = REQUEST_ID.exec(output);
  return {
    category: category?.[1],
    model: safeguard?.[1]?.trim(),
    requestId: requestId?.[1],
  };
}

/**
 * How many refusals IN A ROW on one subject stop being a bad draw and become a fact about it.
 *
 * Three, because the refusal is probabilistic: at the rate measured on 2026-09-21 (12 of 52 runs of
 * one unchanged brief) three in a row happen by chance about 1.6% of the time, so this is rarely
 * spent on a lane that would have got through on the next try — while a genuinely deterministic
 * refusal reaches the judge after about six seconds of retrying rather than never.
 */
export const REFUSALS_BEFORE_THE_JUDGE = 3;

/**
 * The streak, per `lane:subject`. Not persisted on purpose: it is about the classifier's mood right
 * now, and a window that has just been reloaded should start by trying again rather than by
 * inheriting a verdict about requests it never made.
 */
const refusalStreak = new Map<string, number>();

/** Count this refusal and answer how many in a row the subject has now had, this one included. */
export function countModelRefusal(key: string): number {
  const streak = (refusalStreak.get(key) ?? 0) + 1;
  refusalStreak.set(key, streak);
  return streak;
}

/**
 * Forget the streak — called whenever a run on that subject WAS admitted (whatever it then did with
 * its turn), because the only thing the streak claims is that requests are not getting through.
 */
export function clearModelRefusals(key: string): void {
  refusalStreak.delete(key);
}

/**
 * ONE SENTENCE FOR THE LOG AND THE ACTIVITY FEED: what happened, whose fault it is not, and that
 * nothing about the task changed. `model` is the model the lane is CONFIGURED with — the refusal's
 * own name for it is added when the two differ, because a person matching this against the
 * Profiles tab needs the configured id.
 */
export function modelRefusalLine(opts: {
  lane: string;
  model: string;
  refusal: ModelRefusal;
  subject?: string;
  /** How many refusals in a row this subject has had, this one included — said out loud from the
   *  second one on, so the feed shows the streak building instead of N identical lines. */
  streak?: number;
}): string {
  const { lane, model, refusal } = opts;
  const streak =
    opts.streak && opts.streak > 1
      ? ` That is ${opts.streak} refusals in a row on this subject${
          opts.streak >= REFUSALS_BEFORE_THE_JUDGE
            ? ', which is no longer a bad draw — the supervisor is being asked to rule on it'
            : ''
        }.`
      : '';
  const named =
    refusal.model && !model.includes(refusal.model) ? ` (it calls it ${refusal.model})` : '';
  const why = refusal.category ? `, category "${refusal.category}"` : '';
  const req = refusal.requestId ? `, request ${refusal.requestId}` : '';
  return (
    `the ${lane} run${opts.subject ? ` on ${opts.subject}` : ''} was REFUSED BY THE PROVIDER before it started: ` +
    `${model}${named} rejected the brief itself${why}${req}. ` +
    'The run made no tracker call because it never got a turn — this says nothing about the task, ' +
    `and nothing has been retried on another model.${streak}`
  );
}

/**
 * WHAT THE PERSON CAN ACTUALLY DO, in the notification. Three real options and no advice to wait:
 * the refusal is probabilistic (12 of 52 runs of one unchanged brief), so a plain re-run is a fair
 * move; a different model is the reliable one and is THEIRS to choose; and the request id is what
 * makes it reportable rather than folklore.
 */
export function modelRefusalAdvice(opts: {
  lane: string;
  model: string;
  refusal: ModelRefusal;
}): string {
  const { lane, model, refusal } = opts;
  const req = refusal.requestId ? ` Request id: ${refusal.requestId}.` : '';
  const cat = refusal.category ? ` (${refusal.category})` : '';
  return (
    `Progress Harness: ${model} refused the ${lane} brief${cat} — the provider blocked the request, ` +
    'so the worker never ran and the task is untouched. ' +
    'Nothing was retried on another model. You can: re-run it as-is (the refusal is intermittent), ' +
    `bind the ${lane} lane to a different model in the Profiles tab, or report it to Anthropic.${req}`
  );
}
