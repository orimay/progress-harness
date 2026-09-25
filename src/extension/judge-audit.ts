/**
 * THE JUDGE'S FAILED SPAWNS, REMEMBERED — who refused to rule and why, so the next ruling does not
 * pay the same dead spawn to find out the same thing.
 *
 * MEASURED 2026-09-23 (`.guide/harness.log` in `~/Projects/private`): the judge exited 1 with an
 * Anthropic API error on stderr (`err_fae2fede`, `err_78849f99`, `err_896d8b6a`, `err_fec07be9`)
 * and nothing on stdout. Four runs of one healthy task each paid the same dead spawn, and the task
 * was parked on a question about ITSELF. The failure is invisible to a pre-spawn probe — the pair
 * is not signed out, not capped, not disabled — so only the refused spawn reveals it. Each refusal
 * is therefore LEARNED once here instead of once per ruling: `rememberedJudgeRefusals` feeds the
 * next `judgeFor`'s walk, and the spawn those refusals came from is not spent again.
 *
 * It is the JUDGE's memory only. A lane's worker is not steered by it: a pair can refuse a judge
 * and still serve a worker (or the other way round), and neither population trusts the other's
 * facts. The lanes keep their own detection (`session-limit.ts`, `auth-status.ts`); this module
 * answers exactly one question — "may this pair be asked to rule again?".
 *
 * In memory on purpose, exactly like the session-limit holds: the three supervisors are independent
 * callers that must see ONE answer, and module state is that answer. A host reload forgets the
 * spell, which is a fair price — the cost of forgetting is one dead spawn and one re-learned
 * refusal, and the account may well have recovered while the window ran.
 *
 * The KIND is the classifier the user asked for, and it is deliberately NARROW like the limit
 * patterns in `session-limit.ts`: a signature has to be one of the measured shapes before the
 * sentence is told apart. A refusal that matches none of them is `unknown` — still remembered,
 * still not counted against any task, just unnamed.
 */
import type { SessionLimit } from './session-limit.ts';
import type { WorkerRole } from '../shared/protocol.ts';

export type JudgeRefusalKind =
  /** The provider refused the request (API error refs, status codes, overload). */
  | 'api'
  /** The account's credentials could not be used (OAuth, keys, billing). */
  | 'auth'
  /** The account was out of budget, in a form the CLI did not render as its cap sentence. */
  | 'limits'
  /** The judge ran the whole window without answering. */
  | 'timeout'
  /** The CLI itself would not start (missing binary, immediate exit, bad environment). */
  | 'spawn'
  /** Nothing the narrow signatures can name. */
  | 'unknown';

const KINDS: { kind: JudgeRefusalKind; re: RegExp }[] = [
  { kind: 'api', re: /\berr_[0-9a-f]{8,}\b/i },
  { kind: 'api', re: /\b(?:401|403|429)\b/ },
  { kind: 'api', re: /\b(?:overload(?:ed)?|service unavailable|temporarily (?:unavailable|down))\b/i },
  { kind: 'auth', re: /\b(?:oauth|unauthori[sz]ed|not authori[sz]ed|access denied|authentication|invalid api key|api key|billing|payment)\b/i },
  { kind: 'limits', re: /\b(?:session limit|usage limit|weekly limit|monthly limit|rate ?limit|quota)\b/i },
  { kind: 'timeout', re: /\bdid not answer within\b/i },
  { kind: 'spawn', re: /\b(?:exited .* without answering|command not found|enoent|spawn )\b/i },
];

/** Which class of refusal a sentence is, by the narrow signatures above. */
export function classifyJudgeRefusal(what: string): JudgeRefusalKind {
  const flat = what.replace(/\s+/g, ' ').trim();
  for (const { kind, re } of KINDS) if (re.test(flat)) return kind;
  return 'unknown';
}

/** What a judge-run failure has to tell the audit, whatever its cause. */
export interface JudgeRunDetail {
  /** The CLI's own refusal, whitespace-collapsed and tail-clamped — what the log and the feed quote. */
  err: string;
  /** The process exit status, when the CLI was spawned and closed on its own. Absent = it never
   *  started, or was killed (timeout). */
  exitCode?: number;
  /** How long the spawn was allowed to run before it refused (ms). 0 = it never started. */
  durationMs: number;
  /** Set when the judge's own stderr said its account is out of budget (`limitInLog`) — the
   *  refusal is then a cap, and the pair is held like any lane's. */
  limit?: SessionLimit;
}

