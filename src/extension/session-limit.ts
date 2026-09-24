/**
 * THE ACCOUNT IS OUT OF BUDGET UNTIL A STATED TIME — and that is not a worker that did nothing,
 * not a judge answering badly, and above all not a fact about the task.
 *
 * MEASURED 2026-09-21, 22:24-22:28 (`.guide/harness.log` in `~/Projects/private`). The Claude
 * subscription hit its cap. Every judge call came back with the literal sentence
 * `You've hit your session limit · resets 1:20am (Europe/Amsterdam)`; every worker spawned in that
 * window died in 2-5 seconds without one `guide step` call, for the same reason. Nothing recognised
 * it, so the harness read the CLI's own sentence as "a judge that answered in prose", asked it a
 * second time, got the same sentence, fell through to `unjudged` → release → re-serve, and did that
 * FOUR TIMES PER TASK about ten seconds apart. Then it parked a question on six tasks in three
 * minutes — `uppmbipx`, `gf5hiy5w`, `df7orkyk`, `7js4smjr`, `coiceoh2`, `rxuvvl7j` — each asking
 * the user "is it too big, is it blocked on something, or should the lane keep trying?" about tasks
 * that were never the problem, and each task took four false "a previous run ended without changing
 * anything" notes. One of them, `df7orkyk`, had shipped a verified fix two hours earlier.
 *
 * USER RULING, 2026-09-22: "we need to track session limit hit, then wait until it specified, then
 * continue, and not wait for N rounds. We also want to be able to fallback to another profile in
 * such case, if specified and allowed to be fallen back to." And, on the shape of that fallback:
 * "keep in mind, that we have Claude and OpenCode, and they don't share models, so each
 * profile/model may have a corresponding fallback."
 *
 * So three things, and each one is a departure from how the lanes treat every OTHER empty run:
 *
 *  1. THE HOLD IS ON THE PROFILE, NOT ON THE LANE OR THE SUBJECT. A cap belongs to an ACCOUNT: the
 *     moment one lane sees it, every lane bound to that account is equally out of action, and every
 *     subject is. Keying it per lane+subject — which is how refusals and fruitless runs are counted
 *     — is precisely what produced six identical questions: each lane rediscovered the same fact on
 *     each task in turn, four times over.
 *  2. THE WAIT IS UNTIL THE STATED INSTANT, AND IT IS NOT A BACKOFF. Every other delay was thrown
 *     out of the lanes (see `retry-wait.ts`) because skipping time decides nothing. This one is the
 *     exception that proves the rule: here the provider has NAMED the moment the situation changes,
 *     so waiting for it is not a guess and not a punishment — it is the only thing that can work.
 *     Nothing is attempted in between, because an attempt cannot succeed and each one costs the
 *     task a false "this run did nothing" note.
 *  3. THE JUDGE IS NOT ASKED AT ALL. There is no run to read and nothing about the task to decide.
 *     `ruleOnExit` in `supervisor.ts` treats a capped reply like a logged-out one: it escalates the
 *     account, once, instead of ruling on the subject.
 *
 * ON THE "NO SILENT FALLBACK" RULING. `model-refusal.ts` records the opposite instruction from
 * 2026-09-21 — a provider refusal must never be quietly retried on another model, because the run
 * the user is paying for and reading would secretly be a different model's. That ruling stands, and
 * this does not contradict it: a stand-in here runs only where the USER wrote a rule naming it and
 * separately listed the target account as one that may stand in, and every fallback run says so on
 * the lane's row, in the log and in the activity feed. Configured and announced is the opposite of
 * silent.
 */
import type { FallbackRule, LimitView, Profile, WorkerRole } from '../shared/protocol.ts';
import type { ModelCapability } from './model-capability.ts';
import type { WorkerAssignment } from './harness.ts';
import { modelFor } from './assignments.ts';

/** Which budget ran out, as the CLI names it. Display only — every kind is handled the same way. */
export type LimitKind = 'fast' | 'monthly' | 'rate' | 'session' | 'usage' | 'weekly';

/** A cap read off a CLI's own output. */
export interface SessionLimit {
  kind: LimitKind;
  /** The CLI's sentence, whitespace-collapsed and clamped — what the board and the log quote. */
  raw: string;
  /** When it lifts (epoch ms), when the message said so. Absent = it named no time. */
  resetsAt?: number;
  /** The reset in the CLI's OWN words ("1:20am (Europe/Amsterdam)", "next month"), for the UI. */
  resetLabel?: string;
}

/**
 * THE SHAPES A CAP ARRIVES IN, read from the installed Claude CLI's own strings (v2.1.275) and from
 * the one occurrence measured in the wild. Deliberately several narrow patterns rather than one
 * loose one: this runs over a worker's whole stdout tail, which contains the agent's prose, and
 * `/limit/` alone would match a worker discussing rate limits in the code it is fixing.
 *
 * `usage limit reached` and `You've hit your <kind> limit` are the rendered sentences; the API-level
 * `rate_limit_error` and a bare `429` are what surfaces when the CLI prints the error instead of
 * its own message. opencode is covered by the same two generic forms — it prints the provider's
 * error, which is where `rate_limit_error` comes from in the first place.
 */
