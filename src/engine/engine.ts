/**
 * Harness-agnostic orchestration: ONE decide + render step for the Stop gate and the ask
 * guard, shared verbatim by the OpenCode plugin (direct import) and the Claude Code bash
 * hooks (via `cli.ts`). Harness plumbing — budget files, ask-mode flag, transcript scanning,
 * prompt-injection mechanics, throwing vs systemMessage — stays in the harness; everything an
 * agent SEES or that governs whether to block/release lives here.
 *
 * Question-mode lifecycle (askMode): questions are only resolved by the USER via the ask tool.
 * The gate forces the agent into ask-mode when all actionable work is drained but questions
 * remain, and keeps it there until NO questions remain — answering a question reopens its task
 * (creating actionable work), but that work WAITS until the whole batch has been asked. The
 * harness persists `StopResult.askMode` between stops; a fresh user message clears it (fresh
 * user input wins over the backlog).
 */

import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { AgentWait, LiveAgent } from './liveness.ts';
import { type Capability, UNKNOWN_CAPABILITY } from './capability.ts';
import {
  decideGate,
  type GuideCounts,
  hasPendingDecision,
  isActionable,
  type WorkerRole,
} from './core.ts';
import {
  abandonedLanes,
  chooseWorkers,
  chooseWorkMode,
  heldLanes,
  laneAgentLive,
  laneOfAgentType,
  taskWorkerLive,
} from './delegate.ts';
import {
  agentStatusLine,
  askGuardBlock,
  type Channel,
  countsErrorBlock,
  editGuardBlock,
  fulfillmentBlock,
  hardCeilingRelease,
  heldElsewhereRelease,
  questionAskBlock,
  stagnantRelease,
  stepBlock,
  stepBlockFallback,
  stopRequestedRelease,
  taskChangedBlock,
  waitReminderLine,
  workerAskGuardBlock,
  workerParentStagnantRelease,
  workerParentStepBlock,
} from './messages.ts';

export interface StopInput {
  /** `null` when counts failed or returned unparseable JSON (fail-closed). */
  counts: GuideCounts | null;
  countsExit: number;
  countsOutput: string;
  continues: number;
  stepOut: string;
  maxContinues?: number;
  hardMax?: number;
  /** Were we already mid question-batch coming into this stop? */
  askMode?: boolean;
  channel: Channel;
  /** Universal-plugin: which runtime gate fired this. Absent → inline behaviour (never worker-aware). */
  capability?: Capability;
  /** Explicit user override — disables subagent delegation entirely. */
  subagentsEnabled?: boolean;
  /** Worker-mode respawn: the marker line the parent must open the worker's task with. */
  marker?: string;
  /**
   * Did a task worker actually RETURN to the parent since the previous stop? The no-progress
   * valve below needs a real return to fire on; without this signal the stop that FOLLOWS a
   * hand-off (worker spawned, still starting up, tracker untouched) is indistinguishable from a
   * replacement that came back with nothing. Harnesses that cannot observe returns omit it, and
   * keep the older return-assumed behaviour.
   */
  workerReturned?: boolean;
  /**
   * A REAL liveness reading (`readLiveAgents` in `liveness.ts`): which agents are actually alive
   * right now. Only the status readout uses it — the gate's decisions stay on the tracker's
   * counts. Omitted by harnesses that cannot probe, which is NOT the same as probing and finding
   * nothing: the status line falls back to the counts-only reading instead of claiming a crash.
   */
  live?: LiveAgent[];
  /**
   * Is this stop a REPEAT of a wait? True only when the immediately preceding stop of this session
   * rendered the wait block (`StopResult.waiting`, persisted by the harness) AND the counts have
   * not moved since. Then the full block would be word-for-word what the parent just read, so the
   * repeat collapses to one line. Harnesses that cannot remember the previous stop omit it and
   * keep getting the full block every time.
   */
  repeatWait?: boolean;
  /**
   * WHICH agent the parent says it is waiting on, and for which task (`readAgentWaits` in
   * `liveness.ts`). This is the fact the gate never had: `counts.active` is the tracker's checkout,
   * so "a worker is running this" and "this task was abandoned mid-run" arrive identical, and the
   * wait block had to carry the RESUME PATH on every fire in case it was the second one. A record
   * that is unexpired AND names the task the step page says is being worked settles it; anything
   * else — no record, a lapsed one, one about another task, or a harness that cannot read them at
   * all — keeps the full block, because a gate that goes quiet over an abandoned task is a worse
   * defect than the noise it removes.
   */
  waitingOn?: AgentWait[];
}

