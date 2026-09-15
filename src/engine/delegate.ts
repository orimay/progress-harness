/**
 * Universal-plugin delegation layer. Decides HOW the guide loop drives work:
 * - `worker`  — runtime can deal with subagents: delegate guide work to a worker subagent,
 *   gate its turns (onSubagentStop), and let the PARENT do the asking.
 * - `inline`  — runtime cannot deal with subagents: the original behaviour, the plugin deals
 *   directly with the LLM (the parent gate / ask-guard in engine.ts).
 *
 * Everything a worker is allowed to do is decided here: it keeps working while its OWN lane has
 * unfinished work (for the task lane that is the one in-progress task, not the open backlog —
 * the parent spawns a fresh worker per task), and it ALWAYS returns to the parent for anything requiring the user
 * (questions) or trust (broken tracker). Reuses core.ts's decideGate so the two modes cannot
 * drift in gate semantics; only the messages and the deferral policy differ.
 */

import type { LiveAgent } from './liveness.ts';
import type { Channel } from './messages.ts';
import { type Capability, canDealWithSubagents } from './capability.ts';
import { decideGate, type GuideCounts, type WorkerRole } from './core.ts';
import {
  triageResidentWait,
  workerAskAttemptBlock,
  workerDeferFailClosed,
  workerDeferQuestions,
  workerDeferStagnant,
  workerStepBlock,
} from './messages.ts';

export type WorkMode = 'worker' | 'inline';

export interface WorkModeInput {
  capability: Capability;
  /** `null` when counts failed or returned unparseable JSON (fail-closed). */
  counts: GuideCounts | null;
  /** Explicit user override — disables subagent delegation entirely. */
  subagentsEnabled?: boolean;
  /** Mid question-batch: the parent must resolve the questions — never delegate that. */
  askMode?: boolean;
}

/**
 * Universal mode switch: delegate guide work to a worker subagent when the runtime can deal
 * with subagents AND there is actionable work a worker can move; otherwise deal directly with
 * the LLM (inline). Questions and broken-tracker states are never delegated.
 */
export function chooseWorkMode(input: WorkModeInput): WorkMode {
  if (!canDealWithSubagents(input.capability, { enabled: input.subagentsEnabled })) return 'inline';
  if (input.askMode === true) return 'inline';
  if (!input.counts) return 'inline';
  if (isActionable(input.counts)) return 'worker';
  return 'inline';
}

function isActionable(counts: GuideCounts): boolean {
  return counts.open > 0 || counts.active > 0 || counts.unprocessed > 0;
}

export type { WorkerRole };

/**
 * Which workers to run RIGHT NOW. Triage (messages → tasks) and execution (tasks → done) are
 * separate pools, so when both have work they run concurrently instead of one after the other;
 * a pool with nothing in it gets no worker. Empty whenever the mode is inline — the same single
 * switch decides delegation, so the two cannot disagree.
 */
export function chooseWorkers(input: WorkModeInput): WorkerRole[] {
  if (chooseWorkMode(input) !== 'worker' || !input.counts) return [];
  const roles: WorkerRole[] = [];
  const taskWork = input.counts.open > 0 || input.counts.active > 0;
  // The DISPATCH moment: a task worker is about to be spawned (open work, nothing in progress yet).
  const taskLaneDispatch = input.counts.open > 0 && input.counts.active === 0;
  // The triage lane is spawned for work it HAS — and also, with an empty queue, whenever the task
  // lane is about to run. A foreground task worker holds the parent for its whole run, and a
  // message typed during that run reaches neither UserPromptSubmit (Claude Code queues it) nor any
  // hook (none fire inside a subagent): the only thing still running our code is a worker, so if
  // the triage lane is empty at spawn time there is nobody left to capture or triage that message
  // until the turn ends — measured 3m24s to 31m48s of pure capture latency on the session that
  // produced this rule. Spawning the lane BEFORE the parent blocks costs one backgrounded worker
  // sitting in a bounded LIVE SELECT wait, and buys the user the "triaged the moment I send it"
  // behaviour they asked for. Occupancy still gates it: a held triage lane is not spawned into
  // (heldLanes), so this can never produce a second triage worker.
  //
  // It is tied to the DISPATCH moment rather than to "a task worker exists", because that is the
  // last moment the parent is free: once the foreground worker is running, the parent's own gate is
  // a quiet wait it can do nothing about, and asking it to spawn there would only add noise to a
  // stop it cannot act on. The resident worker itself is then kept alive by `onSubagentStop`
  // (`triageResidentWait`) for as long as the task worker holds the parent.
  if (input.counts.unprocessed > 0 || taskLaneDispatch) roles.push('triage');
  if (taskWork) roles.push('task');
  return roles;
}

