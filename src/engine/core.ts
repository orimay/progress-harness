/**
 * Harness-agnostic decision core for the progress-guide plugin. Pure logic, no Bun/fs:
 * the OpenCode plugin imports this directly; the Claude Code bash hooks reach it through
 * `cli.ts`. ONE source of truth for the decision trees and the NON-STOP budgets so the two
 * runtimes cannot drift. Kept separate from engine.ts (which renders messages) so decisions
 * are unit-testable without any I/O.
 */

export interface GuideCounts {
  open: number;
  active: number;
  /** Tasks awaiting an independent check (state `validating`). Optional because a tracker build
   *  that predates the state simply never reports one — absent means 0. */
  validating?: number;
  blocked: number;
  questions: number;
  feedback: number;
  unprocessed: number;
  /**
   * The TRIAGE lane's occupancy: unprocessed messages a triage run has checked out. `active`
   * counts TASKS only, and triage never holds one, so without this a working triage lane and an
   * idle tracker read identically. Optional because pre-`triaging` guide-cli builds (and every
   * counts literal that predates it) simply have no such lane occupied — absent means 0.
   */
  triaging?: number;
  /**
   * The honest not-done pool size — every task that is neither `done` nor `archived`, counted
   * straight off state (guide-cli's `TaskCounts.remaining`, `db/tasks.ts`). `open` only ever
   * counts what is dispatchable NOW, and reporting it alone is the exact complaint this field
   * fixes: a user compared `open: 2` against a raw SurrealQL count of 35 not-done tasks and asked
   * "how come we have way more open than you report". Optional because pre-`06fdf1af` guide-cli
   * builds carry no such field — absent means 0, so an old build still normalizes without a crash.
   */
  remaining?: number;
  /**
   * Non-terminal, unblocked tasks parked on an unanswered embedded question (guide-cli's
   * `TaskCounts.parked`) — the other bucket `open` silently drops. Same absent-means-0 rule as
   * `remaining`.
   */
  parked?: number;
  /**
   * The ALL-TIME number of `done` tasks (guide-cli's `TaskCounts.done`). Not a per-day figure and
   * not meant to be painted raw: the board turns RISES in it into "finished since this window
   * opened" (`extension/activity.ts`). Optional on the same absent-means-0 rule as the fields
   * above — a counts literal that predates it still normalizes.
   */
  done?: number;
  /** User messages triaged but not yet judged fulfilled. Absent = not read. */
  unfulfilled?: number;
  /** ALL-TIME fulfilled user messages; the board turns rises in it into "this session", like `done`. */
  fulfilled?: number;
  /**
   * THE GRACEFUL STOP: someone asked for both lanes to quiesce (the stop button in the Progress
   * Harness UI, or `guide pause` — the tracker's `.guide/stop-requested` sentinel, reported as
   * `stop_requested`). It withholds the SPAWN of the next lane worker and nothing else: whatever
   * is in flight runs to its normal end and lands its tracker writes, because no gate here is
   * consulted mid-unit. Absent (every pre-sentinel tracker build) means not stopped.
   */
  /**
   * How many seconds ago the in-progress run was STARTED (`task.started_at`, emitted by the
   * tracker as `active_started_seconds_ago`). `undefined` when nothing is in progress, or when the
   * tracker build predates the field — and `undefined` grants no grace, so an older CLI simply
   * behaves the way it always did.
   *
   * It exists for ONE decision (`abandonedLanes` in delegate.ts): a checkout that a liveness probe
   * cannot account for is orphaned ONLY if it has also been sitting long enough that a live worker
   * would have registered by now. Without the age, a worker that has just rendered the start page
   * — task already `in_progress`, liveness sentinel not yet on disk — is indistinguishable from a
   * worker that died holding the lane, and the parent dispatches a SECOND worker onto it.
   */
  activeStartedSecondsAgo?: number;
  stopRequested?: boolean;
}

/**
 * Which pool a worker owns. Triage and execution run CONCURRENTLY on one tracker, so each
 * worker must be gated by its own pool only — otherwise a triage worker is held hostage by the
 * tasks it just created, and a task worker by messages it must never touch.
 */
export type WorkerRole = 'task' | 'triage';