/**
 * The record that vouches for the running worker, or nothing. Three conditions, and all of them are
 * about not trusting a file: the lease must not have lapsed (the parent renews it while it holds, so
 * a lapsed one means nobody is holding), the task it names must be the task actually being worked —
 * read off the step page this gate already ran, which names it, so a record left behind by a finished
 * worker cannot silence the gate for the NEXT task — and a real LIVENESS PROBE must not contradict it.
 *
 * That last condition is the one a lease alone cannot cover. A record is a PROMISE with a 15-minute
 * expiry, so a session that was killed (or a worker that died without its `PostToolUse:Task` ever
 * firing to clear the record) keeps vouching for a worker that no longer exists — and the gate then
 * releases the turn as "held elsewhere, nothing to spawn or watch" and the task sits with nobody on
 * it until the user prompts again (msg:u0w87kpzosms1xxh42fc: "it doesn't see like there's a worker on
 * tasks now"). `live` answers that from PROCESS EXISTENCE instead of a promise: `lifecycle.sh` drops
 * a sentinel per spawn carrying the owning session's pid, keeps it across Stop while that owner is
 * alive, and deletes it the moment the Task call returns — so a lane with no live agent in it has no
 * worker, whichever session spawned it. Probed-and-empty overrides the record; NOT probed
 * (`undefined`, every harness that cannot look) leaves the record's word as the only evidence there
 * is, and is never mistaken for an empty reading.
 */
function waitVouchingFor(input: StopInput): AgentWait | undefined {
  const now = Math.floor(Date.now() / 1000);
  return (input.waitingOn ?? []).find(
    wait =>
      wait.agent !== '' &&
      wait.task !== '' &&
      wait.expiresAt !== null &&
      wait.expiresAt > now &&
      input.stepOut.includes(wait.task) &&
      laneAgentLive(input.live, laneOfAgentType(wait.agent)) !== false,
  );
}

type StopOutcome =
  | { action: 'allow'; askMode: boolean }
  | {
      action: 'block';
      reason: string;
      nextContinues: number;
      message: string;
      askMode: boolean;
      /** Worker-mode re-spawn: the harness must reset the worker's stale continue budget. */
      respawnWorker?: boolean;
      /**
       * WHICH lanes this block tells the parent to spawn — the only budgets the harness may
       * reset. A block that tells the parent to WAIT for a running task worker spawns nothing in
       * that lane, and refilling a running worker's budget mid-run would blunt its own valve.
       */
      respawnRoles?: WorkerRole[];
      /**
       * Is this block a WAIT for a running task worker? The harness persists it, and hands it back
       * as `repeatWait` on the next stop — that is the whole memory the quiet wait needs.
       */
      waiting?: boolean;
    }
  | {
      action: 'release';
      reason: 'hard-ceiling' | 'held-elsewhere' | 'stagnant' | 'stopped' | 'worker-stagnant';
      message: string;
      askMode: boolean;
    };

/**
 * Every stop outcome carries the one-line STATE readout (see `agentStatusLine`): RUNNING / IDLE /
 * STOPPED / UNKNOWN. It is the user's answer to "is it still running?", so it is deliberately
 * independent of the block-or-release decision — the harness shows it either way.
 */
export type StopResult = StopOutcome & { status: string };

/**
 * The Stop hook's gate (onStep/onQuestion/onExit in one tree). Caller does the progress-aware
 * budget reset and owns the ask-mode flag file BEFORE invoking; this only decides + renders and
 * returns the askMode to persist.
 */