/**
 * Which lanes a worker is ALREADY occupying — the tracker's own record of "someone is on it",
 * read per lane because the two lanes record it in different tables:
 * - `task`   — a task in `in_progress` (`active`), written by the start page.
 * - `triage` — an unprocessed message checked out to a triage run (`triaging`), written every time
 *   the triage page renders it. The triage lane never holds a TASK, so `active` stays 0 for its
 *   whole run; without `triaging` a healthy triage lane is indistinguishable from an idle tracker
 *   and the parent spawns a SECOND triage worker onto the message the first one is still on.
 *
 * A held lane is not spawnable: one worker per lane at a time. The same tradeoff the task lane has
 * always had applies to triage too — a worker that dies holding its unit leaves the lane held, and
 * it takes a release (the tracker's own) to free it; the liveness readout is what shows the user
 * that nothing is actually running.
 */
export function heldLanes(counts: GuideCounts, live?: LiveAgent[]): WorkerRole[] {
  const held: WorkerRole[] = [];
  if ((counts.triaging ?? 0) > 0) held.push('triage');
  if (counts.active > 0) held.push('task');
  // OBSERVED, not inferred: `counts.triaging` is a message CHECKOUT, so a triage worker doing
  // lane work that never checks one out (verifying a fulfillment page) is invisible to it for its
  // whole run — measured live 2026-08-16 (a triage agent ran an entire session with active:0 AND
  // triaging:0) and again as msg:iklnqunxdvxgmgrbq7bx ("I see green and gray agents both triage" —
  // a second triage worker was spawned onto a lane the first one still held). `recordedLaneFromLive`
  // reads an actual running agent instead, and OR's in here rather than replacing the count-based
  // read: either signal is sufficient proof the lane is held.
  const recorded = recordedLaneFromLive(live);
  if (recorded && !held.includes(recorded)) held.push(recorded);
  return held;
}

/**
 * Which held lanes are ORPHANED — the tracker still shows the lane's unit of work checked out, and
 * a real liveness probe found NO agent on that lane in ANY session.
 *
 * THE FALSE EQUIVALENCE THIS BREAKS: `heldLanes` above is the tracker's CHECKOUT, and a checkout
 * survives the worker that took it. A task left `in_progress` by a run that went away, and a
 * message left `triage_started_at`-stamped by a triage run that never existed (a diagnostic probe
 * pointed at the real engine checked one out on 2026-08-29), both read as "a worker is on it"
 * forever, with nothing in the system able to tell them from live work or to give them back. Every
 * hedge downstream — the task lane's RESUME PATH, the triage lane's — exists only because the
 * held/orphaned distinction had no answer; this is the answer, in ONE place for BOTH lanes rather
 * than a rule per lane.
 *
 * Reconciliation against the `.guide/agent-live-<session>-<agent>` sentinels, NOT an expiry: a
 * lease says how long a checkout is *allowed* to sit, which is a guess about how long work takes
 * and expires live workers on slow tasks; process existence is an observation. The sentinels are
 * `lifecycle.sh`'s, the same store `readLiveAgents`, `recordedLaneFromLive` and the gate's wait
 * cross-check already read — no second liveness store is introduced here.
 *
 * TRI-STATE, and the direction of tolerance is the whole safety property (see `laneAgentLive`):
 * only a probe that LOOKED and found nobody (`false`) orphans a checkout. A harness that cannot
 * probe (`live` omitted → `undefined`) yields NO orphans, because "could not look" must never
 * release a lane a live worker is holding. Sentinels are keyed by agent TYPE rather than per spawn,
 * which costs nothing here: this asks "is ANY agent alive in this lane", and the answer to that is
 * the same either way.
 */
