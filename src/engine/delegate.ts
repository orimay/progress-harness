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
import { canDealWithSubagents, type Capability } from './capability.ts';
import { decideGate, type GuideCounts, type WorkerRole } from './core.ts';
import {
  workerAskAttemptBlock,
  workerDeferFailClosed,
  workerDeferQuestions,
  workerDeferStagnant,
  workerStepBlock,
} from './messages.ts';

export type WorkMode = 'inline' | 'worker';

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
  // THE GRACEFUL STOP, at the one place every lane spawn is decided: `chooseWorkers` returns []
  // for any mode that is not `worker`, so refusing the mode here is refusing every spawn — the
  // parent's stop gate and the prompt-time context switch alike. It is not a kill: a worker that
  // is already running is never consulted about this, so its unit finishes and its writes land.
  if (input.counts?.stopRequested === true) return 'inline';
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
  // THE TRIAGE LANE IS SPAWNED FOR WORK IT HAS, AND FOR NOTHING ELSE (task gh4c48g6k711mimdsp71,
  // the user's own report: "i see 0 messages to triage, but triage lane is green. must go gray
  // (dead) when nothing to triage").
  //
  // What used to stand here: an EMPTY triage lane was also spawned at the DISPATCH moment (open
  // work, nothing in progress yet), i.e. the last moment the parent is free before a FOREGROUND
  // task worker holds it for its whole run. The premise was capture latency — a message typed
  // during that run reaches neither UserPromptSubmit (Claude Code queues it) nor any hook (none
  // fire inside a subagent), measured at 3m24s to 31m48s before anything picked it up — so the
  // lane was put in place BEFORE the parent blocked, to be the one thing still running our code.
  //
  // THAT PREMISE IS DEAD, and it died in this file. It only ever worked because the pre-spawned
  // worker STAYED ALIVE, parked in a bounded residency wait that swept the transcript while it
  // waited. Task e8psvvpneuj8kpyyx6bx removed the wait outright ("if there's nothing to triage,
  // the agent must die, not wait!" — see the docblock above `isDispatchPage`), so what this clause
  // actually spawned afterwards was a worker that read an empty queue and returned within seconds,
  // covering none of a run that lasts minutes. It bought nothing and cost exactly the symptom the
  // user filed: a green triage agent over an empty queue, once per task dispatch.
  //
  // Nothing replaces it here, deliberately: whatever arrives while the parent is blocked is the
  // supervisor's live subscription to notice (`extension/triage-supervisor.ts` holds a LIVE SELECT
  // on the `message` table and spawns a FRESH worker on the write), not an idle agent's to sit and
  // wait for. An empty lane gets no worker, so an empty lane reads as dead — which is the whole
  // point of the report.
  if (input.counts.unprocessed > 0) roles.push('triage');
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
  return heldLanes(counts, live).filter(
    role => laneAgentLive(live, role) === false && !withinStartGrace(counts, role),
  );
}

/**
 * How long after a task enters `in_progress` its lane is off limits to the dispatcher no matter
 * what a liveness probe says. Minutes, not seconds: a fresh worker writes its `.guide/agent-live-*`
 * sentinel from `lifecycle.sh` after the runtime has actually spawned it, and the start page it
 * calls first is a tracker round-trip on the same machine — so the gap being covered is short, and
 * the cost of erring long is only that a genuinely dead lane waits a few minutes for its resume,
 * while the cost of erring short is two agents editing one tree.
 */
export const TASK_START_GRACE_SECONDS = 180;

/**
 * Was this lane's unit of work checked out SO RECENTLY that "no agent is alive on it" is more
 * likely a worker still coming up than a worker that died?
 *
 * THE DISPATCH RULE THIS IS (task joe15rx2fm9kpbua2fu5, the user's own report: several workers were
 * dispatched onto one in-progress task within moments of each other, each ran its own copy of the
 * same repro script, and five-plus orphaned zsh/surreal processes on different ports were left
 * mid-test with nobody to reap them). Everything upstream was already working as designed: the task
 * was `in_progress`, so `heldLanes` reported the lane held and `engine.ts` filtered it out of
 * `respawnRoles`. What overrode that is `abandonedLanes` — a checkout with no live agent behind it
 * is released back to a fresh worker, which is exactly right for a run that died and exactly wrong
 * for one that has not finished starting. A worker that has just rendered the start page presents
 * with the same two signals as a corpse: the task is already `in_progress` (the page wrote it) and
 * no sentinel is on disk yet. AGE IS THE ONLY THING THAT TELLS THEM APART, so it is what this reads.
 *
 * TASK LANE ONLY, and deliberately: the triage lane's checkout (`triage_started_at`) is a bare
 * re-stamped timestamp carrying no run identity and nothing ever clears it, so an age taken from it
 * would say "fresh" about a message re-stamped by a probe rather than about a live run. `counts`
 * carries no triage age at all, so triage keeps its existing behaviour unchanged.
 *
 * FAIL OPEN ON MISSING DATA: no reported age (an older tracker build, or a lane nobody has started)
 * grants no grace. This may only ever ADD a reason to leave a lane alone; it must never become a new
 * way to hold one.
 */