export function onStop(input: StopInput): StopResult {
  return {
    ...decideStop(input),
    status: agentStatusLine({ counts: input.counts, live: input.live }),
  };
}

function decideStop(input: StopInput): StopOutcome {
  const { channel } = input;
  const counts = input.counts;
  if (!counts) {
    if (input.continues >= (input.hardMax ?? 25)) {
      return {
        action: 'release',
        reason: 'hard-ceiling',
        message: hardCeilingRelease({ guideCmd: channel.guideCmd, continues: input.continues }),
        askMode: input.askMode ?? false,
      };
    }
    return {
      action: 'block',
      reason: input.countsExit === 0 ? 'unparseable' : 'counts-error',
      nextContinues: input.continues + 1,
      message: countsErrorBlock({ countsExit: input.countsExit, countsOutput: input.countsOutput }),
      askMode: input.askMode ?? false,
    };
  }

  // THE GRACEFUL STOP, decided before anything else this gate does. Every other outcome below
  // either demands a fresh worker or forces the parent to keep going, and a stop request is the
  // user saying they want neither — so it is answered here rather than woven into the tree, where
  // it would have to be re-stated in each branch. A RELEASE, not a silent allow: the harness's
  // `release` path still runs the commit gate (uncommitted work is not abandoned by stopping) and
  // still prints, so the turn does not just go quiet with open tasks on the board.
  //
  // Nothing in flight is touched. The worker gate is `onSubagentStop` (delegate.ts) and it is not
  // consulted here, so a running triage message or task reaches its own normal end and lands its
  // tracker writes; only the SPAWN of the next unit is withheld.
  if (counts.stopRequested === true) {
    return {
      action: 'release',
      reason: 'stopped',
      message: stopRequestedRelease({ guideCmd: channel.guideCmd, counts }),
      askMode: false,
    };
  }

  const decision = decideGate({
    counts,
    continues: input.continues,
    stepOut: input.stepOut,
    maxContinues: input.maxContinues,
    askMode: input.askMode,
  });

  // WORKER mode: the parent never runs guide steps — it re-spawns the guide-worker instead.
  const workerMode =
    chooseWorkMode({
      capability: input.capability ?? UNKNOWN_CAPABILITY,
      counts,
      subagentsEnabled: input.subagentsEnabled,
      askMode: input.askMode,
    }) === 'worker';
  // A lane whose unit of work is checked out is HELD: the parent was told to wait for that worker
  // (laneSpawnLines drops the lane it cannot spawn into), so counts that stay identical across
  // stops are the EXPECTED shape of waiting, not a no-progress re-spawn. Both lanes record it —
  // the task lane as an in-progress task, the triage lane as a checked-out message (delegate.ts
  // heldLanes), which is the only reason a running triage lane is not read as an idle tracker.
  const held = heldLanes(counts, input.live);
  // PROVABLY ABANDONED, not merely checked out: the tracker says a task is in progress, and a real
  // liveness probe found NO task-lane agent alive anywhere — not this session's, not a peer's (the
  // sentinels are keyed by session and carry the owning pid, so one reading covers every session on
  // this tracker). That is the state the gate used to read as "a peer still holds the lane" and
  // release on, leaving the task assigned to nobody with no signal left to resume it. Treating the
  // lane as FREE here is what puts it back in `respawnRoles` and turns the block into a spawn.
  // `undefined` (harness cannot probe) is not evidence of an empty lane — behaviour unchanged there.
  // Both lanes, one rule (`abandonedLanes` in delegate.ts). The task lane used to be the only one
  // that could be proven abandoned, so a message checked out to a triage run that never existed
  // pinned the triage lane held forever: the queue looked attended, the lane was filtered out of
  // `respawnRoles`, and the only route back was a prose RESUME PATH asking the parent to decide
  // from the outside whether anyone was really there. A checkout nobody is on is now released for
  // whichever lane it sits in.
  const abandoned = abandonedLanes(counts, input.live);
  const taskLaneAbandoned = abandoned.includes('task');
  // The state between "a record vouches for the holder" and "the holder was proven gone": the probe
  // saw an actual task worker running, but no wait record names the task it is on. Before this the
  // block read the missing record as death and briefed the next lane to RESUME a task a live worker
  // was mid-implementation on — two agents editing one tree, which is how a peer lane came to commit
  // another's half-written files. Allowlisted (`taskWorkerLive` in delegate.ts) rather than
  // `laneAgentLive`, because this silences the resume path and a stray `Explore` subagent must not
  // be able to do that.
  const taskWorkerObservedLive = taskWorkerLive(input.live) === true;
  const taskLaneHeld = held.includes('task') && !taskLaneAbandoned;
  // Both pools at once: the parent re-spawns exactly the lanes that still have work — minus the
  // held one, which is the running worker's and must not be spawned into (or budget-reset).
  const roles = workerMode
    ? chooseWorkers({
        capability: input.capability ?? UNKNOWN_CAPABILITY,
        counts,
        subagentsEnabled: input.subagentsEnabled,
        askMode: input.askMode,
      })
    : [];
  // A held lane must not be spawned into — EXCEPT one whose holder was proven gone above: that
  // spawn is the resume, and it has to be in this list (not just in the prose) so the harness
  // refills the fresh worker's continue budget the way it does for any other lane it spawns.
  // THIS IS THE RELEASE: an orphaned checkout stops occupying its lane and goes back out to a
  // fresh worker, without anyone having to notice it by hand.
  const respawnRoles = roles.filter(role => !held.includes(role) || abandoned.includes(role));
  // WHO is holding the task lane, as the parent itself recorded it (see `waitVouchingFor`). It
  // picks the wording of the full block — resume path, or the agent by name — and it is also the
  // licence for the quiet wait below.
  const heldBy = waitVouchingFor(input);
  // The QUIET wait: a pure wait (no lane left to spawn) that the parent was already told about,
  // with counts that have not moved since. Everything the full block says is then word-for-word
  // what it just read. Anything that MOVED keeps the full block — a lane that still needs
  // spawning, counts that changed, or a swept interjection (the harness drops the repeat flag).
  // Ask-mode and the fail-closed counts error need no condition here: neither ever reaches this
  // renderer — `decideGate` sends a pending question batch to `questionAskBlock`, and a null counts
  // returns above.
  //
  // LIVENESS DOMINATES THE REPEAT, and `heldBy` is a condition of the collapse rather than a
  // wording choice beside it. Read as orthogonal ("have I said this already" vs "is anyone actually
  // there") the repeat alone silenced the block, and the one line it leaves says a worker is still
  // running and not to spawn a second — an assertion the gate has no evidence for without a record,
  // and the exact opposite of what an ABANDONED in-progress task needs. That state is also
  // unrecoverable once entered: a held task lane skips the stagnant valve (see the `release` case),
  // the hard ceiling only fires when counts cannot be read, and the counts of a task nobody is
  // working never move — so the RESUME PATH would appear on the first wait and never again while
  // the session sits in blocking holds. The repeat may therefore only silence a wait something
  // vouches for; the loud block carries the command that writes the record, so the parent buys the
  // quiet back with one action.
  const quietWait =
    taskLaneHeld && input.repeatWait === true && respawnRoles.length === 0 && heldBy !== undefined;
  const parentWorkerBlock = (nextContinues: number): StopOutcome => ({
    action: 'block',
    reason: 'step',
    nextContinues,
    message: quietWait
      ? waitReminderLine({ guideCmd: channel.guideCmd, counts })
      : workerParentStepBlock({
          guideCmd: channel.guideCmd,
          counts,
          marker: input.marker,
          roles,
          // The gate already ran the step, so the page that NAMES and STARTS the next task is in
          // hand; worker mode used to drop it and then ask the parent to spawn a worker for a task
          // it could no longer see. That page IS the brief the fresh worker has to be given.
          stepOut: input.stepOut,
          heldBy,
          taskLaneAbandoned,
          taskWorkerLive: taskWorkerObservedLive,
          triageLaneAbandoned: abandoned.includes('triage'),
        }),
    askMode: false,
    respawnWorker: respawnRoles.length > 0,
    respawnRoles,
    waiting: taskLaneHeld,
  });
  // A held task lane still needs the loud block IF there is another lane to spawn into this turn
  // (e.g. triage, for a message that just landed) — that's a real action to take before ending.
  // But once respawnRoles is empty there is nothing left to do or watch for: the holder is not an
  // in-process worker (a foreground spawn of THIS session's own would already have returned by the
  // time Stop fires), so no task-notification will ever announce it here, and polling the shared
  // tracker to find out was the anti-pattern this replaces. Release clean; the next real signal —
  // a new message, or a notification from a worker this session actually spawned — resumes it.
  const heldElsewhereOutcome = (): StopOutcome | undefined => {
    if (!(workerMode && taskLaneHeld)) return undefined;
    if (respawnRoles.length > 0) return parentWorkerBlock(input.continues);
    // Nothing else needs spawning, but "held" here is only the tracker's checkout (`active > 0`) —
    // not a liveness reading. Release cleanly ONLY when a real record vouches for the holder
    // (`heldBy`, unexpired, naming this task). With no such record the holder is not provably
    // there — a foreground worker of THIS session would already have returned by the time Stop
    // fires, and a genuine peer-session worker would have RENEWED its wait record — so releasing
    // here would abandon the task forever with no signal left to ever resume it. Fall through to
    // the normal worker block instead: `heldBy` is already threaded into `workerParentStepBlock`,
    // so it renders the RESUME PATH (spawn one fresh worker, record the wait) rather than the
    // "HELD BY" wait wording — recovery, not another poll loop.
    if (heldBy !== undefined) {
      return {
        action: 'release',
        reason: 'held-elsewhere',
        message: heldElsewhereRelease({ guideCmd: channel.guideCmd, counts }),
        askMode: false,
      };
    }
    return parentWorkerBlock(input.continues);
  };

  switch (decision.action) {
    case 'done':
      return { action: 'allow', askMode: false };
    case 'fulfillment':
      return {
        action: 'block',
        reason: 'fulfillment',
        nextContinues: decision.nextContinues,
        message: fulfillmentBlock({ stepOut: input.stepOut }),
        askMode: false,
      };
    case 'questions':
      // Force the ask — stay in ask-mode until no questions remain. Reopened tasks wait.
      return {
        action: 'block',
        reason: 'questions',
        nextContinues: decision.nextContinues,
        message: questionAskBlock({ guideCmd: channel.guideCmd, askTool: channel.askTool, counts }),
        askMode: true,
      };
    case 'release':
      // A HELD task lane never reaches the stagnant valve: every stop spent waiting for a running
      // worker carries identical counts, so the generic ceiling was just a slower version of the
      // same halt — a background worker that outlived 10 quick parent turns had the session
      // released underneath it, and once released no further Stop fires to spawn the next task.
      // The wait is not bounded by turns at all (a worker can run for an hour); it ends when the
      // worker moves the tracker, and an in-progress task nobody is working on is recovered by
      // the RESUME PATH the block itself carries.
      {
        const held = heldElsewhereOutcome();
        if (held) return held;
      }
      // Stagnant valve — persist the current mode so a resumed session keeps its place.
      return {
        action: 'release',
        reason: 'stagnant',
        message: stagnantRelease({
          guideCmd: channel.guideCmd,
          counts,
          continues: input.continues,
        }),
        askMode: input.askMode ?? false,
      };
    case 'step': {
      // Releasing while the task lane is HELD ends the session underneath a running worker — when
      // it finishes there is no gate left to spawn the next task, which is the halt-between-tasks
      // this valve caused. Waiting costs no budget (see the release case above); the block itself
      // carries the RESUME PATH for a task nobody is actually working on.
      {
        const held = heldElsewhereOutcome();
        if (held) return held;
      }
      if (workerMode && input.continues >= 1 && input.workerReturned !== false) {
        // The worker was already re-spawned once and returned with no tracker progress (the
        // parent's counter only accumulates on IDENTICAL counts). Re-spawning again would loop —
        // Claude re-spawns even inherit the worker's stale budget and defer instantly. Release
        // VISIBLY: one retry per stagnant cycle, then the parent reports the blocker to the user.
        // A RETURN is what arms this — `continues` is spent on the stop that instructs the spawn,
        // so without the harness's return signal the very next stop (fresh worker still starting,
        // nothing on the tracker yet) released the session one turn after EVERY hand-off, and the
        // next task waited for user input. A worker that has not returned keeps the gate blocked;
        // the generic stagnant ceiling above still bounds a parent that never spawns at all.
        return {
          action: 'release',
          reason: 'worker-stagnant',
          message: workerParentStagnantRelease({ guideCmd: channel.guideCmd, counts }),
          askMode: false,
        };
      }
      if (workerMode) return parentWorkerBlock(decision.nextContinues);
      return {
        action: 'block',
        reason: 'step',
        nextContinues: decision.nextContinues,
        message: input.stepOut
          ? stepBlock({ guideCmd: channel.guideCmd, stepOut: input.stepOut })
          : stepBlockFallback({ guideCmd: channel.guideCmd, counts }),
        askMode: false,
      };
    }
  }
}