export function abandonedLanes(counts: GuideCounts, live: LiveAgent[] | undefined): WorkerRole[] {
  return heldLanes(counts, live).filter(role => laneAgentLive(live, role) === false);
}

/**
 * SERIALIZATION DECISION (recorded here, not left open, per the task that asked for it):
 * during the jj-collision incident the lanes were run serially as an emergency stopgap — no
 * triage worker while a task worker was live, and vice versa — purely to stop the commit gate
 * misattributing dirt. That stopgap is now superseded: `chooseWorkers` (above) already spawns
 * BOTH lanes in the same turn whenever both have actionable work (that is its documented,
 * unchanged behaviour, not a new feature added here), and the commit gate now attributes a dirty
 * tree to the lane whose sentinel is actually live (`other_lane_live()` in hooks/subagent.sh,
 * `any_worker_live()` in hooks/nonstop.sh) instead of merely asking "is anything dirty". Given
 * that fix, choice (a) — fix the gate's attribution and keep/regain full concurrency — is what
 * this task implements; choice (b) (serialize permanently, treat the gate fix as defense-in-
 * depth only) was rejected because it would trade away real throughput (triage backlog and task
 * execution queuing end-to-end behind each other) for a safety property the attribution fix
 * already provides. Nothing in this file re-introduces cross-lane serialization; the only
 * exclusion left is same-lane (below), which is a correctness rule, not a throughput trade-off.
 *
 * The lane a LIVE agent is observed to hold, from a real liveness reading (`readLiveAgents` in
 * `liveness.ts`) rather than tracker counts. `task` wins when both are observed at once — that is
 * only a tie-break for the (now expected, concurrent) case where both lanes are briefly live at
 * once, not evidence that they are mutually exclusive. `undefined`/no matching agent → `null`: a
 * harness that cannot probe (or found nothing) must never be mistaken for one that observed an
 * empty lane.
 */
export function recordedLaneFromLive(live: LiveAgent[] | undefined): WorkerRole | null {
  if (!live || live.length === 0) return null;
  let sawTriage = false;
  let sawTask = false;
  for (const agent of live) {
    if (laneOfAgentType(agent.type) === 'triage') sawTriage = true;
    else sawTask = true;
  }
  if (sawTask) return 'task';
  if (sawTriage) return 'triage';
  return null;
}

/**
 * Which lane an agent NAME belongs to — one rule, one place, because two readers need it now: the
 * observed-lane reading above, and the gate's liveness cross-check on a wait record (engine.ts).
 * Anything that is not a triage worker is the task lane: the plugin names its own triage agent, and
 * a generic worker briefed as the task lane must not be read as triage.
 */
export function laneOfAgentType(type: string): WorkerRole {
  return type.toLowerCase().includes('triage') ? 'triage' : 'task';
}

/**
 * Is a worker for `role` OBSERVED alive right now (`readLiveAgents` in `liveness.ts`)? `undefined`
 * when the harness did not probe at all (`live` omitted) — the distinction every caller depends on:
 * "looked and found nobody" is evidence the lane was abandoned, "could not look" is no evidence at
 * all and must never be read as one.
 */
export function laneAgentLive(
  live: LiveAgent[] | undefined,
  role: WorkerRole,
): boolean | undefined {
  if (live === undefined) return undefined;
  return live.some(agent => laneOfAgentType(agent.type) === role);
}

/**
 * At most one agent is EVER in the triage lane at a time (msg:iklnqunxdvxgmgrbq7bx: "I see green
 * and gray agents both triage. Only one should triage at a time! The other must work, not
 * triage!"). A second spawn arriving while the triage lane is already held is routed to TASK work
 * instead of a second triage page — and that routing consults the RECORDED lane (an observed
 * running agent), never queue/message counts, which is the same inference bug the rest of this
 * file exists to kill. `recordedLane` is `null` only when nothing is observed running, in which
 * case a fresh spawn defaults to triage (the original single-worker priority: messages before
 * task work).
 */
