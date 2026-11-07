/**
 * THE ACCOUNT IS OUT OF BUDGET UNTIL A STATED TIME — and that is not a worker that did nothing,
 * not a judge answering badly, and above all not a fact about the task.
 *
 * MEASURED 2026-09-21, 22:24-22:28 (the workspace's `.guide/harness.log`). The Claude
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
import type {
  ChainStepView,
  LaneChain,
  LaneRole,
  LaneStep,
  LimitView,
  Profile,
  WorkerRole,
} from '../shared/protocol.ts';
import type { ModelCapability } from './model-capability.ts';
import type { WorkerAssignment } from './harness.ts';
import { modelFor, standIn } from './assignments.ts';
import { stepsFor } from './lane-chains.ts';

/** Which budget ran out, as the CLI names it — `gone` is a model the CLI no longer has,
 *  `unavailable` a model the provider reported down (`modelUnavailable` in `server-error.ts`).
 *  Display only — every kind is handled the same way. */
export type LimitKind =
  | 'account'
  | 'fast'
  | 'gone'
  | 'monthly'
  | 'rate'
  | 'session'
  | 'unavailable'
  | 'usage'
  | 'weekly';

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
const LIMIT_PATTERNS: { kind: LimitKind; re: RegExp; opensLine?: true; claudeOnly?: true }[] = [
  // THE CLAUDE CLI PRINTS ITS CAP SENTENCE AS A LINE OF ITS OWN, so only a line it opens counts.
  // MEASURED 2026-10-08/10 (a workspace `.guide/harness.log`): opencode echoed a triage
  // brief whose attachment description, indented under `att:b1h7`, quoted `You've hit your weekly
  // limit · resets Oct 10 at 12am`, and OC plus its whole fallback chain held on the quote.
  { kind: 'session', re: /\byou(?:'|’)?ve hit your session limit\b/i, opensLine: true, claudeOnly: true },
  // MEASURED 2026-10-29 (a workspace `.guide/harness.log`): `You've hit your 5-hour limit · resets 7pm` —
  // unread, 21 tasks each got two dead runs and a parked question.
  { kind: 'session', re: /\byou(?:'|’)?ve hit your \d{1,2}-hour limit\b/i, opensLine: true, claudeOnly: true },
  { kind: 'weekly', re: /\byou(?:'|’)?ve hit your weekly limit\b/i, opensLine: true, claudeOnly: true },
  { kind: 'monthly', re: /\byou(?:'|’)?ve hit your monthly limit\b/i, opensLine: true, claudeOnly: true },
  { kind: 'fast', re: /\byou(?:'|’)?ve hit your fast limit\b/i, opensLine: true, claudeOnly: true },
  { kind: 'usage', re: /\byou(?:'|’)?ve hit your (?:usage )?limit\b/i, opensLine: true, claudeOnly: true },
  { kind: 'session', re: /\bsession limit reached\b/i },
  { kind: 'weekly', re: /\bweekly limit reached\b/i },
  { kind: 'usage', re: /\b(?:claude (?:ai )?)?usage limit reached\b/i },
  { kind: 'usage', re: /\b\d{1,2}-hour limit reached\b/i },
  { kind: 'rate', re: /\brate_limit_error\b/i },
  { kind: 'rate', re: /\brate limit (?:exceeded|reached)\b/i },
  { kind: 'rate', re: /\b429 too many requests\b/i },
  // OPENCODE'S FREE-TIER WORDING, read out of the installed binary (1.18.30): `GO_UPSELL_MESSAGE`
  // is the literal string "Free usage exceeded, subscribe to Go", and its free-tier dialog says
  // "Free limit reached". The CLI's own cap line is `Rate limit exceeded`, which the rate pattern
  // above already reads — MEASURED 2026-09-24 by running `opencode run --model opencode/big-pickle`
  // while that model was capped. These two are the free-tier phrasing of the same fact.
  { kind: 'usage', re: /\bfree usage exceeded\b/i },
  { kind: 'usage', re: /\bfree limit reached\b/i },
  // A MODEL THE CLI NO LONGER HAS. MEASURED 2026-10-17: `opencode/muse-spark-1.3-contributor-free`
  // left opencode's roster, and every run on it died in ~1s printing only `Unexpected server
  // error` last — read as a worker crash, two parked the task, the next stand-in never ran. Its
  // `level=ERROR` log line names the cause. Held like a cap: the lanes step past it, and the
  // 15-minute re-ask notices a model that comes back.
  { kind: 'gone', re: /\bProviderModelNotFoundError: Model not found\b/ },
  // AN UPSTREAM THAT REJECTS THE CREDENTIAL. MEASURED 2026-10-28: `opencode-go/beam-free` and
  // `opencode-go/iceman-contributor-free` log `AI_APICallError: Upstream request failed: Invalid
  // credential` at ERROR and `opencode run` retries forever. Held like a down model.
  { kind: 'unavailable', re: /\bUpstream request failed: Invalid credential\b/ },
  // The claude CLI's line for the same fact, MEASURED 2026-10-17: `claude -p --model
  // claude-nonexistent-9` exits 1 with it as its whole stdout.
  { kind: 'gone', re: /There(?:'|’)s an issue with the selected model\b/, opensLine: true },
  // AN ACCOUNT THE PROVIDER WILL NOT SERVE — billing, not budget. MEASURED 2026-11-06 22:00-22:40:
  // claude:personal answered every call with `Claude Code can't use your Claude subscription,
  // usually because a payment is past due` (exit 1); unread, 34 tasks were parked in 40 minutes.
  // No reset is named, so it holds LIMIT_WAIT_UNKNOWN_MS and is re-probed.
  { kind: 'account', re: /Claude Code can(?:'|’)?t use your Claude subscription\b/, opensLine: true, claudeOnly: true },
  { kind: 'account', re: /\bCredit balance is too low\b/, opensLine: true, claudeOnly: true },
];

/** `resets_at` as the API reports it: unix seconds (or ms, which is why the width is measured). */
const RESET_EPOCH = /\bresets?_at"?\s*[:=]\s*"?(\d{10,13})\b/i;
/**
 * `resets Oct 10 at 12am (Europe/Amsterdam)` — the weekly cap's form, MEASURED 2026-10-07 in
 * `.guide/harness.log`. Missing it held claude:personal 15m at a time for two days, retrying.
 */
const RESET_DATED =
  /\b(?:resets?|will reset)(?:\s+on)?\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:,?(?:\s+at)?\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?)?\s*(?:\(([^)]{1,40})\))?/i;
/** `resets 1:20am (Europe/Amsterdam)` / `resets at 3pm` / `will reset at 15:00`. */
const RESET_CLOCK =
  /\b(?:resets?|will reset)(?:\s+at)?\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*(?:\(([^)]{1,40})\))?/i;
/** `resets in 42 minutes`. */
const RESET_RELATIVE = /\bresets?\s+in\s+(\d{1,4})\s*(second|minute|hour)s?\b/i;
/**
 * EACH PROVIDER'S OWN WAY OF NAMING THE WAIT, as its API or CLI prints it into the error:
 *  - `retry-after: 42` (seconds; Anthropic, OpenAI, OpenRouter, any HTTP 429) / `retry-after-ms: 1500`
 *  - `anthropic-ratelimit-tokens-reset: 2026-10-28T12:30:00Z` (Anthropic API, RFC 3339)
 *  - `x-ratelimit-reset-requests: 1m30s` (OpenAI header) / `X-RateLimit-Reset: 1761654700000` (OpenRouter, epoch)
 *  - `Please try again in 6m0s` (OpenAI), `try again in 2 hours 5 minutes` (Codex CLI)
 *  - `"retryDelay":"37s"` / `Please retry in 37.5s` (Gemini), `retrying in 7206s` (opencode)
 */
const RETRY_AFTER = /\bretry-after(-ms)?"?\s*[:=]\s*"?(\d+(?:\.\d+)?)"?(?![\w.])/i;
const RESET_ISO =
  /\b(?:anthropic-)?ratelimit-[a-z-]*reset"?\s*[:=]\s*"?(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))/i;
const RESET_HEADER_EPOCH = /\bx-ratelimit-reset"?\s*[:=]\s*"?(\d{10,13})\b/i;
const DURATION = String.raw`(?:\d+(?:\.\d+)?\s*(?:ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?)(?![a-z]),?\s*(?:and\s+)?)+`;
const WAIT_IN = new RegExp(
  String.raw`(?:\bx-ratelimit-reset-[a-z]+"?\s*[:=]\s*"?|"retryDelay"\s*:\s*"|\b(?:try again|retry|retrying)\s+in\s+)(${DURATION})`,
  'i',
);
const DURATION_PART = /(\d+(?:\.\d+)?)\s*(ms|millisecond|s|sec|second|m|min|minute|h|hr|hour|d|day)s?(?![a-z])/gi;
const UNIT_MS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

function durationMs(text: string): number {
  let ms = 0;
  for (const [, n, unit] of text.matchAll(DURATION_PART)) {
    const u = unit.toLowerCase();
    ms += Number(n) * UNIT_MS[u.startsWith('mil') || u === 'ms' ? 'ms' : u[0]];
  }
  return Math.round(ms);
}

/** `resets next month` / `resets tomorrow` — a real answer with no usable instant in it. */
const RESET_VAGUE = /\bresets?\s+(next (?:month|week)|tomorrow|monthly|weekly)\b/i;

/** A margin past the stated reset, so the first run after a cap is not the one that races it. */
export const RESET_MARGIN_MS = 30_000;
/** Never hold for less than this, even if the stated reset is already behind us. */
export const LIMIT_WAIT_FLOOR_MS = 60_000;
/**
 * How long to hold when the cap named NO time. Not a backoff — it is the interval at which the lane
 * re-asks a question only the provider can answer, exactly like `NO_RULING_WAIT_MS`, and every
 * reply re-dates the hold from whatever the CLI says then.
 */
export const LIMIT_WAIT_UNKNOWN_MS = 15 * 60_000;
/**
 * How long to hold a model the CLI no longer has (`gone`). No provider will ever name a reset for
 * it, so re-asking every 15 minutes only re-proves the same "not found" (user report, 2026-10-17).
 * It is lifted early when model discovery lists it again (`liftGoneHolds`); a week is the backstop,
 * and stays under the ~24.8-day ceiling past which `setTimeout` fires at once.
 */
export const GONE_WAIT_MS = 7 * 24 * 60 * 60_000;

/**
 * Read a CLI's output (or a judge's reply) for a cap. `undefined` — the ordinary answer — means
 * this run's silence is not this, and it goes on to the judge exactly as before.
 *
 * `now` is injected rather than read, because the reset instant is computed from a wall-clock time
 * in a named zone and that arithmetic has to be testable without waiting for 1:20am.
 */
export function detectSessionLimit(
  text: string,
  now = Date.now(),
  backend?: string,
): SessionLimit | undefined {
  if (!text) return undefined;
  // CLAUDE'S CAP SENTENCE NEVER CHARGES AN OPENCODE MODEL. MEASURED 2026-10-26 14:31: OC
  // `flint-40b-free` held to Oct 30 on `You've hit your weekly limit` — claude:personal's own cap,
  // quoted in the run's output. opencode prints its provider's error, never that sentence.
  const patterns =
    backend === 'opencode' ? LIMIT_PATTERNS.filter(p => !p.claudeOnly) : LIMIT_PATTERNS;
  // A PHRASE IN A CODE SPAN IS QUOTED, NOT SAID. User report, 2026-10-01: a task's own text about
  // `Rate limit exceeded` held claude:personal and the notice quoted it mid-sentence. No CLI wraps
  // its cap line in backticks; prose and task text about caps do.
  const unquoted = text.replace(/`[^`\n]*`/g, ' ');
  const lines = unquoted.split('\n');
  const flat = unquoted.replace(/\s+/g, ' ').trim();
  const hit = patterns.find(p =>
    p.opensLine ? lines.some(line => line.search(p.re) === 0) : p.re.test(flat),
  );
  if (!hit) return undefined;
  const { resetsAt, resetLabel } = readReset(flat, now);
  return { kind: hit.kind, raw: quoteAround(flat, hit.re), resetsAt, resetLabel };
}

/**
 * A CAP READ OFF A RUN'S STDERR WHILE IT IS STILL RUNNING — the read that stops a lane freezing.
 *
 * MEASURED 2026-09-25 (`.guide/harness.log`, 11:25-12:23; opencode 1.18.30). `opencode run
 * --print-logs` writes every log line, its provider errors included, to STDERR — stdout carried
 * nothing — and on a 429 it does not exit: it sleeps on the gateway's retry-after ("retrying in
 * 7206s"). Only stdout was ever read for a cap, and only once the run had ended, so a capped
 * opencode worker sat for 141 minutes, a second one for 155, and two judges each ran into the
 * 420s timeout, while the lane's next step was free the whole time.
 *
 * Only lines a CLI prints as problems are read: opencode's `level=INFO` / `level=DEBUG` lines
 * carry session titles and paths, which can quote a task's words, and a task about rate limits
 * must not read as one. `undefined` = nothing in this chunk says the account is out.
 *
 * OPENCODE ECHOES TOOL OUTPUT RAW onto the same stderr, between its own `timestamp=… level=…`
 * lines (measured 2026-10-24, opencode 1.18.30). On 2026-10-24 a worker's grep printed a test line
 * quoting `API Error: rate_limit_error`, and the harness held the model and killed both live runs.
 * So for opencode only its own WARN/ERROR log lines are read.
 */
export function limitInLog(
  chunk: string,
  now = Date.now(),
  backend = 'claude',
): SessionLimit | undefined {
  const problems = chunk
    .split('\n')
    .filter(line =>
      backend === 'opencode'
        ? /^timestamp=\S+ level=(?:WARN|ERROR)\b/.test(line)
        : !/\blevel=(?:INFO|DEBUG)\b/.test(line),
    )
    .join('\n');
  return detectSessionLimit(problems, now, backend);
}

/**
 * A CAP READ OFF A FINISHED RUN'S STDOUT. A claude worker runs with `--output-format text`, so when
 * it exits 0 its stdout is the agent's final answer, and an answer can quote a cap: on 2026-09-30 a
 * worker's answer quoting opencode's `Rate limit exceeded` held `claude:work` / `claude-sonnet-5-5`
 * with no cap anywhere. A capped claude run never answers, so the CLI's cap sentence is its whole
 * output: on a clean exit only a single-line stdout is read. Any other exit, and opencode (whose
 * stdout is not the agent's prose), is read whole as before.
 */
export function limitInStdout(
  text: string,
  run: { backend: string; code?: null | number },
  now = Date.now(),
): SessionLimit | undefined {
  if (run.backend === 'claude' && run.code === 0 && text.trim().includes('\n')) return undefined;
  return detectSessionLimit(text, now, run.backend);
}

/** The cap in the CLI's own words: the sentence around the match, not the whole 6KB tail. */
function quoteAround(flat: string, re: RegExp): string {
  const at = flat.search(re);
  if (at < 0) return flat.slice(0, 200);
  const start = Math.max(0, at - 40);
  return flat.slice(start, Math.min(flat.length, at + 160)).trim();
}

/** The reset instant and the CLI's own phrase for it, from whichever form the message used. */
export function readReset(flat: string, now: number): { resetsAt?: number; resetLabel?: string } {
  const after = RETRY_AFTER.exec(flat);
  if (after) {
    const ms = Math.round(Number(after[2]) * (after[1] ? 1 : 1000));
    return { resetsAt: now + ms, resetLabel: `retry-after ${after[2]}${after[1] ? 'ms' : 's'}` };
  }
  const iso = RESET_ISO.exec(flat);
  if (iso && !Number.isNaN(Date.parse(iso[1]))) return { resetsAt: Date.parse(iso[1]), resetLabel: iso[1] };
  const headerEpoch = RESET_HEADER_EPOCH.exec(flat);
  if (headerEpoch) {
    const n = Number(headerEpoch[1]);
    const ms = n > 1e12 ? n : n * 1000;
    return { resetsAt: ms, resetLabel: new Date(ms).toISOString() };
  }
  const waitIn = WAIT_IN.exec(flat);
  if (waitIn && durationMs(waitIn[1]) > 0) {
    return { resetsAt: now + durationMs(waitIn[1]), resetLabel: `in ${waitIn[1].trim().replace(/[,.]$/, '')}` };
  }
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
  const dated = RESET_DATED.exec(flat);
  if (dated) {
    const at = datedWallClock(now, {
      month: MONTHS.indexOf(dated[1].toLowerCase()),
      day: Number(dated[2]),
      hour: dated[3] ? Number(dated[3]) : 0,
      minute: dated[4] ? Number(dated[4]) : 0,
      meridiem: dated[5]?.toLowerCase(),
      zone: dated[6],
    });
    const label = dated[0].replace(/^\b(?:resets?|will reset)(?:\s+on)?\s+/i, '').trim();
    return at === undefined ? { resetLabel: label } : { resetsAt: at, resetLabel: label };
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

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/**
 * THE INSTANT IT IS `month day, hour:minute` IN THAT ZONE. The message names no year: it is this
 * year in that zone, or next year when that is more than half a year behind (`Jan 2` read on
 * Dec 30). Unknown zone = local time, as in `nextWallClock`.
 */
function datedWallClock(
  now: number,
  at: { month: number; day: number; hour: number; minute: number; meridiem?: string; zone?: string },
): number | undefined {
  let hour = at.hour;
  if (at.meridiem === 'pm' && hour < 12) hour += 12;
  if (at.meridiem === 'am' && hour === 12) hour = 0;
  if (at.month < 0 || at.day < 1 || at.day > 31 || hour > 23 || at.minute > 59) return undefined;
  const year = zoneParts(now, at.zone).year;
  const instant = (y: number): number => {
    const wall = Date.UTC(y, at.month, at.day, hour, at.minute);
    // Two passes: the offset at the first guess can sit across a DST switch from the answer.
    const first = wall - zoneOffset(wall, at.zone);
    return wall - zoneOffset(first, at.zone);
  };
  const thisYear = instant(year);
  return thisYear < now - 183 * 86_400_000 ? instant(year + 1) : thisYear;
}

/** `zone`'s wall clock at `at`, minus `at` itself: its UTC offset then, in ms. */
function zoneOffset(at: number, zone?: string): number {
  const p = zoneParts(at, zone);
  return Date.UTC(p.year, p.month, p.day, p.hour, p.minute) - Math.floor(at / 60_000) * 60_000;
}

/** Calendar parts of `at` in `zone` (local when it is absent or unknown to the runtime). */
function zoneParts(
  at: number,
  zone?: string,
): { year: number; month: number; day: number; hour: number; minute: number } {
  if (zone) {
    try {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: zone,
        hourCycle: 'h23',
        year: 'numeric',
        month: 'numeric',
        day: 'numeric',
        hour: 'numeric',
        minute: 'numeric',
      }).formatToParts(new Date(at));
      const get = (type: string) => Number(parts.find(p => p.type === type)?.value);
      return { year: get('year'), month: get('month') - 1, day: get('day'), hour: get('hour'), minute: get('minute') };
    } catch {
      // An unknown zone name: fall through to local time.
    }
  }
  const local = new Date(at);
  return {
    year: local.getFullYear(),
    month: local.getMonth(),
    day: local.getDate(),
    hour: local.getHours(),
    minute: local.getMinutes(),
  };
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

/**
 * How long a lane holds for this cap, from `now`: to the stated reset, however far off. User ruling,
 * 2026-09-26: a capped model is not attempted until it is back — the 2h clamp that stood here
 * re-spawned into the same wall every two hours (OC's gateway said 2h+ on every probe that day).
 */
export function limitWaitMs(limit: SessionLimit, now = Date.now()): number {
  if (limit.kind === 'gone' && limit.resetsAt === undefined) return GONE_WAIT_MS;
  const raw =
    limit.resetsAt === undefined ? LIMIT_WAIT_UNKNOWN_MS : limit.resetsAt + RESET_MARGIN_MS - now;
  return Math.max(LIMIT_WAIT_FLOOR_MS, raw);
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
  /** When the cap was last read (epoch ms): a reply after this disproves it (`accountAnswered`). */
  noted?: number;
  /**
   * The backend's caps span models (`AgentBackend.capsSpanModels`), so this hold is the account's
   * budget and holds its other models too — except a weekly cap, which a model may have of its own,
   * and a model the CLI does not have (`gone`).
   * User report, 2026-10-01: opus was held on `claude:personal` while the triage and validate lanes
   * ran sonnet on it, and Claude Opus 5.5 and Sonnet 5.5 share one limit.
   */
  spansModels?: boolean;
}

/** Whether this hold stops `model` on its profile. */
export function holdStops(hold: LimitHold, model?: string): boolean {
  return !hold.model || hold.model === model || (hold.spansModels === true && !ownToModel(hold.limit.kind));
}

/** A hold kind that is one model's, even on a backend whose caps span models. */
function ownToModel(kind: LimitKind): boolean {
  return kind === 'weekly' || kind === 'gone' || kind === 'unavailable';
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
 * WHERE THE HOLDS OUTLIVE THE EXTENSION HOST — user message, 2026-09-26: "perserve models timeout
 * between window reloads". A reload restarts the host and empties `holds`, so a capped model came
 * back as free and the next spawn walked into the same wall. `workspaceState` in the host (one
 * window's own copy: two windows writing one `globalState` list would each overwrite the other's
 * holds), absent in tests.
 */
export interface HoldStore {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): PromiseLike<void>;
}

const HOLDS_KEY = 'progress-harness.sessionLimitHolds';
let store: HoldStore | undefined;

/** Bind the store and load what it kept, dropping holds that ran out while the window was down.
 *  Replaces the live holds: on activation there are none, and the stored list is the answer. */
export function persistSessionLimits(into: HoldStore, now = Date.now()): void {
  store = into;
  holds.clear();
  for (const hold of into.get<LimitHold[]>(HOLDS_KEY) ?? []) {
    if (hold.until > now) holds.set(holdKey(hold.profile, hold.model), hold);
  }
  save();
}

function save(): void {
  void store?.update(HOLDS_KEY, [...holds.values()]);
}

/**
 * Record a cap against a profile and return the hold. Re-reading the same cap RE-DATES the hold
 * from the newest message rather than stacking: the CLI's second sentence is the better information
 * (its `resets` moves as the window rolls), and two holds on one account would be two answers.
 */
export function noteSessionLimit(opts: {
  profile: string;
  model?: string;
  limit: SessionLimit;
  capsSpanModels?: boolean;
  now?: number;
}): LimitHold {
  const now = opts.now ?? Date.now();
  const prior = holds.get(holdKey(opts.profile, opts.model));
  // A reading that names no reset knows less than a live hold that was timed: keep the timed one.
  // MEASURED 2026-09-26: a gateway-timed 2h hold on big-pickle dropped to 15 minutes this way.
  if (prior && prior.until > now && opts.limit.resetsAt === undefined && prior.limit.resetsAt !== undefined) {
    return prior;
  }
  const hold: LimitHold = {
    profile: opts.profile,
    model: opts.model,
    limit: opts.limit,
    until: now + limitWaitMs(opts.limit, now),
    since: prior?.since ?? now,
    noted: now,
    ...(opts.capsSpanModels ? { spansModels: true } : {}),
  };
  holds.set(holdKey(opts.profile, opts.model), hold);
  save();
  return hold;
}

/**
 * The hold on this profile+model right now, or `undefined`. An elapsed hold is dropped as it is
 * read — "the hold expired" and "there was never one" are the same answer to a caller about to
 * spawn.
 *
 * An ACCOUNT-WIDE hold (one recorded with no model) answers for every model, and is checked first:
 * a cap that never named a model is a fact about the budget, not about one id. A hold on another
 * model answers too when it spans models (`holdStops`); the latest to lift is the one quoted.
 */
export function limitHold(
  profile: string,
  model?: string,
  now = Date.now(),
): LimitHold | undefined {
  const own = live(holdKey(profile, undefined), now) ?? (model ? live(holdKey(profile, model), now) : undefined);
  if (own || !model) return own;
  return limitHolds(now).filter(h => h.profile === profile && holdStops(h, model)).at(-1);
}

function live(key: string, now: number): LimitHold | undefined {
  const hold = holds.get(key);
  if (!hold) return undefined;
  if (hold.until > now) return hold;
  holds.delete(key);
  save();
  return undefined;
}

/** Every live hold, soonest reset first — for the wake scheduler and the board. */
export function limitHolds(now = Date.now()): LimitHold[] {
  const before = holds.size;
  for (const [key, hold] of holds) if (hold.until <= now) holds.delete(key);
  if (holds.size !== before) save();
  return [...holds.values()].sort((a, b) => a.until - b.until);
}

/**
 * WHAT A LIMIT WAKE TELLS THE ACTIVITY FEED — one line, or `undefined` for a wake that only rechecks.
 *
 * User report, 2026-10-13: the feed said "a session limit has reset; 3 accounts are still capped",
 * then "…2…" seconds later, every ~15 minutes for five hours. Those wakes were `LIMIT_WAIT_UNKNOWN_MS`
 * running out on caps that named no reset: a recheck, not a reset, and each one posted. Only a hold
 * that lapses at the time its message named is news; `armed` is the holds live when the wake was
 * set, `still` the holds live now.
 */
export function limitWakeNews(armed: LimitHold[], still: LimitHold[]): string | undefined {
  const back = armed.filter(
    h => h.limit.resetsAt !== undefined && !still.some(s => s.profile === h.profile && s.model === h.model),
  );
  if (!back.length) return undefined;
  const names = [...new Set(back.map(h => (h.model ? `${h.profile} (${h.model})` : h.profile)))].join(', ');
  return still.length
    ? `the session limit on ${names} has reset — the lanes are looking again; ${still.length} account${still.length > 1 ? 's are' : ' is'} still capped`
    : `the session limit on ${names} has reset — the lanes are looking again`;
}

/** Drop a hold (a run got through, or the user pressed "look again"). With no model, EVERY hold on
 *  the profile goes — "this account is fine again" cannot leave one of its models still held. */
export function clearSessionLimit(profile: string, model?: string): void {
  if (model !== undefined) {
    holds.delete(holdKey(profile, model));
    save();
    return;
  }
  for (const [key, hold] of holds) if (hold.profile === profile) holds.delete(key);
  save();
}

/**
 * THE USER PRESSED RETRY on a model that is off — user message, 2026-10-19: "We need a button to
 * retry model (e.g. if I get more tokens)." Every hold that stops `model` goes: its own, the
 * account-wide one, and a sibling's hold that spans models — dropping only its own would leave it
 * off. No model = the whole account. Still out of tokens? The next run re-reads the cap and
 * `noteSessionLimit` holds it again with a fresh time.
 */
export function retrySessionLimit(profile: string, model?: string): void {
  for (const [key, hold] of holds) {
    if (hold.profile === profile && (model === undefined || holdStops(hold, model))) holds.delete(key);
  }
  save();
}

/** Model discovery listed these models: a `gone` hold on any of them is wrong now, so it goes.
 *  Returns whether anything was lifted, so the caller knows to wake the lanes. */
export function liftGoneHolds(listed: string[]): boolean {
  const offered = new Set(listed);
  let lifted = false;
  for (const [key, hold] of holds) {
    if (hold.limit.kind !== 'gone' || !hold.model || !offered.has(hold.model)) continue;
    holds.delete(key);
    lifted = true;
  }
  if (lifted) save();
  return lifted;
}

/**
 * A RUN ON THIS ACCOUNT JUST GOT A REPLY FROM ITS PROVIDER — the holds that reply disproves go.
 *
 * MEASURED 2026-10-01: the board said `claude:work` was out of budget ("back in 7m") and hopped
 * three lanes off it while the task lane's opus worker ran on that same account, and Claude's own
 * usage panel had it at 16% of its session. The hold was on sonnet, read off a finished worker's
 * prose. A reply is the provider's own answer to "is this account capped", so it outranks any
 * sentence read earlier: the account-wide hold and the hold on the run's own model go, and — when
 * the backend's caps span models — so do the other models' holds, except weekly and `gone` ones.
 *
 * Only holds last read BEFORE `repliedAt`: a reply that left the provider before the cap did
 * proves nothing about it.
 */
export function accountAnswered(opts: {
  profile: string;
  model: string;
  repliedAt: number;
  capsSpanModels?: boolean;
}): void {
  let cleared = false;
  for (const [key, hold] of holds) {
    if (hold.profile !== opts.profile) continue;
    if ((hold.noted ?? hold.since) >= opts.repliedAt) continue;
    const disproved =
      !hold.model ||
      hold.model === opts.model ||
      (opts.capsSpanModels === true && !ownToModel(hold.limit.kind));
    if (!disproved) continue;
    holds.delete(key);
    cleared = true;
  }
  if (cleared) save();
}

/** Drop every hold — the test seam, and what a profile/root switch does. */
export function clearAllSessionLimits(): void {
  holds.clear();
  save();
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
 *  fact no probe can see, discovered by the spawn that refused; `switchedOff` = the user turned the
 *  account off on the Profiles tab. Absent = nothing was in the way.
 *
 *  USER RULING, 2026-09-24: "i should be able to select disabled profile. It will just cause
 *  fallbacks." A switched-off account is a legal thing to bind a lane to — the switch does not
 *  unpick it, it only moves the work down the chain. It had no `why` of its own and fell under
 *  `capability`, so the lane was told its model "cannot do this" when the truth was that the user
 *  had flipped a switch, and the advice was to add a rule pointing at a model that can. */
export type FallbackWhy = 'cap' | 'capability' | 'runFailed' | 'signedOut' | 'switchedOff';

/** What to run for a lane right now, and what happened to the binding it asked for. */
export interface RunnableChoice<R extends LaneRole = WorkerRole> {
  /** Set whenever the bound pair could not serve — the caller's "something happened" flag, which
   *  `hold` used to be before a blind model became a second reason to move. */
  why?: FallbackWhy;
  /** The assignment to actually spawn with. Absent = nothing may run; `reason` says why. */
  assignment?: WorkerAssignment<R>;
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
 * AN OFF SWITCH WITH A CLOCK ON IT — user message, 2026-09-25: "we still don't keep track of the
 * models that are off for a known interval of time. Those must be treated as disabled, and later
 * enabled as soon as interval is over." `offUntil` holds the instant (epoch ms) each time-boxed
 * switch ends. A listed name with no instant is off until the user flicks it back, exactly as
 * before; one whose instant has passed is ON again, with nothing pressed. Everything that reads
 * `disabledProfiles` reads it through this, so the walk and the Profiles tab cannot disagree.
 */
export function switchedOffAt(
  disabled: string[],
  offUntil: Record<string, number>,
  now: number,
): string[] {
  return disabled.filter(name => !(offUntil[name] !== undefined && offUntil[name] <= now));
}

/** The soonest instant a time-boxed switch still in force runs out — when the lanes must look
 *  again. `undefined` = no switch has a clock left to run. */
export function nextSwitchBackOn(
  disabled: string[],
  offUntil: Record<string, number>,
  now: number,
): number | undefined {
  const ends = switchedOffAt(disabled, offUntil, now)
    .map(name => offUntil[name])
    .filter((t): t is number => t !== undefined);
  return ends.length ? Math.min(...ends) : undefined;
}

/**
 * WHAT IS IN A STEP'S WAY, or `undefined` when nothing is. Asked identically of step 0 and of every
 * step below it — they are the same question, and one answer keeps them from drifting — and shared
 * with `chainTrace`, so what the board PAINTS about a step and what the next spawn DOES with it are
 * decided by one function rather than two that agree until they do not.
 */
function obstacleIn(opts: {
  profiles: Profile[];
  disabledProfiles?: string[];
  need?: ModelCapability;
  capable?: (profile: Profile, model: string) => boolean;
  signedOut?: (profile: Profile) => boolean;
  broken?: (profile: Profile, model: string) => boolean;
  now: number;
}): (profile: Profile, model: string, step: LaneStep) => FallbackWhy | undefined {
  const disabled = new Set(opts.disabledProfiles ?? []);
  return (profile, model, step) => {
    const hold = limitHold(profile.name, model, opts.now);
    // A cap first: an account that is ALSO signed out is still one whose budget returns at a stated
    // time, and that clock is the more useful of the two facts to carry. A cap outranks the switch;
    // the switch outranks everything a probe derived, because it is the one reason the USER chose.
    if (hold) return 'cap';
    if (step.off || disabled.has(profile.name)) return 'switchedOff';
    if (opts.signedOut?.(profile) ?? false) return 'signedOut';
    if (opts.broken?.(profile, model) ?? false) return 'runFailed';
    if (opts.need && !(opts.capable?.(profile, model) ?? true)) return 'capability';
    return undefined;
  };
}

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
export function pickFor<R extends LaneRole = WorkerRole>(opts: {
  /** The lane whose chain this is — carried straight onto the assignment that comes back. */
  role: R;
  /** The lane's chain in the user's order. Step 0 is what it wants to run; the rest stand in. */
  steps: LaneStep[];
  profiles: Profile[];
  /** `progressHarness.activeProfile` — the account step 0 runs as when it names a deleted one. */
  fallback?: string;
  /** Whether a CLI's live roster offers a model (`standIn`). */
  offers?: (backend: string, model: string) => boolean;
  /** `progressHarness.disabledProfiles` — whole accounts to step over wherever they appear. */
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
   * API refuses). Treated exactly like a signed-out or capped step: stepped over, and walked past.
   * This is how the judge gets its fallback for a dead spawn: the walk that used to cover account
   * state a probe can see now also covers the account state only a refused run reveals.
   */
  broken?: (profile: Profile, model: string) => boolean;
  now?: number;
}): RunnableChoice<R> {
  const now = opts.now ?? Date.now();
  const byName = new Map(opts.profiles.map(p => [p.name, p]));

  // The earliest live hold the walk meets — the step the lanes move to when it lifts (see
  // `RunnableChoice.resumeAt`). Kept from step 0's hold and from every step the walk passes over.
  let resume: { until: number; profile: string; model: string } | undefined;
  const noteHeld = (until: number, profile: string, model: string) => {
    if (!resume || until < resume.until) resume = { until, profile, model };
  };
  const withResume = (o: Omit<RunnableChoice<R>, 'resumeAt' | 'resumeTo'>): RunnableChoice<R> =>
    resume
      ? { ...o, resumeAt: resume.until, resumeTo: { profile: resume.profile, model: resume.model } }
      : o;

  const obstacle = obstacleIn({ ...opts, now });

  const head = opts.steps[0];
  // A LANE WITH NO CHAIN IS A LANE LEFT UNRUN, and it is not an obstacle — there is nothing to
  // announce and nothing to wait for. The caller never reaches here with one (`resolveAssignments`
  // gives it no assignment either), and if it does, silence is the honest answer.
  if (!head) return {};
  // Step 0 naming a deleted account runs as the default one, exactly as `resolveAssignments` says.
  const headProfile = byName.get(head.profile) ?? standIn(byName, opts, head.model);
  if (!headProfile) {
    return {
      why: 'capability',
      reason:
        `the ${opts.role} lane's first step names "${head.profile}", which is not an account in use ` +
        '— pick one for it on the Profiles tab, or remove the step.',
    };
  }
  const headModel = modelFor(headProfile, head.model);
  const headWhy = obstacle(headProfile, headModel, head);
  const boundHold = limitHold(headProfile.name, headModel, now);
  // Nothing in the way: the ordinary case, and it says nothing at all.
  if (!headWhy) {
    return {
      assignment: {
        role: opts.role,
        profile: headProfile,
        model: headModel,
        ...(head.effort ? { effort: head.effort } : {}),
      },
    };
  }
  if (boundHold) noteHeld(boundHold.until, headProfile.name, headModel);

  // WHY THE LANE MOVED is step 0's obstacle and only step 0's: the later steps explain why the
  // stand-in is the one it is (`refusal`), never what happened to the lane.
  const why = headWhy;
  let refusal: string | undefined;

  for (const step of opts.steps.slice(1)) {
    const target = byName.get(step.profile);
    if (!target) {
      refusal = `its next step names an account that is not in use ("${step.profile}")`;
      continue;
    }
    const model = modelFor(target, step.model);
    const blocked = obstacle(target, model, step);
    if (!blocked) {
      return withResume({
        why,
        ...(boundHold ? { hold: boundHold } : {}),
        fellBackFrom: headProfile.name,
        assignment: {
          role: opts.role,
          profile: target,
          model,
          ...(step.effort ? { effort: step.effort } : {}),
        },
        reason: movedReason({
          why,
          hold: boundHold,
          from: headProfile.name,
          fromModel: headModel,
          to: target.name,
          toModel: model,
          need: opts.need,
        }),
      });
    }
    const stepHold = limitHold(target.name, model, now);
    if (stepHold) noteHeld(stepHold.until, target.name, model);
    // This step cannot serve either: keep walking, and remember why it was passed over so the
    // sentence at the end names the last real obstacle rather than a generic "nothing ran".
    refusal =
      blocked === 'switchedOff'
        ? `its next step "${target.name}" (${model}) is switched off`
        : blocked === 'cap' && stepHold
          ? `its next step "${target.name}" (${model}) is capped as well (until ${resetWords(stepHold)})`
          : blocked === 'signedOut'
            ? `its next step "${target.name}" is signed out as well — sign it in from the Profiles tab`
            : blocked === 'runFailed'
              ? `its next step "${target.name}" (${model}) could not be run — the CLI exited without answering`
              : `its next step "${target.name}" (${model}) cannot ${needWords(opts.need)} either`;
  }

  // The chain is out. One sentence naming what stopped the lane and what happens now.
  return withResume({
    why,
    ...(boundHold ? { hold: boundHold } : {}),
    reason: refusal
      ? stopped(why, boundHold, refusal, headProfile.name)
      : noRuleReason({
          why,
          role: opts.role,
          profile: headProfile.name,
          model: headModel,
          need: opts.need,
        }),
  });
}

/**
 * A STEP AHEAD OF THE RUNNING ONE IS BACK — user message, 2026-09-25: "if we have a task running on
 * a fallback model, and a model that has a higher priority wakes up (tokens are available again),
 * the current model must stop and the prioritized model must continue the same session right away."
 *
 * The pair the lane would pick now (`pickFor`, same arguments), when it sits EARLIER in the chain
 * than `running`; `undefined` when the running pair is still the best that can serve. A running
 * pair no longer in the chain is outranked by any pick: the user took it out.
 */
export function outrankingPick(
  opts: Parameters<typeof pickFor<WorkerRole>>[0] & { running: { profile: string; model: string } },
): WorkerAssignment | undefined {
  const pick = pickFor(opts).assignment;
  if (!pick) return undefined;
  const byName = new Map(opts.profiles.map(p => [p.name, p]));
  const rank = (profile: string, model: string) => {
    const at = opts.steps.findIndex(s => {
      const p = byName.get(s.profile);
      return s.profile === profile && p && modelFor(p, s.model) === model;
    });
    return at < 0 ? Infinity : at;
  };
  return rank(pick.profile.name, pick.model) < rank(opts.running.profile, opts.running.model)
    ? pick
    : undefined;
}

function noRuleReason(opts: {
  why: FallbackWhy;
  role: LaneRole;
  profile: string;
  model: string;
  need?: ModelCapability;
}): string {
  const add = `add a step below it in the ${opts.role} lane's chain`;
  if (opts.why === 'capability') {
    return (
      `${opts.profile} (${opts.model}) cannot ${needWords(opts.need)} and the ${opts.role} lane has ` +
      `no step below it — ${add} naming a model that can.`
    );
  }
  // THE STOP-AND-ASK OF LAST RESORT, in one sentence rather than a parked question: an expired
  // token with no stand-in configured needs a person, and both ways out are named.
  if (opts.why === 'signedOut') {
    return (
      `${opts.profile} (${opts.model}) is signed out of the Claude CLI and the ${opts.role} lane has ` +
      `no step below it — sign it in from the Profiles tab, or ${add} to run a different account.`
    );
  }
  if (opts.why === 'switchedOff') {
    return (
      `${opts.profile} (${opts.model}) is switched off and the ${opts.role} lane has no step below ` +
      `it — switch it back on, or ${add} naming the account that stands in for it.`
    );
  }
  if (opts.why === 'runFailed') {
    return (
      `${opts.profile} (${opts.model}) could not be run — the CLI exited without answering — and the ` +
      `${opts.role} lane has no step below it; ${add} naming a different account.`
    );
  }
  const hold = limitHold(opts.profile, opts.model);
  const until = hold ? ` until ${resetWords(hold)}` : '';
  return (
    `${opts.profile} (${opts.model}) is capped${until} and the ${opts.role} lane has no step below ` +
    `it — the lane waits for the reset. ${add[0].toUpperCase()}${add.slice(1)} to run a different account instead.`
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
  if (why === 'switchedOff') {
    return `${bound} is switched off, and ${detail} — nothing runs until it is switched back on or a step below it can`;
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
      : opts.why === 'switchedOff'
        ? 'is switched off on the Profiles tab'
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

/** The reset as a person reads it — from `until` alone, the one clock the spawns obey too. */
function resetWords(hold: LimitHold): string {
  return `${clockAt(hold.until)} (${untilInWords(hold.until)})`;
}

/** "19:05" today, "Mon 19:05" within a week, "3 Oct 19:05" beyond — local time. */
export function clockAt(at: number, now = Date.now()): string {
  const d = new Date(at);
  const time = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  if (d.toDateString() === new Date(now).toDateString()) return time;
  if (at - now < 6 * 864e5) return `${d.toLocaleDateString('en-GB', { weekday: 'short' })} ${time}`;
  return `${d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} ${time}`;
}

/**
 * The line the log, the feed and the lane's row all carry when a cap is first seen. One sentence:
 * which account, until when, and what the harness is doing about it. The CLI's own words are not
 * in it — they are a window cut from a provider log (`AI_APICallError …`) — only the log adds them — never a diagnosis of the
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
  if (opts.hold.limit.kind === 'gone') {
    return (
      `the ${opts.lane} lane's account ${opts.profile}${model} no longer has that model${on} — ` +
      `the harness stops using it until model discovery lists it again; ${what}`
    );
  }
  if (opts.hold.limit.kind === 'unavailable') {
    return (
      `the ${opts.lane} lane's model ${opts.profile}${model} is unavailable upstream${on} — ` +
      `the harness asks it again at ${resetWords(opts.hold)}; ${what}`
    );
  }
  return (
    `the ${opts.lane} lane's account ${opts.profile}${model} is out of budget${on} — ` +
    `the harness holds until ${resetWords(opts.hold)}; ${what}`
  );
}

/**
 * THE LANE'S CHAIN AS THE BOARD PAINTS IT — the same walk `pickFor` performs, stopped where it
 * stops, with a state per step instead of one assignment at the end.
 *
 * USER RULING, 2026-09-25: "each lane should show personal fallback chain (up to active model),
 * showing in colors disabled, timeout (with time) and active." So the lane row carries the steps
 * the walk actually CONSIDERED and no further: everything above the running step is a row that was
 * tried and stepped over, with the reason it was stepped over and, for a cap, the instant it comes
 * back. The steps BELOW the running one are not painted — they were not consulted, and a list of
 * rows that had no part in this decision reads as a queue of things about to happen.
 *
 * It shares `obstacleIn` with `pickFor` rather than re-deriving the states: a board that disagreed
 * with the spawn about which step is running would be worse than no board at all.
 */
export function chainTrace(opts: {
  role: WorkerRole;
  steps: LaneStep[];
  profiles: Profile[];
  disabledProfiles?: string[];
  need?: ModelCapability;
  capable?: (profile: Profile, model: string) => boolean;
  signedOut?: (profile: Profile) => boolean;
  broken?: (profile: Profile, model: string) => boolean;
  now?: number;
}): ChainStepView[] {
  const now = opts.now ?? Date.now();
  const obstacle = obstacleIn({ ...opts, now });
  const byName = new Map(opts.profiles.map(p => [p.name, p]));
  const out: ChainStepView[] = [];
  for (const step of opts.steps) {
    const profile = byName.get(step.profile);
    // A step naming an account that is no longer in use is painted, not skipped: it is a row the
    // user wrote, and a chain that silently omitted it would hide why the lane moved past it.
    if (!profile) {
      out.push({ profile: step.profile, model: step.model, state: 'missing' });
      continue;
    }
    const model = modelFor(profile, step.model);
    const why = obstacle(profile, model, step);
    if (!why) {
      out.push({ profile: profile.name, model, state: 'running' });
      // THE WALK ENDS HERE, exactly as the spawn's does.
      return out;
    }
    const hold = why === 'cap' ? limitHold(profile.name, model, now) : undefined;
    out.push({
      profile: profile.name,
      model,
      state: why,
      ...(hold ? { until: hold.until } : {}),
    });
  }
  // Fell off the end: every step is in the way, and the lane runs nothing. Nothing is appended —
  // the rows already say, one by one, why.
  return out;
}

/**
 * A LANE'S SPAWN-TIME WALK, FOR AS LONG AS IT IS STILL TRUE — `undefined` once the step it runs is
 * out of budget. User report, 2026-10-01: the triage lane painted claude:work (claude-sonnet-5-5)
 * "runs this" from the walk its last worker was spawned on, while the card above it said that very
 * pair was capped for 14 minutes. The caller walks live instead, which is what the next spawn does.
 */
export function traceStillRunning(
  trace: ChainStepView[] | undefined,
  now = Date.now(),
): ChainStepView[] | undefined {
  const running = trace?.find(step => step.state === 'running');
  if (!running || limitHold(running.profile, running.model, now)) return undefined;
  return trace;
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
  /** Every lane's chain — the stand-in is resolved per LANE now, because each has its own order. */
  chains: LaneChain[];
  disabledProfiles?: string[];
  now?: number;
}): LimitView[] {
  const now = opts.now ?? Date.now();
  // ONE CARD PER ACCOUNT, however many holds it has.
  //
  // MEASURED 2026-09-25: `claude:personal` hit one session limit and the board drew it twice — "in
  // 1h 58m · no lane is bound to it · no fallback configured for it" above "in 1h 59m · triage,
  // task, validate lanes have it further down their chains · running OC (opencode/big-pickle)
  // instead". Two rows, one fact, and the reader's fair question was whether the harness had
  // started running two of something. Holds are keyed by profile AND model on purpose (a cap the
  // CLI pinned to one model must not stop the others), but the CARD is about an account, so the
  // holds on one account are answered together and the models they name are said out loud.
  //
  // A HELD MODEL NOTHING NAMES ANY MORE IS NOT SHOWN. User message, 2026-10-26: "I removed the
  // no-longer provided model from profiles, but it still is listed in out of budget list, though
  // no profile refers to it anymore". Nothing will run it, so its hold answers no question; read
  // here, every frame, so holds saved before the removal go too.
  const named = new Set([
    ...opts.profiles.flatMap(p => p.models.map(m => holdKey(p.name, m))),
    ...opts.chains.flatMap(c => c.steps.map(s => holdKey(s.profile, s.model))),
    ...Object.values(opts.assignments).map(a => holdKey(a!.profile.name, a!.model)),
  ]);
  const byProfile = new Map<string, LimitHold[]>();
  for (const hold of limitHolds(now)) {
    if (hold.model && !named.has(holdKey(hold.profile, hold.model))) continue;
    const group = byProfile.get(hold.profile);
    if (group) group.push(hold);
    else byProfile.set(hold.profile, [hold]);
  }
  return [...byProfile.values()].map(group => {
    // The card counts down to the LAST hold to lift: that is when the account is wholly back, and
    // a countdown that ran out while one of its models was still capped would send the reader to
    // look for a lane that cannot start yet. Everything else quoted comes from that same hold.
    const hold = group.reduce((a, b) => (b.until > a.until ? b : a));
    // A hold on ONE model stops only the lanes running that model; a hold with no model named, or
    // one that spans models, is account-wide and stops them all.
    const lanes = (Object.keys(opts.assignments) as WorkerRole[]).filter(role => {
      const asg = opts.assignments[role];
      return (
        asg?.profile.name === hold.profile && group.some(h => holdStops(h, asg?.model))
      );
    });
    // LANES THAT HAVE A CAPPED PAIR IN THEIR CHAIN, whatever they are running right now.
    //
    // MEASURED 2026-09-24, 21:43: the cap on `claude:personal` bit, the task lane stepped to its
    // configured next row (`OC (opencode/big-pickle)`) and RAN it — the log says so in those words.
    // From that moment no assignment pointed at the capped account any more, so `lanes` was empty,
    // no chain was consulted, and the board told the user the opposite of what had just happened:
    // "no lane is bound to it · no fallback configured for it — add one in the Profiles tab". The
    // fallback working is exactly what erased the evidence that it exists. A cap belongs to an
    // ACCOUNT (see the head of this file), so the question "what stands in for it" is answered from
    // the CHAINS, which say what the next spawn will do, not from an assignment that has already
    // moved on.
    const chainLanes = opts.chains
      .filter(c =>
        c.steps.some(s => s.profile === hold.profile && group.some(h => holdStops(h, s.model))),
      )
      .map(c => c.role)
      .filter(role => !lanes.some(lane => lane === role));
    // EACH LANE ANSWERS THE FALLBACK QUESTION ITS OWN WAY NOW — two lanes on one capped account may
    // step to two different stand-ins, because the order is per lane. The card names the first
    // lane's, which is the one whose row sits at the top of the group it describes.
    const lane = lanes[0] ?? chainLanes[0];
    const stand = lane
      ? pickFor({
          role: lane,
          steps: stepsFor(opts.chains, lane),
          profiles: opts.profiles,
          disabledProfiles: opts.disabledProfiles,
          now,
        })
      : undefined;
    // The models actually held. EMPTY MEANS THE WHOLE ACCOUNT: one hold with no model of its own
    // covers every model on it, so naming the others beside it would understate what is stopped.
    const models = group.some(h => !h.model)
      ? []
      : group
          .map(h => ({
            model: h.model!,
            until: h.until,
            ...(h.limit.kind === 'gone' ? { gone: h.limit.raw } : {}),
          }))
          .sort((a, b) => a.model.localeCompare(b.model));
    return {
      profile: hold.profile,
      kind: hold.limit.kind,
      raw: hold.limit.raw,
      until: hold.until,
      lanes: [...lanes, ...chainLanes],
      stopped: lanes,
      models,
      ...(stand?.assignment
        ? { fallbackTo: `${stand.assignment.profile.name} (${stand.assignment.model})` }
        : stand?.reason
          ? { fallbackBlocked: stand.reason }
          : {}),
      // The promotion, when it is to someone ELSE before this account's own reset: work capped for
      // 20m while personal lifts in 23s → the card says "then personal in 23s — that cap lifts
      // first". When the earliest step IS this account itself, its own countdown already says the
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

/** What the user is told, once per account, when a cap first bites. The CLI's words are not
 *  quoted: they are a window cut from worker output, and read mid-sentence on their own. */
export function sessionLimitAdvice(hold: LimitHold, fallbackTo?: string): string {
  const who = hold.model ? `${hold.profile} (${hold.model})` : hold.profile;
  const head =
    hold.limit.kind === 'gone'
      ? `${who}: the CLI no longer offers this model. Its lanes stop using it until model discovery lists it again.`
      : hold.limit.kind === 'unavailable'
        ? `${who}: the provider reports the model unavailable. Its lanes try it again at ${resetWords(hold)}.`
        : `${who} is out of budget until ${resetWords(hold)}. Its lanes resume by themselves then.`;
  const guess =
    hold.limit.kind !== 'gone' && hold.limit.resetsAt === undefined
      ? ` The provider named no reset time, so ${LIMIT_WAIT_UNKNOWN_MS / 60_000}m is a guess.`
      : '';
  return fallbackTo
    ? `${head}${guess} Until then they run ${fallbackTo}, the fallback you configured.`
    : `${head}${guess} To keep working until then, add a step below it in the lane's chain naming another account and model.`;
}