export interface AskGuardInput {
  /** `null` when counts failed or returned unparseable JSON (fail-closed). */
  counts: GuideCounts | null;
  countsExit: number;
  countsOutput: string;
  /** Mid question-batch? The ask tool must stay unlocked even as answered questions reopen work. */
  askMode?: boolean;
  channel: Channel;
  /** Universal-plugin: which runtime gate fired this. Absent → inline behaviour (never worker-aware). */
  capability?: Capability;
  /** Explicit user override — disables subagent delegation entirely. */
  subagentsEnabled?: boolean;
}

export type AskGuardResult = { action: 'allow' } | { action: 'block'; message: string };

/**
 * Pre-tool guard: block a user-question while ANY actionable work remains — the only release is
 * askMode, mid question-batch, where asking is the batch itself. Fail-closed: unreadable counts
 * also block (the message doubles as the reason the harness surfaces), because a guard that
 * cannot determine the state is indistinguishable from one that decided to allow. In WORKER mode
 * (capability can deal with subagents + enabled + actionable work) the block tells the parent to
 * let its guide-worker drain the work instead of running it (or asking) itself.
 *
 * A parked question USED to release this guard outright, on the reasoning that 28 decisions sat
 * behind 49 open tasks and were unreachable until all of them were worked. The user has reversed
 * that ruling after watching the release fire mid-session (open=2, questions=34, an interactive
 * ask that should have been parked), verbatim: "progress tool must only ask questions when no
 * other work left (no open/in progress tasks)." So the pending-decision pools no longer enter
 * this decision at all.
 *
 * That does not re-create the deadlock it was written for: questions are not gated behind an
 * unbounded queue, only ORDERED after it. `isActionable` goes false as the board drains, and the
 * final `allow` below then lets every parked question through — which is also exactly when the
 * NON-STOP gate enters question mode (decideGate, core.ts). Work first, then the whole batch.
 */