export function assignLane(recordedLane: WorkerRole | null): WorkerRole {
  return recordedLane === 'triage' ? 'task' : 'triage';
}

export interface SubagentStopInput {
  counts: GuideCounts | null;
  countsExit: number;
  countsOutput: string;
  continues: number;
  stepOut: string;
  maxContinues?: number;
  channel: Channel;
  /** Which pool this worker owns; omitted for the single serial worker (gated by everything). */
  role?: WorkerRole;
  /**
   * Is a TASK-lane worker observed live right now (hooks/subagent.sh `other_lane_live`)? Only the
   * triage lane reads it, and only to decide whether returning is safe. What is OBSERVED is the
   * sentinel; that the parent is therefore held inside its Task call and cannot respawn this lane
   * is an INFERENCE drawn from it — a good one, and still not something this process can check, so
   * every hold built on it is capped (`RESIDENT_WAIT_MAX_*`) and the worker is told it is an
   * inference (`triageResidentWait`). `undefined` = the harness did not look, which is never read
   * as "nobody is there".
   */
  taskLaneLive?: boolean;
  /**
   * How many resident waits this worker has already been held through (hooks/subagent.sh keeps the
   * counter, keyed per session+agent like `continues`). Residency needs its OWN counter because it
   * deliberately does not spend the continue budget, and a hold with no counter at all is what ran
   * for a day.
   */
  residentWaits?: number;
}

/**
 * A worker only sees its own pool, so the other lane's backlog can neither hold it nor free it.
 *
 * The task lane sees its IN-PROGRESS task only, never the open backlog: one task, one worker.
 * `active` is the tracker's own record of "a worker holds this task" (state in-progress, set by
 * the start page and cleared by complete), so it separates the two returns that matter —
 * abandoning a task mid-way (active > 0, blocked) from finishing the one task this worker was
 * spawned for (active 0, allowed). The remaining open tasks are the PARENT's to dispatch: it
 * spawns a FRESH worker per task, which is what keeps context from leaking between tasks.
 *
 * THE TRIAGE LANE HAS NO SUCH PER-WORKER SIGNAL, so its `unprocessed` is zeroed outright and this
 * gate never blocks a triage worker back in over queue state at all. `counts.triaging` USED to be
 * substituted here, described as "a message is checked out to THIS run" — the triage-lane analogue
 * of `active`. IT IS NOT ONE, and that false premise is the whole defect: `triage_started_at`
 * (packages/guide-cli/src/db/messages.ts) is a bare re-stamped TIMESTAMP carrying no run identity,
 * `countTriagingMessages` tallies it TRACKER-WIDE over every unprocessed message, and nothing ever
 * clears it — so `triaging: 1` at a stop is equally "my own message, unfinished", "ANOTHER live
 * triage worker's message", or "a checkout left behind by a run that died".
 *
 * MEASURED on a throwaway tracker (`GUIDE_ENGINE=mem`, 2026-09-05): two messages, each checked out
 * to a worker, then worker A's own marked processed -> the tracker reads `unprocessed 1,
 * triaging 1`, and both are worker B's. Fed to this gate that decided `step`, and the read-only
 * probe page it quoted was B's message — `WORKER TURN NOT COMPLETE — keep working` over an item
 * another worker was mid-triage on. Observed in the field first (task 7q1es28ka9jykhukt4d4,
 * 2026-09-04): the same message re-served to a FINISHED worker across two stops while a sibling
 * advanced it two ACs and a whole task body, then a third unrelated message after that. Net
 * product of every extra item the gate forced: zero new tasks, one discarded code investigation,
 * one clobbered task body.
 *
 * The block is DROPPED rather than re-aimed, because re-aiming it needs an OWNER recorded on the
 * checkout, which the tracker does not have (the message LEASE, tracked separately on
 * xd0zgmz4bs20yd4nnght) — and until it does, holding a triage worker over a page THE GATE chose is
 * exactly the dispatch THE CLAIM INVARIANT above forbids. Nothing is stranded by letting go: a
 * message whose triage never finished is still `processed_at = NONE`, so the PARENT re-dispatches
 * it to a fresh worker — one item per wake, worked by whoever the parent hands it to
 * (`TRIAGE_ONE_ITEM_RULE` in messages.ts states that rule in the worker-facing text). And a triage
 * worker that must not empty the lane while a foreground task worker holds the parent is held by
 * RESIDENCY below, which now covers this case through its `done` branch: the hold is a bounded
 * `watch`, never the item on screen, which is the difference between a hold and this drain.
 * This also supersedes the OLD draining contract, which blocked a triage worker back into the
 * queue for every remaining unprocessed message.
 */