export function withinStartGrace(counts: GuideCounts, role: WorkerRole): boolean {
  if (role !== 'task') return false;
  const age = counts.activeStartedSecondsAgo;
  return typeof age === 'number' && age >= 0 && age < TASK_START_GRACE_SECONDS;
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
export function recordedLaneFromLive(live: LiveAgent[] | undefined): null | WorkerRole {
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
 * Is an actual TASK WORKER observed alive — the POSITIVE claim, which needs stricter evidence than
 * `laneAgentLive` above can give.
 *
 * `laneOfAgentType` classifies by negation ("not triage, therefore task"), which is right for the
 * questions that already use it: holding a lane and orphaning a checkout both fail SAFE under it —
 * an unrelated `Explore`/`general-purpose` subagent only ever makes the gate *less* willing to
 * release. The question this answers fails the other way. It is what silences the RESUME PATH, so
 * reading a stray subagent as "the owner is alive" would leave a genuinely abandoned task with
 * nobody on it and no prose left to recover it. So this is an ALLOWLIST — the same one
 * `packages/guide-cli/src/live-lane.ts` and `other_lane_live()` in `hooks/subagent.sh` keep, for
 * exactly this reason (classifying by negation there printed "WORKING — a worker holds a task" over
 * an empty tracker).
 *
 * Matched as a substring so both spawn spellings count: the plugin agent resolves scoped
 * (`progress-guide:guide-worker`) while a `~/.claude/agents/` copy spawns under its bare name. The
 * triage worker's type contains `guide-worker` as a substring of `guide-triage-worker`, so triage is
 * excluded first. `undefined` (harness cannot probe) stays `undefined`: no evidence, not an empty
 * lane.
 */
export function taskWorkerLive(live: LiveAgent[] | undefined): boolean | undefined {
  if (live === undefined) return undefined;
  return live.some(agent => {
    const type = agent.type.toLowerCase();
    return !type.includes('triage') && type.includes('guide-worker');
  });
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
export function assignLane(recordedLane: null | WorkerRole): WorkerRole {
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
   * Is a TASK-lane worker observed live right now (hooks/subagent.sh `other_lane_live`)? Kept as
   * an input because the harness already looks and the answer is worth reporting, but NOTHING in
   * this gate holds a worker on it any more: an idle lane dies (task e8psvvpneuj8kpyyx6bx).
   * `undefined` = the harness did not look, which is never read as "nobody is there".
   */
  taskLaneLive?: boolean;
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
function laneCounts(counts: GuideCounts, role: undefined | WorkerRole): GuideCounts {
  if (role === 'triage') return { ...counts, open: 0, active: 0, unprocessed: 0 };
  if (role === 'task') return { ...counts, unprocessed: 0, open: 0 };
  return counts;
}

export type SubagentStopResult =
  | { action: 'allow' }
  | {
      action: 'block';
      reason: 'fulfillment' | 'step';
      nextContinues: number;
      message: string;
    }
  | {
      action: 'release';
      reason: 'defer-fail-closed' | 'defer-questions' | 'defer-stagnant';
      message: string;
    };

/**
 * WHY THERE IS NO RESIDENCY HOLD HERE ANY MORE — task e8psvvpneuj8kpyyx6bx, the user's own ruling:
 * "If there's nothing to triage, the agent must die, not wait!"
 *
 * What used to stand here: a triage worker that reached a returning decision while a foreground
 * task worker held the parent was BLOCKED back into a bounded `guide watch --role triage
 * --timeout-ms 240000`, counted by `RESIDENT_WAIT_MAX_{VERIFIED,UNVERIFIED,EMPTY_QUEUE}`. The
 * premise was that the parent is the only thing that can respawn the lane, so letting the worker go
 * empties triage for the rest of the run.
 *
 * IT FAILED IN BOTH DIRECTIONS, both OBSERVED:
 *   - IDLE. Eight consecutive holds, every one timing out on an EMPTY queue — ~28 minutes of lane
 *     doing nothing — and separately three consecutive 240s empty waits in the run that produced
 *     this fix. Every recent triage brief had to open with "DO NOT OPEN A RESIDENCY WAIT THIS RUN".
 *     A gate an operator disables in prose on every spawn has the wrong default.
 *   - WRONG. A hold fired while the triage page printed "4 other message(s) still in queue",
 *     justified in its own text as "empty queue = short cap". The hold-vs-work decision was not
 *     reading the state the page reads, so it waited for work it was already holding.
 *
 * AND THE PREMISE IS GONE. "Only the parent can respawn this lane" was true of a design where the
 * parent is the supervisor. It is not the supervisor: `vscode-ext/progress-harness/src/extension/
 * {task,triage}-supervisor.ts` holds one LIVE SELECT per lane for the whole session and spawns a
 * FRESH worker on the write. A message landing while a task worker runs wakes THAT, which is a
 * thing that can act, rather than an agent sitting in a bound hoping to be the one who sees it.
 *
 * So every decision below either hands the worker its one item or lets it return. Nothing counts,
 * nothing is capped, nothing waits.
 */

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
  return stepOut.includes('"page":"start"');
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

  // NO RESIDENCY HOLD. A triage worker that reaches a returning decision RETURNS, whatever the task
  // lane is doing — see the docblock above `isDispatchPage` for the two observed failures that
  // removed it and for the supervisor that replaces its premise. `input.taskLaneLive` is still
  // reported by the harness and is deliberately not consulted here: there is no decision left for
  // it to change.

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

export interface SubagentAskAttemptResult {
  action: 'block';
  message: string;
}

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