export function onAskGuard(input: AskGuardInput): AskGuardResult {
  if (!input.counts) {
    const reason =
      input.countsExit === 0
        ? "guide-cli 'counts --json' returned unparseable output"
        : `guide-cli 'counts --json' failed (exit ${input.countsExit})`;
    return {
      action: 'block',
      message: `${reason} — failing closed, cannot verify open work:\n\n${input.countsOutput || '(no output)'}`,
    };
  }
  // Mid question-batch, and the batch is defined by what is still PARKED in it. askMode alone used
  // to release the guard outright, and that was the last standing licence to interrupt: the flag is
  // set by the stop gate and cleared only by the next real user message (hooks/capture.sh), so
  // after the final answer of a batch it stays set over reopened work with an EMPTY decision pool —
  // and any ask arriving in that window is by definition one the agent just invented, not one the
  // user is already waiting on. The user, verbatim: "Also, why do you ask questions when we have
  // tons of open tasks?" — raised the instant an ad-hoc AskUserQuestion offered four layout
  // remedies whose answer (ScrollMenuHorizontal.vue) was already sitting in the repo.
  //
  // Requiring a recorded decision narrows the release to SURFACING one, without re-creating the
  // too-strict guard this release was written for: reachability never came from askMode. A drained
  // board still allows the whole parked batch (the `allow` at the bottom), and while any decision
  // is still parked the batch keeps its release here even as answers reopen work. The only thing
  // that stops passing is asking with nothing parked to ask about.
  const liveBatch = input.askMode === true && hasPendingDecision(input.counts);
  if (liveBatch) {
    return { action: 'allow' };
  }
  if (isActionable(input.counts)) {
    // `liveBatch`, not the raw flag: `chooseWorkMode` reads askMode as "the parent is asking, not
    // delegating" and renders the INLINE block for it. Past the release above the flag is stale by
    // definition (nothing is parked), so honouring it here would answer a new ad-hoc ask with
    // "park it yourself" when the actual instruction is to keep the workers running.
    const workerMode =
      chooseWorkMode({
        capability: input.capability ?? UNKNOWN_CAPABILITY,
        counts: input.counts,
        subagentsEnabled: input.subagentsEnabled,
        askMode: liveBatch,
      }) === 'worker';
    return {
      action: 'block',
      message: workerMode
        ? workerAskGuardBlock({ guideCmd: input.channel.guideCmd, counts: input.counts })
        : askGuardBlock({ guideCmd: input.channel.guideCmd, counts: input.counts }),
    };
  }
  return { action: 'allow' };
}