function laneCounts(counts: GuideCounts, role: WorkerRole | undefined): GuideCounts {
  if (role === 'triage') return { ...counts, open: 0, active: 0, unprocessed: 0 };
  if (role === 'task') return { ...counts, unprocessed: 0, open: 0 };
  return counts;
}

export type SubagentStopResult =
  | { action: 'allow' }
  | {
      action: 'block';
      reason: 'step' | 'fulfillment' | 'residency';
      nextContinues: number;
      /** Present on `residency` only — the residency counter the harness must persist. */
      nextResidentWaits?: number;
      message: string;
    }
  | {
      action: 'release';
      reason: 'defer-questions' | 'defer-fail-closed' | 'defer-stagnant';
      message: string;
    };

/**
 * HOW MANY resident waits a held triage worker gets before it is let go anyway. Residency exists
 * because a returning triage worker cannot be respawned while a task worker holds the parent — but
 * "held" is only ever INFERRED, so the hold must be finite in every case, or a wrong inference
 * never ends. It did not end: shipped uncapped and spending no budget, this loop ran for over a
 * day (240s wait -> timeout -> stop -> blocked again), because `active > 0` stayed set on a task
 * abandoned mid-dispatch with no worker alive to clear it. EVERY cap below therefore stays finite;
 * that property is the one thing this constant exists for and nothing here weakens it.
 *
 * WHAT THE CAP IS SIZED AGAINST — and it is NOT how long a task runs. The 15-wait cap was justified
 * in this docblock's own earlier words as "real tasks legitimately run for the best part of an
 * hour", which is a fact about TASKS. A triage worker cannot act on a task; the only thing it can
 * act on is a MESSAGE ARRIVING, and nothing about task duration predicts that. 15 × 240s is exactly
 * one hour of held triage lane bought with evidence about the wrong subject.
 *
 * MEASURED, this session, not inferred: eight consecutive resident waits, every one timed out with
 * the message queue EMPTY — ~28 minutes of idle lane — with a task worker genuinely live the whole
 * time, so `taskLaneVerified` was right and this was not the abandoned-checkout case the cap was
 * introduced for. The strongest evidence is that the gate was already being overridden by hand:
 * every recent triage brief opened with "DO NOT OPEN A RESIDENCY WAIT THIS RUN — NOT ONE". A gate
 * an operator has to disable in prose on every spawn has the wrong default, and the prose override
 * only works while someone remembers to write it.
 *
 * SO THE HOLD ASKS THE QUEUE FIRST. The decision below used to condition on `taskLaneRunning` and
 * the wait count alone and never consulted message state, though the state was right there in
 * `counts.unprocessed` (the same tally the triage page reads with no wait at all). Two situations,
 * and they are not equally good reasons to hold:
 *   QUEUED (`counts.unprocessed > 0`) — messages are waiting that the blocked parent cannot
 *     dispatch anyone for. The very next `watch` returns them as a `hit` without ever opening a
 *     live query (`eligibleRow`, packages/guide-cli/src/watch.ts), so the hold is not idle at all:
 *     it is work. That is what a long cap is for.
 *   EMPTY — nothing is waiting and the hold is a BET that something will arrive. Minutes, not an
 *     hour: the same order as the unverified cap, because the evidence is the same order too.
 * The applicable caps are combined by MINIMUM, so a speculative hold cannot inherit the queued
 * cap's length from a verified sentinel.
 *
 * The verified/unverified split stays, for the reason it was added: a sentinel read that OBSERVED a
 * live task-lane process (`taskLaneLive`) is evidence about a process someone looked for, while the
 * tracker's own checkout ALONE is a guess about one nobody did — and that guess is what span for a
 * day, so it buys minutes.
 */