export type GateDecision =
  | { action: 'done' }
  | { action: 'fulfillment'; nextContinues: number }
  | { action: 'questions'; nextContinues: number }
  | { action: 'release'; reason: 'stagnant' }
  | { action: 'step'; nextContinues: number };

export const MAX_CONTINUES = 10;
export const HARD_MAX = 25;

/**
 * Normalize raw `guide-cli counts --json` output into `GuideCounts`. guide-cli emits the
 * unprocessed-message tally as `unprocessed_messages`; every decision here reads `unprocessed`,
 * so without this mapping the field lands as `undefined` — unprocessed messages silently stop
 * counting as actionable work. Returns null for anything that isn't an object so callers
 * fail closed instead of treating a broken tracker as "nothing to do".
 */
export function normalizeCounts(raw: unknown): GuideCounts | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const c = raw as Record<string, unknown>;
  const num = (v: unknown): number => (typeof v === 'number' ? v : 0);
  return {
    open: num(c.open),
    active: num(c.active),
    blocked: num(c.blocked),
    questions: num(c.questions),
    // `feedback ?? clarify`: the state was RENAMED from `clarify` to `feedback` in guide-cli, and
    // the plugin and the CLI are installed separately, so a machine can run a new plugin against
    // an older CLI (or the reverse) for a while. Reading only the new key would make a parked
    // decision silently count as 0 during that window — exactly the failure `unprocessed_messages`
    // above documents. The legacy key is READ here and printed nowhere.
    feedback: num(c.feedback ?? c.clarify),
    unprocessed: num(c.unprocessed_messages ?? c.unprocessed),
    triaging: num(c.triaging),
    remaining: num(c.remaining),
    parked: num(c.parked),
    // The tracker emits it snake_cased, like `unprocessed_messages` above; the camel spelling is
    // accepted too so a literal written in these tests reads the way the interface does.
    stopRequested: c.stop_requested === true || c.stopRequested === true,
    // The age of the in-progress run, in seconds. Passed through ONLY when the tracker actually
    // reported a number: `null` (nothing in progress) and a missing field (an older tracker) must
    // both stay `undefined`, because 0 would read as "started this instant" and grant a grace
    // window over a lane nobody is on.
    activeStartedSecondsAgo:
      typeof c.active_started_seconds_ago === 'number'
        ? c.active_started_seconds_ago
        : typeof c.activeStartedSecondsAgo === 'number'
          ? c.activeStartedSecondsAgo
          : undefined,
  };
}

export function isActionable(counts: GuideCounts): boolean {
  return counts.open > 0 || counts.active > 0 || counts.unprocessed > 0;
}

/**
 * Is there a decision ALREADY RECORDED that only the user can resolve? Questions and
 * clarifications are the same thing to every caller that asks "is there anything to ask about",
 * so both the stop gate (`decideGate`) and the ask-guard's mid-batch release (`onAskGuard`) read
 * it from here rather than each spelling out the two fields — they must never disagree about what
 * "mid question-batch" means, or the gate forces an ask the guard then blocks.
 */
export function hasPendingDecision(counts: GuideCounts): boolean {
  return counts.questions > 0 || counts.feedback > 0;
}

/**
 * One NON-STOP gate decision (the Stop hook's onStep/onQuestion/onExit decision tree).
 * - Pending questions in QUESTION MODE (askMode already set, or all actionable work drained)
 *   -> continue forcing the ask. Questions are resolved only by the USER via the ask tool;
 *   answering reopens the task, so the agent stays in ask-mode until NO questions remain, then
 *   works the reopened items. The stagnant valve still bounds an unresponsive user.
 * - Actionable work (not in ask-mode) -> continue one unit (`step`), release VISIBLY once
 *   MAX_CONTINUES stagnant stops accumulate.
 * - No open work, but the next step is a fulfillment message -> continue for it.
 * - Nothing at all    -> allow the stop (`done`).
 */