export interface TaskChangeInput {
  /** Task ids the just-triaged message created or updated. Empty = the harness could not say. */
  touched: string[];
  /** The task the working agent holds right now (tracker state in_progress); '' when none. */
  active: string;
  /** The tracker's own wording of what changed — carried through verbatim. */
  notice: string;
  channel: Channel;
}

export type TaskChangeResult =
  | { action: 'notify'; task: string; message: string }
  | { action: 'silent'; reason: 'no-active-task' | 'other-task' };

/** `task:abc` and `abc` are the same task — the tracker prints both forms. */
function sameTask(a: string, b: string): boolean {
  const bare = (id: string): string => id.trim().replace(/^task:⟨?|⟩$/g, '');
  return bare(a) !== '' && bare(a) === bare(b);
}

/**
 * Routes the PUSH channel: a mid-turn message is captured, triage turns it into a task change,
 * and this decides who hears about it. Only the agent executing the touched task does — for
 * anyone else the change is work they must not widen into, and interrupting a worker with it
 * costs a re-read of a task the message never mentioned. The backlog is not lost by staying
 * silent: the task carries the change, so it is read when that task is started.
 *
 * This routing is the whole of the user's wait-or-interrupt policy, expressed as a function: WAIT
 * is `silent` (the default, and what every unrelated message gets — "let it finish"), INTERRUPT is
 * `notify` and fires only for the task actually in progress. It is also the only path by which a
 * foreground task worker can learn its own ticket moved, since it never reads user messages.
 *
 * Notifies when the harness cannot name the touched task (empty `touched`): the tracker only
 * stamps notices on the in-progress task in the first place, so a missing id means missing
 * plumbing, and a missed real change is worse than one redundant block.
 */