export const RESIDENT_WAIT_MAX_VERIFIED = 15;
export const RESIDENT_WAIT_MAX_UNVERIFIED = 3;
/**
 * The cap on a SPECULATIVE hold — the queue is empty, so nothing is being held FOR anything except
 * the chance a message lands. ~12 minutes, then the lane is released whatever the task lane is
 * doing. Deliberately the same order as `RESIDENT_WAIT_MAX_UNVERIFIED`: both size a hold whose
 * justification is a guess rather than an observation.
 */
export const RESIDENT_WAIT_MAX_EMPTY_QUEUE = 3;

/**
 * THE CLAIM INVARIANT — stated ONCE, here, because there is more than one door into breaking it.
 *
 * STARTING A TASK IS A CLAIM THAT SOME AGENT IS WORKING IT, AND ONLY THAT AGENT MAY MAKE IT.
 * Anything that renders on somebody else's behalf — this stop gate quoting the router, a
 * `{"page":"capture"}` that falls through to the router (guide-cli, task psgp1jnbkb7rplbue1fo), any
 * probe or double-check — may DISPLAY what is next and must never start it. The tracker cannot tell
 * a claim with a worker behind it from one without: both read `in_progress`, both start the "in
 * progress since" clock, and the liveness view shows work underway either way.
 *
 * MEASURED, twice in a row on 2026-08-30, immediately after task hve1gp0zm2xm7xicxnic was recorded
 * done: the gate answered the finishing worker with `WORKER TURN NOT COMPLETE — keep working` and a
 * full work page for vmasghgedbeilgapyqim, already flipped to `[in_progress]` ("in progress, just
 * started"). One task = one worker, and a worker may never call `step {}` or look for what is next,
 * so the only correct response was to refuse and return — and the dispatch landed on nobody. It
 * repeated ten times to one worker in that session, which is `MAX_CONTINUES`: the budget was the
 * only thing that ended it.
 *
 * TWO RULES FOLLOW, and this gate obeys both:
 *   1. The gate's own render is READ-ONLY — `hooks/subagent.sh` sends `"probe":true` on every step
 *      call, so quoting a page can never claim the unit on it (`step.ts` claims on read otherwise).
 *   2. The gate never QUOTES a dispatch page at a worker (`isDispatchPage` below). Rule 1 keeps the
 *      gate from making the claim; rule 2 keeps it from asking a worker to make one on the strength
 *      of a page the gate, not the parent, chose to render.
 */
export function isDispatchPage(stepOut: string): boolean {
  return /"page":"start"/.test(stepOut);
}

/**
 * The worker's gate, fired when a worker subagent completes a turn (Claude: SubagentStop;
 * OpenCode: the child session's idle). Mirrors the parent gate's decision tree, but the worker
 * can never ask the user, so 'questions' and broken-tracker states DEFER back to the parent
 * instead of blocking. `continues` is the WORKER's own budget (per worker-session on OpenCode,
 * parent-keyed on Claude) — this only decides, the harness persists the counter.
 */