const LIMIT_PATTERNS: { kind: LimitKind; re: RegExp }[] = [
  { kind: 'session', re: /\byou(?:'|’)?ve hit your session limit\b/i },
  { kind: 'weekly', re: /\byou(?:'|’)?ve hit your weekly limit\b/i },
  { kind: 'monthly', re: /\byou(?:'|’)?ve hit your monthly limit\b/i },
  { kind: 'fast', re: /\byou(?:'|’)?ve hit your fast limit\b/i },
  { kind: 'usage', re: /\byou(?:'|’)?ve hit your (?:usage )?limit\b/i },
  { kind: 'session', re: /\bsession limit reached\b/i },
  { kind: 'weekly', re: /\bweekly limit reached\b/i },
  { kind: 'usage', re: /\b(?:claude (?:ai )?)?usage limit reached\b/i },
  { kind: 'usage', re: /\b\d{1,2}-hour limit reached\b/i },
  { kind: 'rate', re: /\brate_limit_error\b/i },
  { kind: 'rate', re: /\brate limit (?:exceeded|reached)\b/i },
  { kind: 'rate', re: /\b429 too many requests\b/i },
];

/** `resets_at` as the API reports it: unix seconds (or ms, which is why the width is measured). */
const RESET_EPOCH = /\bresets?_at"?\s*[:=]\s*"?(\d{10,13})\b/i;
/** `resets 1:20am (Europe/Amsterdam)` / `resets at 3pm` / `will reset at 15:00`. */
const RESET_CLOCK =
  /\b(?:resets?|will reset)(?:\s+at)?\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*(?:\(([^)]{1,40})\))?/i;
/** `resets in 42 minutes`. */
const RESET_RELATIVE = /\bresets?\s+in\s+(\d{1,4})\s*(second|minute|hour)s?\b/i;
/** `resets next month` / `resets tomorrow` — a real answer with no usable instant in it. */
const RESET_VAGUE = /\bresets?\s+(next (?:month|week)|tomorrow|monthly|weekly)\b/i;

/** A margin past the stated reset, so the first run after a cap is not the one that races it. */
export const RESET_MARGIN_MS = 30_000;
/** Never hold for less than this, even if the stated reset is already behind us. */
export const LIMIT_WAIT_FLOOR_MS = 60_000;
/**
 * Never hold for longer than this on ONE reading, however far off the stated reset is. A monthly
 * cap is real and a board that says "back in 19 days" is useless: the hold is re-taken from the
 * next reply, so the lane re-checks every couple of hours and the person sees the CLI's own words
 * ("resets next month") rather than a lane that has silently left.
 */
export const LIMIT_WAIT_CAP_MS = 2 * 60 * 60_000;
/**
 * How long to hold when the cap named NO time. Not a backoff — it is the interval at which the lane
 * re-asks a question only the provider can answer, exactly like `NO_RULING_WAIT_MS`, and every
 * reply re-dates the hold from whatever the CLI says then.
 */
export const LIMIT_WAIT_UNKNOWN_MS = 15 * 60_000;

/**
 * Read a CLI's output (or a judge's reply) for a cap. `undefined` — the ordinary answer — means
 * this run's silence is not this, and it goes on to the judge exactly as before.
 *
 * `now` is injected rather than read, because the reset instant is computed from a wall-clock time
 * in a named zone and that arithmetic has to be testable without waiting for 1:20am.
 */
export function detectSessionLimit(text: string, now = Date.now()): SessionLimit | undefined {
  if (!text) return undefined;
  const flat = text.replace(/\s+/g, ' ').trim();
  const hit = LIMIT_PATTERNS.find(p => p.re.test(flat));
  if (!hit) return undefined;
  const { resetsAt, resetLabel } = readReset(flat, now);
  return { kind: hit.kind, raw: quoteAround(flat, hit.re), resetsAt, resetLabel };
}

/** The cap in the CLI's own words: the sentence around the match, not the whole 6KB tail. */
function quoteAround(flat: string, re: RegExp): string {
  const at = flat.search(re);
  if (at < 0) return flat.slice(0, 200);
  const start = Math.max(0, at - 40);
  return flat.slice(start, Math.min(flat.length, at + 160)).trim();
}

/** The reset instant and the CLI's own phrase for it, from whichever form the message used. */
function readReset(flat: string, now: number): { resetsAt?: number; resetLabel?: string } {
  const epoch = RESET_EPOCH.exec(flat);
  if (epoch) {
    const n = Number(epoch[1]);
    const ms = n > 1e12 ? n : n * 1000;
    return { resetsAt: ms, resetLabel: new Date(ms).toISOString() };
  }
  const relative = RESET_RELATIVE.exec(flat);
  if (relative) {
    const unit = { hour: 3_600_000, minute: 60_000, second: 1000 }[relative[2].toLowerCase()] ?? 0;
    return {
      resetsAt: now + Number(relative[1]) * unit,
      resetLabel: `in ${relative[1]} ${relative[2]}s`,
    };
  }
  const clock = RESET_CLOCK.exec(flat);
  if (clock) {
    const at = nextWallClock(now, {
      hour: Number(clock[1]),
      minute: clock[2] ? Number(clock[2]) : 0,
      meridiem: clock[3]?.toLowerCase(),
      zone: clock[4],
    });
    const label = [clock[0].replace(/^\b(?:resets?|will reset)(?:\s+at)?\s+/i, '')]
      .filter(Boolean)
      .join('');
    return at === undefined ? { resetLabel: label } : { resetsAt: at, resetLabel: label };
  }
  const vague = RESET_VAGUE.exec(flat);
  if (vague) return { resetLabel: vague[1] };
  return {};
}

/**
 * THE SOONEST INSTANT AT WHICH IT IS `hour:minute` IN THAT ZONE, strictly after `now`.
 *
 * The CLI prints a wall-clock time in the ACCOUNT's zone, which is not necessarily this machine's
 * (`resets 1:20am (Europe/Amsterdam)` on a laptop in another zone is the ordinary case). So the
 * current wall time in the named zone is read through `Intl` and the difference is applied to the
 * real instant — never a date built out of local parts, which is how "1:20am" becomes 1:20am HERE.
 * An hour that is already past today means tomorrow. A zone the runtime does not know falls back to
 * local time rather than throwing: a hold an hour out in the wrong direction is still incomparably
 * better than four retries and a parked question.
 */
function nextWallClock(
  now: number,
  at: { hour: number; minute: number; meridiem?: string; zone?: string },
): number | undefined {
  let hour = at.hour;
  if (at.meridiem === 'pm' && hour < 12) hour += 12;
  if (at.meridiem === 'am' && hour === 12) hour = 0;
  if (hour > 23 || at.minute > 59) return undefined;
  const wall = wallMinutes(now, at.zone);
  const target = hour * 60 + at.minute;
  const ahead = (target - wall + 1440) % 1440;
  // Exactly now reads as "the next one", a day out: a cap that says it resets at the current minute
  // has not reset, or the lane would not have been told.
  return now + (ahead === 0 ? 1440 : ahead) * 60_000;
}

/** Minutes since midnight at `now`, in `zone` (local when it is absent or unknown to the runtime). */
function wallMinutes(now: number, zone?: string): number {
  if (zone) {
    try {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: zone,
        hour12: false,
        hour: '2-digit',
        minute: '2-digit',
      }).formatToParts(new Date(now));
      const hour = Number(parts.find(p => p.type === 'hour')?.value);
      const minute = Number(parts.find(p => p.type === 'minute')?.value);
      if (Number.isFinite(hour) && Number.isFinite(minute)) return (hour % 24) * 60 + minute;
    } catch {
      // An unknown zone name: fall through to local time.
    }
  }
  const local = new Date(now);
  return local.getHours() * 60 + local.getMinutes();
}

/** How long a lane holds for this cap, from `now`. Clamped by the floor and the per-reading cap. */
export function limitWaitMs(limit: SessionLimit, now = Date.now()): number {
  const raw =
    limit.resetsAt === undefined ? LIMIT_WAIT_UNKNOWN_MS : limit.resetsAt + RESET_MARGIN_MS - now;
  return Math.min(LIMIT_WAIT_CAP_MS, Math.max(LIMIT_WAIT_FLOOR_MS, raw));
}

/** A cap being served right now: the profile and model it is on, and until when. */
export interface LimitHold {
  /** `Profile.name` — the account the cap was reported on. */
  profile: string;
  /**
   * The model that ran into it. LOAD-BEARING, not display: the hold covers this PAIR.
   *
   * User ruling, 2026-09-22: "Some models may run out of tokens, while others are not (like Fable
   * has a limit that Opus doesn't have)." Holding the whole account on one model's cap idled lanes
   * that had budget left. ABSENT means the CLI named no model, and such a cap really is
   * account-wide — every model on the profile is held by it.
   */
  model?: string;
  limit: SessionLimit;
  /** Epoch ms this hold runs until (already includes the margin and the clamps). */
  until: number;
  /** When it was first noticed (epoch ms) — the board counts from here. */
  since: number;
}

/**
 * THE LIVE HOLDS, keyed by profile AND model. Module state on purpose, exactly like the refusal
 * streaks in `model-refusal.ts`: the three lanes are three independent callers that must see ONE
 * answer to "is this pair capped right now", and a hold discovered by the validate lane has to stop
 * the task lane's next spawn without either lane knowing the other exists.
 *
 * The empty model is the account-wide key — a cap the CLI reported without naming a model, which
 * holds every model on that profile.
 */
const holds = new Map<string, LimitHold>();

const holdKey = (profile: string, model?: string) => `${profile}\u0000${model ?? ''}`;

/**
 * Record a cap against a profile and return the hold. Re-reading the same cap RE-DATES the hold
 * from the newest message rather than stacking: the CLI's second sentence is the better information
 * (its `resets` moves as the window rolls), and two holds on one account would be two answers.
 */
export function noteSessionLimit(opts: {
  profile: string;
  model?: string;
  limit: SessionLimit;
  now?: number;
}): LimitHold {
  const now = opts.now ?? Date.now();
  const hold: LimitHold = {
    profile: opts.profile,
    model: opts.model,
    limit: opts.limit,
    until: now + limitWaitMs(opts.limit, now),
    since: holds.get(holdKey(opts.profile, opts.model))?.since ?? now,
  };
  holds.set(holdKey(opts.profile, opts.model), hold);
  return hold;
}

/**
 * The hold on this profile+model right now, or `undefined`. An elapsed hold is dropped as it is
 * read — "the hold expired" and "there was never one" are the same answer to a caller about to
 * spawn.
 *
 * An ACCOUNT-WIDE hold (one recorded with no model) answers for every model, and is checked first:
 * a cap that never named a model is a fact about the budget, not about one id.
 */
export function limitHold(
  profile: string,
  model?: string,
  now = Date.now(),
): LimitHold | undefined {
  return live(holdKey(profile, undefined), now) ?? (model ? live(holdKey(profile, model), now) : undefined);
}

function live(key: string, now: number): LimitHold | undefined {
  const hold = holds.get(key);
  if (!hold) return undefined;
  if (hold.until > now) return hold;
  holds.delete(key);
  return undefined;
}

/** Every live hold, soonest reset first — for the wake scheduler and the board. */
export function limitHolds(now = Date.now()): LimitHold[] {
  for (const [key, hold] of holds) if (hold.until <= now) holds.delete(key);
  return [...holds.values()].sort((a, b) => a.until - b.until);
}

/** Drop a hold (a run got through, or the user pressed "look again"). With no model, EVERY hold on
 *  the profile goes — "this account is fine again" cannot leave one of its models still held. */
export function clearSessionLimit(profile: string, model?: string): void {
  if (model !== undefined) {
    holds.delete(holdKey(profile, model));
    return;
  }
  for (const [key, hold] of holds) if (hold.profile === profile) holds.delete(key);
}

/** Drop every hold — the test seam, and what a profile/root switch does. */
export function clearAllSessionLimits(): void {
  holds.clear();
}

/** "in 42m" / "in 3h 5m" / "now" — the one phrase the board and the log share. */
export function untilInWords(until: number, now = Date.now()): string {
  const ms = until - now;
  if (ms <= 0) return 'now';
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return 'in under a minute';
  if (minutes < 60) return `in ${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `in ${hours}h` : `in ${hours}h ${rest}m`;
}

/** WHY an assignment had to move, or could not. `cap` = the account is out of budget; `signedOut` =
 *  its credentials have expired and the CLI will not run as it; `capability` = the model cannot do
 *  what this piece of work needs; `runFailed` = the CLI was asked and died without answering — a
 *  fact no probe can see, discovered by the spawn that refused. Absent = nothing was in the way. */
export type FallbackWhy = 'cap' | 'capability' | 'runFailed' | 'signedOut';

/** What to run for a lane right now, and what happened to the binding it asked for. */
export interface RunnableChoice {
  /** Set whenever the bound pair could not serve — the caller's "something happened" flag, which
   *  `hold` used to be before a blind model became a second reason to move. */
  why?: FallbackWhy;
  /** The assignment to actually spawn with. Absent = nothing may run; `reason` says why. */
  assignment?: WorkerAssignment;
  /** The hold that forced the decision. Absent = the bound profile is fine and nothing moved. */
  hold?: LimitHold;
  /** The profile the lane is bound to, when a stand-in is running in its place. */
  fellBackFrom?: string;
  /** One sentence for the lane's row, the log and the feed. Absent only when nothing happened. */
  reason?: string;
  /**
   * The SCHEDULED HOME-COMING of a chain, when a cap is what moved it — user ruling, 2026-09-24:
   * the "pair must register the delay for when it becomes available again", and the lane switches
   * through the SMALLEST wait first: work capped for 1245s and personal for 23s means opencode runs
   * now, the lanes step to personal at 23s, and to work at 1245s. So this is the earliest instant in
   * which ANY account the walk stepped over is free again, and `resumeTo` is the pair to step to
   * then — the most preferred hop that is actually reachable at that moment. Absent = no cap is
   * involved in this decision (signed-out, blind model, dead spawn), so nothing has a clock to name.
   * The global re-pick is one timer across all holds (`scheduleLimitWake` in `index.ts`); this is
   * the same fact in the choice, so the board can say it and a caller can plan on it.
   */
  resumeAt?: number;
  /** The pair whose cap lifts at `resumeAt`, as the walk's next hop. */
  resumeTo?: { profile: string; model: string };
}

/**
 * HOW LONG A CHAIN OF STAND-INS MAY BE — user ruling, 2026-09-22: "and those fallbacks may have
 * fallbacks of their own."
 *
 * So a fallback is not a single hop but a PREFERENCE ORDER, written as a chain: the work account
 * falls back to the personal one, which falls back to opencode. The walk below follows it until it
 * finds an account that is permitted and not itself capped, which is what makes the order mean what
 * it reads like — every link is tried, in order, before the lane gives up and waits.
 *
 * The bound is generous and it is not a policy: it is the loop guard's partner. Cycles are caught
 * exactly by `seen` (a chain that returns to an account already tried stops there and says so), so
 * this only stops a chain that is genuinely eight accounts long — which is a configuration mistake
 * worth naming rather than following.
 */
/** The chain's hard bound, also public: a retry that follows the chain (the judge's runtime
 *  fallback in `index.ts`) must not out-walk the chain it is following. */
export const MAX_FALLBACK_HOPS = 8;

/**
 * WHICH ASSIGNMENT ACTUALLY RUNS, given the caps AND the capabilities in force — the one decision
 * point every lane's spawn goes through.
 *
 * ONE CHAIN, WALKED FOR A REASON. User ruling, 2026-09-22: "if the lane faces the image or file it
 * needs to look at, and it's not capable of doing it, it must fall back to what is capable, for
 * just this piece of work. Same happens when model is out of tokens." So a cap and a blind model
 * are the same shape of problem, answered by the same rules in the same order, and the only
 * difference is the question asked at each hop: `need` adds "and can it see?" to "is it free?".
 *
 * NO SECOND SWITCH. `fallbackTargets` — the 2026-09-21 two-sided consent — is GONE, superseded by
 * the user's 2026-09-22 ruling: "we don't care which profile it switches to […] we don't need a
 * confirmation, as we sort of give it when we set up the fallbacks". Writing the rule IS the
 * consent. What replaced it is `disabledProfiles`, which is the opposite gesture: "But we need to
 * be able to switch off the whole profile, if needed, by a toggle, at any given time, then it is
 * just skipped to a further fallback." A disabled profile does not STOP a chain — the walk steps
 * over it and keeps going down its own rules.
 *
 * SAME-ACCOUNT HOPS ARE LEGAL, and they are the common case here: `opencode/big-pickle` cannot see
 * and `opencode-go/kimi-k3` can, on one account. That is why `seen` is keyed by profile AND model —
 * keyed by profile alone, as it was, the walk refused this as a loop.
 *
 * AN EXPIRED ACCOUNT IS THE SAME SHAPE AGAIN — user message, 2026-09-22: "if some task of harness
 * dies due to profile token expiration, we may try to continue same session with another profile,
 * if fallback is valid." Before that, a cap walked this chain and an expired token did not: the run
 * died, the judge (on the same dead account) answered `Not logged in · Please run /login`, and
 * `lockedOut` in `supervisor.ts` froze the task on a question — with a perfectly good stand-in
 * configured and never consulted. `signedOut` is the third reason a profile is stepped over, and it
 * is asked at the SAME two places as the cap: of the bound pair, and of every hop.
 *
 * It is a predicate rather than a list because the answer is a probe with a cache behind it
 * (`auth-status.ts`) — this module stays free of the CLI, exactly as it is free of `vscode`.
 */
export function pickFor(opts: {
  assignment: WorkerAssignment;
  profiles: Profile[];
  fallbacks: FallbackRule[];
  /** `progressHarness.disabledProfiles` — profiles to step over wherever they appear. */
  disabledProfiles?: string[];
  /** The capability this piece of work NEEDS. Absent = only a cap can move the assignment. */
  need?: ModelCapability;
  /** Can this pair do `need`? Required when `need` is set; see `model-capability.ts`. */
  capable?: (profile: Profile, model: string) => boolean;
  /**
   * Are this profile's credentials expired? Only a probe that actually says so may answer `true`:
   * "we do not know" is not "signed out" (`auth-status.ts`), and treating it as one would step over
   * a working account. Absent = nothing is known about any account, so nothing moves for it.
   */
  signedOut?: (profile: Profile) => boolean;
  /**
   * Pairs (profile, model) this caller has already ASKED and watched refuse to run — the CLI died
   * without answering, which `signedOut` cannot predict (a probe knows nothing about a model the
   * API refuses). Treated exactly like a signed-out or capped hop: stepped over, and walked past.
   * This is how the judge gets its fallback for a dead spawn: the walk that used to cover account
   * state a probe can see now also covers the account state only a refused run reveals.
   */
  broken?: (profile: Profile, model: string) => boolean;
  defaultModel: string;
  now?: number;
}): RunnableChoice {
  const now = opts.now ?? Date.now();
  const disabled = new Set(opts.disabledProfiles ?? []);
  const can = (p: Profile, m: string) => !opts.need || (opts.capable?.(p, m) ?? true);
  const out = (p: Profile) => opts.signedOut?.(p) ?? false;
  const broken = (p: Profile, m: string) => opts.broken?.(p, m) ?? false;

  const boundHold = limitHold(opts.assignment.profile.name, opts.assignment.model, now);
  const boundBlind = !can(opts.assignment.profile, opts.assignment.model);
  const boundOut = out(opts.assignment.profile);
  const boundBroken = broken(opts.assignment.profile, opts.assignment.model);
  // Nothing in the way: the ordinary case, and it says nothing at all.
  if (
    !boundHold &&
    !boundBlind &&
    !boundOut &&
    !boundBroken &&
    !disabled.has(opts.assignment.profile.name)
  ) {
    return { assignment: opts.assignment };
  }
  // A cap first: a capped account that is ALSO signed out is still an account whose budget returns
  // at a stated time, and that clock is the more useful of the two facts to carry.
  const why: FallbackWhy = boundHold
    ? 'cap'
    : boundOut
      ? 'signedOut'
      : boundBroken
        ? 'runFailed'
        : 'capability';

  // The earliest live hold the walk meets — the hop the lanes step to when it lifts (see
  // `RunnableChoice.resumeAt`). Kept from the bound hold and every target hold the walk passes.
  let resume: { until: number; profile: string; model: string } | undefined;
  const noteHeld = (until: number, profile: string, model: string) => {
    if (!resume || until < resume.until) resume = { until, profile, model };
  };
  if (boundHold) noteHeld(boundHold.until, opts.assignment.profile.name, opts.assignment.model);
  const withResume = (o: Omit<RunnableChoice, 'resumeAt' | 'resumeTo'>): RunnableChoice =>
    resume
      ? { ...o, resumeAt: resume.until, resumeTo: { profile: resume.profile, model: resume.model } }
      : o;

  const byName = new Map(opts.profiles.map(p => [p.name, p]));
  const seen = new Set([`${opts.assignment.profile.name}\u0000${opts.assignment.model}`]);
  let from = opts.assignment.profile;
  let model = opts.assignment.model;
  let refusal: string | undefined;

  for (let hop = 0; hop < MAX_FALLBACK_HOPS; hop++) {
    const rule = ruleFor(opts.fallbacks, from.name, model);
    if (!rule) {
      return withResume({
        why,
        ...(boundHold ? { hold: boundHold } : {}),
        reason:
          refusal ??
          noRuleReason({
            why,
            profile: from.name,
            model,
            need: opts.need,
            bound: from.name === opts.assignment.profile.name,
          }),
      });
    }
    const target = byName.get(rule.to);
    if (!target) {
      refusal = `its fallback names a profile that does not exist ("${rule.to}") — add it on the Profiles tab or fix the rule`;
      return withResume({ why, ...(boundHold ? { hold: boundHold } : {}), reason: stopped(why, boundHold, refusal, opts.assignment.profile.name) });
    }
    // The two CLIs share no model ids, so a cross-backend stand-in with no model named would start
    // spending on whatever that roster happens to list first. Refused, not guessed.
    if (!rule.toModel && target.backend !== from.backend) {
      refusal = `its fallback "${target.name}" runs a different CLI (${target.backend}) and the rule names no "toModel" — the two share no model ids, so nothing was run`;
      return withResume({ why, ...(boundHold ? { hold: boundHold } : {}), reason: stopped(why, boundHold, refusal, opts.assignment.profile.name) });
    }
    const targetModel = modelFor(target, rule.toModel, opts.defaultModel);
    const pair = `${target.name}\u0000${targetModel}`;
    if (seen.has(pair)) {
      refusal = `its fallback chain loops back to "${target.name}" (${targetModel})`;
      return withResume({ why, ...(boundHold ? { hold: boundHold } : {}), reason: stopped(why, boundHold, refusal, opts.assignment.profile.name) });
    }
    seen.add(pair);
    const targetHold = limitHold(target.name, targetModel, now);
    const off = disabled.has(target.name);
    const blind = !can(target, targetModel);
    const targetOut = out(target);
    const targetBroken = broken(target, targetModel);
    if (!off && !targetHold && !blind && !targetOut && !targetBroken) {
      return withResume({
        why,
        ...(boundHold ? { hold: boundHold } : {}),
        fellBackFrom: opts.assignment.profile.name,
        assignment: {
          role: opts.assignment.role,
          profile: target,
          model: targetModel,
          effort: rule.effort ?? opts.assignment.effort,
        },
        reason: movedReason({
          why,
          hold: boundHold,
          from: opts.assignment.profile.name,
          fromModel: opts.assignment.model,
          to: target.name,
          toModel: targetModel,
          need: opts.need,
        }),
      });
    }
    if (targetHold) noteHeld(targetHold.until, target.name, targetModel);
    // This hop cannot serve either: keep walking ITS rules, and remember why it was passed over so
    // the sentence at the end names the last real obstacle rather than a generic "nothing ran".
    refusal = off
      ? `its fallback "${target.name}" is switched off`
      : targetHold
        ? `its fallback "${target.name}" is capped as well (until ${resetWords(targetHold)})`
        : targetOut
          ? `its fallback "${target.name}" is signed out as well — sign it in from the Profiles tab`
          : targetBroken
            ? `its fallback "${target.name}" (${targetModel}) could not be run — the CLI exited without answering`
            : `its fallback "${target.name}" (${targetModel}) cannot ${needWords(opts.need)} either`;
    from = target;
    model = targetModel;
  }
  return withResume({
    why,
    ...(boundHold ? { hold: boundHold } : {}),
    reason: stopped(
      why,
      boundHold,
      refusal ??
        `its fallback chain is longer than ${MAX_FALLBACK_HOPS} accounts, which is a rule loop or a mistake`,
      opts.assignment.profile.name,
    ),
  });
}

/** The rule covering this profile+model: an exact one first, then the profile-wide one. */
function ruleFor(rules: FallbackRule[], profile: string, model: string): FallbackRule | undefined {
  return (
    rules.find(r => r.from === profile && r.fromModel === model) ??
    rules.find(r => r.from === profile && !r.fromModel)
  );
}

function noRuleReason(opts: {
  why: FallbackWhy;
  profile: string;
  model: string;
  need?: ModelCapability;
  bound: boolean;
}): string {
  const which = opts.bound ? '' : ' (reached as a fallback from the bound profile)';
  if (opts.why === 'capability') {
    return (
      `${opts.profile} (${opts.model}) cannot ${needWords(opts.need)}${which} and no fallback is ` +
      'configured for it — add a progressHarness.fallbacks rule pointing at a model that can.'
    );
  }
  // THE STOP-AND-ASK OF LAST RESORT, in one sentence rather than a parked question: an expired
  // token with no stand-in configured needs a person, and both ways out are named.
  if (opts.why === 'signedOut') {
    return (
      `${opts.profile} (${opts.model}) is signed out of the Claude CLI${which} and no fallback is ` +
      'configured for it — sign it in from the Profiles tab, or add a progressHarness.fallbacks ' +
      'rule to run a different account instead.'
    );
  }
  if (opts.why === 'runFailed') {
    return (
      `${opts.profile} (${opts.model}) could not be run — the CLI exited without answering${which}, ` +
      'and no fallback is configured for it; add a progressHarness.fallbacks rule pointing at a ' +
      'different account.'
    );
  }
  const hold = limitHold(opts.profile, opts.model);
  const until = hold ? ` until ${resetWords(hold)}` : '';
  return (
    `${opts.profile} (${opts.model}) is capped${until}${which} and no fallback is configured for it — ` +
    'the lane waits for the reset. Add a progressHarness.fallbacks rule to run a different account instead.'
  );
}

/** The chain ran out. One sentence naming the obstacle and what happens now, which differs by
 *  reason: a cap is a clock to wait out, an expired token and a blind model are gaps to configure. */
function stopped(
  why: FallbackWhy,
  hold: LimitHold | undefined,
  detail: string,
  bound: string,
): string {
  if (why === 'cap' && hold) {
    return `${hold.profile} is capped until ${resetWords(hold)}, and ${detail} — the lane waits for the reset`;
  }
  if (why === 'signedOut') {
    return `${bound} is signed out of the Claude CLI, and ${detail} — nothing runs until one of them is signed in`;
  }
  return `nothing configured can do this piece of work: ${detail}`;
}

/** The line that announces a stand-in actually running. USER RULING, 2026-09-21: no silent
 *  fallback — this sentence is that promise, and it names both ends and the reason. */
function movedReason(opts: {
  why: FallbackWhy;
  hold?: LimitHold;
  from: string;
  fromModel: string;
  to: string;
  toModel: string;
  need?: ModelCapability;
}): string {
  const because =
    opts.why === 'cap' && opts.hold
      ? `is capped until ${resetWords(opts.hold)}`
      : opts.why === 'signedOut'
        ? 'is signed out of the Claude CLI — its credentials have expired'
        : opts.why === 'runFailed'
          ? 'could not be run — the CLI exited without answering'
          : `cannot ${needWords(opts.need)}`;
  return (
    `${opts.from} (${opts.fromModel}) ${because} — running ${opts.to} (${opts.toModel}) instead, ` +
    'as configured'
  );
}

/** The capability in the words a person uses for it. */
function needWords(need?: ModelCapability): string {
  return need === 'vision' ? 'read images' : 'do this';
}

/** The reset as a person reads it: the CLI's own phrase when it gave one, else the clock we hold to. */
function resetWords(hold: LimitHold): string {
  return hold.limit.resetLabel
    ? `${hold.limit.resetLabel} (${untilInWords(hold.until)})`
    : untilInWords(hold.until);
}

/**
 * The line the log, the feed and the lane's row all carry when a cap is first seen. One sentence,
 * the CLI's own words quoted, and what the harness is doing about it — never a diagnosis of the
 * task, which is the whole failure this module exists to end.
 */
export function sessionLimitLine(opts: {
  lane: string;
  profile: string;
  model?: string;
  hold: LimitHold;
  subject?: string;
  fallbackTo?: string;
}): string {
  const on = opts.subject ? ` on ${opts.subject}` : '';
  const model = opts.model ? ` (${opts.model})` : '';
  const what = opts.fallbackTo
    ? `falling back to ${opts.fallbackTo}, as configured`
    : `no attempt is made until then, and nothing about the ${
        opts.subject ? 'task' : 'work'
      } is in question`;
  return (
    `the ${opts.lane} lane's account ${opts.profile}${model} is out of budget${on} — ` +
    `it answered "${opts.hold.limit.raw}", so the harness holds until ${resetWords(opts.hold)}; ${what}`
  );
}

/**
 * EVERY LIVE HOLD AS THE BOARD PAINTS IT — the one place that answers "which accounts are capped,
 * which lanes that stops, and what is running instead", so the row and the log cannot disagree.
 *
 * The fallback half is RESOLVED HERE rather than remembered from when the cap was recorded: the
 * user may add a rule, or switch a profile back on, while a hold is running, and the board should
 * show what the NEXT spawn will do — which is the same `pickFor` the next spawn will call.
 */
export function limitViews(opts: {
  assignments: Partial<Record<WorkerRole, WorkerAssignment>>;
  profiles: Profile[];
  fallbacks: FallbackRule[];
  disabledProfiles?: string[];
  defaultModel: string;
  now?: number;
}): LimitView[] {
  const now = opts.now ?? Date.now();
  return limitHolds(now).map(hold => {
    // A hold on ONE model stops only the lanes running that model; a hold with no model named is
    // account-wide and stops them all.
    const lanes = (Object.keys(opts.assignments) as WorkerRole[]).filter(
      role =>
        opts.assignments[role]?.profile.name === hold.profile &&
        (!hold.model || opts.assignments[role]?.model === hold.model),
    );
    // Any lane on that account answers the fallback question identically — the rules are keyed by
    // profile and model, and every lane on this account is running the same pair.
    const bound = lanes.map(role => opts.assignments[role]).find(Boolean);
    const stand = bound
      ? pickFor({
          assignment: bound,
          profiles: opts.profiles,
          fallbacks: opts.fallbacks,
          disabledProfiles: opts.disabledProfiles,
          defaultModel: opts.defaultModel,
          now,
        })
      : undefined;
    return {
      profile: hold.profile,
      kind: hold.limit.kind,
      raw: hold.limit.raw,
      until: hold.until,
      ...(hold.limit.resetLabel ? { resetLabel: hold.limit.resetLabel } : {}),
      lanes,
      ...(stand?.assignment
        ? { fallbackTo: `${stand.assignment.profile.name} (${stand.assignment.model})` }
        : stand?.reason
          ? { fallbackBlocked: stand.reason }
          : {}),
      // The promotion, when it is to someone ELSE before this account's own reset: work capped for
      // 20m while personal lifts in 23s → the card says "then personal in 23s — that cap lifts
      // first". When the earliest hop IS this account itself, its own countdown already says the
      // whole story, so nothing extra is painted.
      ...(stand?.resumeAt !== undefined &&
      stand.resumeTo &&
      stand.resumeTo.profile !== hold.profile
        ? {
            resumeAt: stand.resumeAt,
            nextUp: `${stand.resumeTo.profile} (${stand.resumeTo.model})`,
          }
        : {}),
    };
  });
}

/** What the user is told, once per account, when a cap first bites. */
export function sessionLimitAdvice(hold: LimitHold, fallbackTo?: string): string {
  const head = `${hold.profile} has hit its limit — "${hold.limit.raw}". The harness waits until ${resetWords(hold)} and then carries on by itself.`;
  return fallbackTo
    ? `${head} Meanwhile it is running ${fallbackTo}, which you configured as its fallback.`
    : `${head} To keep working through a cap, add a progressHarness.fallbacks rule for this profile naming the account and model that should run instead.`;
}