export function routeTaskChange(input: TaskChangeInput): TaskChangeResult {
  const active = input.active.trim();
  if (active === '') return { action: 'silent', reason: 'no-active-task' };
  if (input.touched.length > 0 && !input.touched.some(id => sameTask(id, active))) {
    return { action: 'silent', reason: 'other-task' };
  }
  return {
    action: 'notify',
    task: active.replace(/^task:⟨?|⟩$/g, ''),
    message: taskChangedBlock({
      notice: input.notice,
      guideCmd: input.channel.guideCmd,
      task: active.replace(/^task:⟨?|⟩$/g, ''),
    }),
  };
}

export interface EditGuardInput {
  /** `null` when counts failed or returned unparseable JSON. */
  counts: GuideCounts | null;
  /** The file-modifying tool that was attempted (Edit/Write/…) — named back in the block. */
  tool: string;
  channel: Channel;
  /** Universal-plugin: which runtime gate fired this. Absent → inline behaviour. */
  capability?: Capability;
  /** Explicit user override — disables subagent delegation entirely. */
  subagentsEnabled?: boolean;
  /**
   * The project root the `counts` above were read from (echoed back on `counts --json` as
   * `root`). Optional so older `counts --json` payloads (pre-root field) still decode.
   * Surfaced in the block message so a block always names its source.
   *
   * Trackers are per project, not per machine (investigated 2026-11-05): each project's `.guide`
   * holds its own `namespace` and `port`, and `resolveProjectDaemon` (db/daemon.ts) starts or
   * adopts one daemon per project, so several run side by side. A session anchored at project A
   * still asks A's tracker even when it edits a file elsewhere — hence `filePath` below.
   */
  trackerRoot?: string;
  /** Absolute path of the file being modified. With `trackerRoot`, the guard only polices files
   * that tracker owns — see `ownedByTracker`. */
  filePath?: string;
}