export function decideGate(input: {
  counts: GuideCounts;
  continues: number;
  stepOut: string;
  maxContinues?: number;
  askMode?: boolean;
}): GateDecision {
  const max = input.maxContinues ?? MAX_CONTINUES;
  const questionsPending = hasPendingDecision(input.counts);
  if (questionsPending && (input.askMode === true || !isActionable(input.counts))) {
    if (input.continues >= max) return { action: 'release', reason: 'stagnant' };
    return { action: 'questions', nextContinues: input.continues + 1 };
  }
  if (isActionable(input.counts)) {
    if (input.continues >= max) return { action: 'release', reason: 'stagnant' };
    return { action: 'step', nextContinues: input.continues + 1 };
  }
  // A real fulfillment page's STEP line always carries the router's own page marker
  // (`STEP {"page":"fulfillment",...}`, step.ts's `stepLine`) — a loose /fulfillment/i substring
  // test also matched the TRIAGE lane's genuinely-clear message ("nothing awaiting fulfillment"),
  // so a drained triage worker was told forever that a fulfillment page was pending and could
  // never stop (observed 11+ identical repeats in one session). The JSON page marker is the one
  // string only an actual fulfillment page emits.
  if (input.stepOut.includes('"page":"fulfillment"')) {
    return { action: 'fulfillment', nextContinues: input.continues + 1 };
  }
  return { action: 'done' };
}

export type FailClosedDecision =
  | { action: 'release'; reason: string }
  | { action: 'step'; nextContinues: number };

/**
 * Tracker unreachable (counts failed): fail-closed, but never block-loop forever.
 * Below HARD_MAX keep forcing continuations; at HARD_MAX release visibly.
 */
export function decideFailClosed(input: {
  continues: number;
  hardMax?: number;
}): FailClosedDecision {
  const hardMax = input.hardMax ?? HARD_MAX;
  if (input.continues >= hardMax) return { action: 'release', reason: 'hard-ceiling' };
  return { action: 'step', nextContinues: input.continues + 1 };
}

// ---------------------------------------------------------------------------
// Context folding — WHEN a session's history gets re-summarized (folded).
// ---------------------------------------------------------------------------
// Both runtimes re-send the whole unfolded window on every turn, so a long worker session
// spends most of its input on history it has already read (`cache_read` ~77% of spend in the
// measured transcripts). Folding replaces that history with a summary the harness can fit and
// re-send cheaply. The trigger is the same signal both runtimes record per assistant turn — the
// step-finish part's `tokens` (input + cache.read is what the turn just re-sent) — so the
// decision lives here, harness-agnostic, and the runtimes only differ in HOW they fold
// (OpenCode: `client.session.summarize`; Claude: its compact mechanism) and in which token
// stream they accrue (OpenCode: `message.part.updated` events; Claude: the transcript JSONL).
//
// The threshold matches the measured simulation (fold at ~40k → ~66% of input spend reclaimed;
// the curve flattens below 30k). Folding is lossless for the guide because the harness's
// compaction hook re-injects the standing context card (messages.ts) into the very summary.

export interface StepTokens {
  input: number;
  output: number;
  /** Present when the model spent reasoning tokens; ignored by the fold trigger. */
  reasoning?: number;
  cache: { read: number; write: number };
}

/** The unfolded re-send window for one session, accumulated since the last fold (or start). */
export interface FoldWindow {
  /** Assistant turns (step-finish parts) accrued since the last fold or session start. */
  turns: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export const FOLD_THRESHOLD_TOKENS = 40_000;
/** Never fold a one-turn exchange — summarize+rewrite costs as much as it saves below 2 turns. */
export const FOLD_MIN_TURNS = 2;

export function emptyFoldWindow(): FoldWindow {
  return { turns: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}

/** A token field a step-finish part may leave missing/NaN, clamped to 0 so totals stay honest. */
const nz = (v: number): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

export function accrueTokens(window: FoldWindow, step: StepTokens): FoldWindow {
  return {
    turns: window.turns + 1,
    input: window.input + nz(step.input),
    output: window.output + nz(step.output),
    cacheRead: window.cacheRead + nz(step.cache?.read),
    cacheWrite: window.cacheWrite + nz(step.cache?.write),
  };
}

/** What the window has made the harness re-send that would be replaced by a fold. */
export function foldSize(window: FoldWindow): number {
  return window.input + window.cacheRead;
}

export function shouldFold(
  window: FoldWindow,
  opts?: { threshold?: number; minTurns?: number },
): boolean {
  const threshold = opts?.threshold ?? FOLD_THRESHOLD_TOKENS;
  const minTurns = opts?.minTurns ?? FOLD_MIN_TURNS;
  return window.turns >= minTurns && foldSize(window) >= threshold;
}