export function onSubagentStop(input: SubagentStopInput): SubagentStopResult {
  if (!input.counts) {
    return {
      action: 'release',
      reason: 'defer-fail-closed',
      message: workerDeferFailClosed({
        countsExit: input.countsExit,
        countsOutput: input.countsOutput,
      }),
    };
  }

  const counts = laneCounts(input.counts, input.role);
  const decision = decideGate({
    counts,
    continues: input.continues,
    stepOut: input.stepOut,
    maxContinues: input.maxContinues,
    askMode: false,
  });

  // TRIAGE RESIDENCY. Every decision below that ends in the worker RETURNING assumes the parent is
  // free to act on that return — respawn the lane ('done'), ask the user ('questions'), or respawn
  // a fresh worker for the next item ('fulfillment'). While a foreground task worker holds the
  // parent inside its Task call, all three premises are false: nothing respawns the lane and nobody
  // asks, so the return simply empties the triage lane for the rest of the run (the reported bug: a
  // message typed at 21:18 was triaged 51 minutes later). The parked questions are still parked, and
  // the queued fulfillment item is still queued, when the task worker returns and the parent gets
  // its turn back — the parent's own gate blocks on that item (engine.ts `fulfillmentBlock`).
  // 'stagnant' is deliberately NOT covered: that release is the budget safety valve.
  //
  // WHY 'fulfillment' IS COVERED, and why covering it is not the drain 234a9e1d removed. The drain
  // was `block:fulfillment`, which re-serves the fulfillment PAGE via `workerStepBlock` and tells
  // the worker to work it — that is what drove one worker through three messages and then SIX
  // consecutive fulfillment checks in a single unbroken turn. Residency serves no page at all: it
  // returns `triageResidentWait`, which hands the worker a bounded `watch` and the one-item rule,
  // so a held worker still works AT MOST the one message a wait wakes it for and never the item on
  // screen. It is also COUNTED (`nextResidentWaits`, capped by RESIDENT_WAIT_MAX_*), where the drain
  // was unbounded within the turn. So the six-checks behaviour cannot come back: each wake can only
  // ever hand over a message, and the number of wakes is finite.
  //
  // Without this, the release was conditional on nothing but luck: for role 'triage', `laneCounts`
  // zeroes the whole lane, so `isActionable` is false and any
  // queued fulfillment item makes 'fulfillment' the decision — which fell past residency into the
  // switch and returned {action:'allow'}. It looked healthy only because `hasPendingDecision` is
  // evaluated FIRST in `decideGate` and reads counts.questions TRACKER-WIDE (laneCounts rewrites
  // only open/active/unprocessed), so parked questions masked it into the 'questions' branch that
  // residency already covered. The moment the user answers those questions, the lane starts
  // releasing mid-run again.
  // WHAT COUNTS AS "a task worker holds the parent". Two signals, OR'd, because neither alone is
  // reliable: the sentinel read (`taskLaneLive`) is the harness's own liveness record and is
  // genuinely absent in windows the commit gate has already been bitten by three times, while
  // `active` is the TRACKER's checkout — written by the start page the parent runs before it
  // dispatches, so it is present for exactly the span the parent is blocked. Erring toward "held"
  // costs an idle worker in a wait that consumes nothing until a message lands; erring the other
  // way empties the lane for the rest of the run, which is the bug.
  const taskLaneVerified = input.taskLaneLive === true;
  const taskLaneRunning = taskLaneVerified || input.counts.active > 0;
  // EVERY hold is bounded. The continue budget is still not spent (an idle wait is not a stagnant
  // turn), but residency now counts its own waits: without that the loop had nothing to end it and
  // the lane spun for a day against a checkout no live worker owned.
  const waits = input.residentWaits ?? 0;
  // ASK THE QUEUE BEFORE RE-ARMING (see RESIDENT_WAIT_MAX_* above). `counts.unprocessed` is the
  // TRACKER-wide queue — `laneCounts` rewrote only the lane's copy — and it is the same read the
  // triage page does with no wait at all, so this costs one field, not a probe. An empty queue makes
  // the hold speculative and caps it in minutes; a non-empty one means the next `watch` returns a
  // `hit` immediately, so the hold is work and keeps the long cap. MINIMUM, never max: a
  // speculative hold must not inherit its length from a verified sentinel.
  const queueEmpty = (input.counts.unprocessed ?? 0) === 0;
  const waitCap = Math.min(
    taskLaneVerified ? RESIDENT_WAIT_MAX_VERIFIED : RESIDENT_WAIT_MAX_UNVERIFIED,
    queueEmpty ? RESIDENT_WAIT_MAX_EMPTY_QUEUE : Number.POSITIVE_INFINITY,
  );
  if (
    input.role === 'triage' &&
    taskLaneRunning &&
    waits < waitCap &&
    (decision.action === 'done' ||
      decision.action === 'questions' ||
      decision.action === 'fulfillment')
  ) {
    return {
      action: 'block',
      reason: 'residency',
      nextContinues: input.continues,
      nextResidentWaits: waits + 1,
      // The BINDING cap travels with the message: a held worker that cannot see how many stops are
      // left cannot tell this hold from an endless one, and the count is spent by the STOP (this
      // function is handed no wait history), so saying so is the whole escape hatch.
      message: triageResidentWait({ guideCmd: input.channel.guideCmd, waits, cap: waitCap }),
    };
  }

  switch (decision.action) {
    case 'done':
      return { action: 'allow' };
    case 'fulfillment':
      // Fulfillment verification is message work — the TRIAGE lane owns it end to end (the
      // router never serves a fulfillment page to "role":"task"). Holding a task worker for one
      // would hand it a second, out-of-lane unit of work instead of letting it return.
      //
      // The TRIAGE lane is let go for the same reason, and this is the fulfillment half of the
      // one-item-one-worker contract every surface states. Whatever is on screen for a triage
      // worker is a page the GATE picked, not the unit this worker was spawned for — the gate
      // cannot tell the two apart (`laneCounts`) — so it is the NEXT unit as far as this decision
      // may assume. Blocking for it drains the pool inside one turn: observed live, a worker was
      // driven through three messages and then SIX consecutive fulfillment checks in a single
      // unbroken turn, reporting completion and trying to return before every one of them. The
      // parent respawns a fresh worker for the next item — and a fulfillment item is never
      // stranded by this, because the PARENT's own gate still blocks on it (engine.ts
      // `fulfillmentBlock`), so it is picked up the moment the parent gets its turn back.
      // Only the role-less serial worker keeps the old drain: nothing respawns THAT one.
      //
      // "The parent respawns" is a PREMISE, not a constant, and residency above is where it is
      // checked: a triage worker reaching here while a foreground task worker holds the parent was
      // already held into the counted wait and never got this far. What is left here is the case
      // where the parent really is free, and there the return is correct.
      if (input.role !== undefined) return { action: 'allow' };
      return {
        action: 'block',
        reason: 'fulfillment',
        nextContinues: decision.nextContinues,
        message: workerStepBlock({
          guideCmd: input.channel.guideCmd,
          stepOut: input.stepOut,
          role: input.role,
        }),
      };
    case 'questions':
      return {
        action: 'release',
        reason: 'defer-questions',
        message: workerDeferQuestions({ guideCmd: input.channel.guideCmd }),
      };
    case 'release':
      return {
        action: 'release',
        reason: 'defer-stagnant',
        message: workerDeferStagnant({
          guideCmd: input.channel.guideCmd,
          counts,
          continues: input.continues,
        }),
      };
    case 'step':
      // THE CLAIM INVARIANT, enforced (see `isDispatchPage`). A lane worker is spawned FOR one item
      // and the gate is not the thing that hands out the next one: if the page this block would
      // quote is the router's pick page — a task still OPEN, unclaimed — then blocking here would
      // be a dispatch the gate made up, addressed to a worker whose contract forbids taking it. It
      // returns instead, and the parent (the only caller that dispatches) picks the task up.
      // `laneCounts` already zeroes `open` for both lanes, so this rarely fires; it is stated on the
      // PAGE as well because the page is the direct evidence of what the block would be handing
      // over, and because that is the form the defect actually took.
      if (input.role !== undefined && isDispatchPage(input.stepOut)) return { action: 'allow' };
      return {
        action: 'block',
        reason: 'step',
        nextContinues: decision.nextContinues,
        message: workerStepBlock({
          guideCmd: input.channel.guideCmd,
          stepOut: input.stepOut,
          role: input.role,
        }),
      };
  }
}

export type SubagentAskAttemptResult = { action: 'block'; message: string };

/**
 * A worker tried to ask the user. Workers can never ask (capability.subagentAsks is false on
 * every runtime) — always block and tell it to park the decision and return to the parent.
 */
export function onSubagentAskAttempt(input: { channel: Channel }): SubagentAskAttemptResult {
  return {
    action: 'block',
    message: workerAskAttemptBlock({ guideCmd: input.channel.guideCmd }),
  };
}