/** A judge-run rejection that carries its audit fields with it, so the caller does not re-derive
 *  them from a string. */
export type JudgeRunError = Error & JudgeRunDetail;

/** The one place a judge-run failure becomes an Error, so `exitCode`/`durationMs` are always on
 *  the object `judgeFor` catches and not just buried in the message. */
export function judgeRunError(detail: JudgeRunDetail): JudgeRunError {
  const err = Object.assign(new Error(detail.err), { err: detail.err, durationMs: detail.durationMs }) as JudgeRunError;
  if (detail.exitCode !== undefined) err.exitCode = detail.exitCode;
  if (detail.limit) err.limit = detail.limit;
  return err;
}

/** THE MEMORY WINDOW. How long a refusal keeps a pair out of the JUDGE's walk. Long enough that a
 *  run that refused five times in three minutes (the measured shape) is not re-poked within it;
 *  short enough that a transient outage does not leave a recovered account un-judged for hours. */
export const JUDGE_MEMORY_MS = 30 * 60_000;

/** One remembered refusal, newest-first per pair. */
export interface JudgeFailure extends JudgeRunDetail {
  profile: string;
  model: string;
  kind: JudgeRefusalKind;
  /** The lane that asked for the ruling, when it is known at the spawn. */
  lane?: WorkerRole;
  /** The task the ruling was about, when known. Far from the point (the refusal is an account
   *  fact, not a subject fact), but it makes the audit the full story of who was refused when. */
  taskId?: string;
  /** Epoch ms of the newest refusal. */
  at: number;
  /** Refusals of this pair inside the memory window. */
  count: number;
  /** Epoch ms of the first refusal in this spell. */
  since: number;
}

const failures = new Map<string, JudgeFailure>();

const key = (profile: string, model: string) => `${profile}\u0000${model}`;

/** Record a judge that could not be run. The pair joins (or re-dates) the memory; a spell inside
 *  the window counts from its first refusal, a fresh one starts over. Returns the failure as
 *  remembered, for the caller's own line if it wants one. */
export function noteJudgeFailed(opts: {
  profile: string;
  model: string;
  err: string;
  kind: JudgeRefusalKind;
  exitCode?: number;
  durationMs: number;
  lane?: WorkerRole;
  taskId?: string;
  now?: number;
}): JudgeFailure {
  const now = opts.now ?? Date.now();
  const prior = failures.get(key(opts.profile, opts.model));
  const sameSpell = prior !== undefined && now - prior.at < JUDGE_MEMORY_MS;
  const failure: JudgeFailure = {
    profile: opts.profile,
    model: opts.model,
    err: opts.err,
    kind: opts.kind,
    ...(opts.exitCode !== undefined ? { exitCode: opts.exitCode } : {}),
    durationMs: opts.durationMs,
    ...(opts.lane ? { lane: opts.lane } : {}),
    ...(opts.taskId ? { taskId: opts.taskId } : {}),
    at: now,
    count: sameSpell ? prior.count + 1 : 1,
    since: sameSpell ? prior.since : now,
  };
  failures.set(key(opts.profile, opts.model), failure);
  return failure;
}

/** A pair that RULED is a health pair — it read a case to the end, so the spell of refusals is
 *  over. Forgetting it lets a recovered account be the bound judge again the very next ruling. */
export function noteJudgeSucceeded(profile: string, model: string): void {
  failures.delete(key(profile, model));
}

/** The pairs to walk past on the NEXT ruling, as the keys `judgeFor`'s `dead` set is keyed by
 *  (`${profile}\u0000${model}`). Expired entries leave as they are read, like the cap holds. */
export function rememberedJudgeRefusals(now = Date.now()): string[] {
  const out: string[] = [];
  for (const [k, f] of failures) {
    if (now - f.at < JUDGE_MEMORY_MS) out.push(k);
    else failures.delete(k);
  }
  return out;
}

/** Every failure the session still remembers, newest first — the audit the board and the feed can
 *  answer "which judge accounts refused, how often, and why" from. */
export function judgeFailures(now = Date.now()): JudgeFailure[] {
  for (const [k, f] of failures) if (now - f.at >= JUDGE_MEMORY_MS) failures.delete(k);
  return [...failures.values()].sort((a, b) => b.at - a.at);
}

/** Drop the whole memory — the test seam, and what a profile/root switch does. */
export function clearAllJudgeAudit(): void {
  failures.clear();
}