/**
 * Does the tracker at `trackerRoot` own `filePath`? The owner is the nearest ancestor folder
 * holding a `.guide` store. A file under no tracker, or under a nested project with its own
 * tracker, belongs to someone else: its edits are not this tracker's to block.
 */
function ownedByTracker(filePath: string, trackerRoot: string): boolean {
  const root = resolve(trackerRoot);
  let dir = dirname(resolve(filePath));
  for (;;) {
    if (existsSync(join(dir, '.guide'))) return dir === root;
    const up = dirname(dir);
    if (up === dir) return false;
    dir = up;
  }
}

export type EditGuardResult = { action: 'allow' } | { action: 'block'; message: string };

/**
 * Pre-tool guard for FILE-MODIFYING tools: work must always happen under an in_progress task.
 * A whole session of edits with nothing started leaves no task to review, resume or report
 * against — the tracker says nothing happened. So: open work + nothing in progress → block, and
 * point at the task to start (or, when this runtime delegates, at the worker that starts it).
 *
 * Deliberately narrow, in both directions:
 * - `active > 0` allows everything. One in-progress task is the sanctioned state; policing WHICH
 *   task an edit belongs to is not something a hook can know.
 * - `open === 0` allows everything. There is no task to start, so there is nothing to enforce —
 *   questions and unprocessed messages belong to other lanes and are not startable work.
 * - Fails OPEN (unlike onAskGuard, which fails closed): an unreachable tracker must not turn into
 *   an unusable editor, and unlike an ask, an edit is recoverable and reviewable after the fact.
 */
export function onEditGuard(input: EditGuardInput): EditGuardResult {
  if (!input.counts) return { action: 'allow' };
  if (input.counts.active > 0 || input.counts.open <= 0) return { action: 'allow' };
  if (input.filePath && input.trackerRoot && !ownedByTracker(input.filePath, input.trackerRoot)) {
    return { action: 'allow' };
  }
  const workerMode =
    chooseWorkMode({
      capability: input.capability ?? UNKNOWN_CAPABILITY,
      counts: input.counts,
      subagentsEnabled: input.subagentsEnabled,
    }) === 'worker';
  return {
    action: 'block',
    message: editGuardBlock({
      guideCmd: input.channel.guideCmd,
      counts: input.counts,
      tool: input.tool,
      worker: workerMode,
      trackerRoot: input.trackerRoot,
    }),
  };
}
