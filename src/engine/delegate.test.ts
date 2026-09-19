import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  type Capability,
  CLAUDE_CAPABILITY,
  OPENCODE_CAPABILITY,
  UNKNOWN_CAPABILITY,
} from './capability.ts';
import { type GuideCounts } from './core.ts';
import {
  abandonedLanes,
  assignLane,
  chooseWorkers,
  chooseWorkMode,
  heldLanes,
  onSubagentAskAttempt,
  onSubagentStop,
  recordedLaneFromLive,
  type SubagentStopInput,
  TASK_START_GRACE_SECONDS,
  taskWorkerLive,
  withinStartGrace,
} from './delegate.ts';
import { onStop } from './engine.ts';
import { TRIAGE_ONE_ITEM_RULE } from './messages.ts';
import { useTestTimeout } from './test-timeout.ts';

// bun reads no config that carries a timeout — `vite.config.ts` is vitest's and this suite is
// not run by vitest — so the file sets its own. See shared/test-timeout.ts.
useTestTimeout();

const done: GuideCounts = {
  open: 0,
  active: 0,
  blocked: 0,
  questions: 0,
  feedback: 0,
  unprocessed: 0,
};
const openWork: GuideCounts = { ...done, open: 2, active: 1 };
const questionsOnly: GuideCounts = { ...done, questions: 2 };
const channel = { guideCmd: 'vpx bun packages/guide-cli/src/index.ts', askTool: 'AskUserQuestion' };

describe('chooseWorkMode', () => {
  it('delegates to a worker when the runtime can deal with subagents and work is open', () => {
    expect(chooseWorkMode({ capability: CLAUDE_CAPABILITY, counts: openWork })).toBe('worker');
    expect(chooseWorkMode({ capability: OPENCODE_CAPABILITY, counts: openWork })).toBe('worker');
  });

  it('deals directly with the LLM when the runtime cannot deal with subagents', () => {
    expect(chooseWorkMode({ capability: UNKNOWN_CAPABILITY, counts: openWork })).toBe('inline');
  });

  it('stays inline when the tracker is broken (the parent gate fails closed)', () => {
    expect(chooseWorkMode({ capability: CLAUDE_CAPABILITY, counts: null })).toBe('inline');
  });

  it('stays inline mid question-batch — only the parent can ask the user', () => {
    expect(chooseWorkMode({ capability: CLAUDE_CAPABILITY, counts: openWork, askMode: true })).toBe(
      'inline',
    );
  });

  it('stays inline when only user-awaiting questions remain — workers cannot ask', () => {
    expect(chooseWorkMode({ capability: CLAUDE_CAPABILITY, counts: questionsOnly })).toBe('inline');
  });

  it('stays inline when there is nothing actionable to delegate', () => {
    expect(chooseWorkMode({ capability: CLAUDE_CAPABILITY, counts: done })).toBe('inline');
  });

  it('honours an explicit disable override', () => {
    expect(
      chooseWorkMode({ capability: CLAUDE_CAPABILITY, counts: openWork, subagentsEnabled: false }),
    ).toBe('inline');
  });
});

describe('chooseWorkers', () => {
  const bothPools: GuideCounts = { ...done, open: 2, unprocessed: 3 };

  it('runs triage and execution CONCURRENTLY when both pools have work', () => {
    expect(chooseWorkers({ capability: CLAUDE_CAPABILITY, counts: bothPools })).toEqual([
      'triage',
      'task',
    ]);
  });

  it('spawns only the triage lane when only messages are waiting', () => {
    expect(
      chooseWorkers({ capability: CLAUDE_CAPABILITY, counts: { ...done, unprocessed: 1 } }),
    ).toEqual(['triage']);
  });

  // THE EMPTY-QUEUE DECISION, and the report it answers (task gh4c48g6k711mimdsp71, user verbatim:
  // "i see 0 messages to triage, but triage lane is green. must go gray (dead) when nothing to
  // triage"). NO RE-DISPATCH: an empty queue gets no triage worker, at the dispatch moment or at
  // any other, so there is no run to show green over nothing.
  //
  // What this replaces: the lane WAS spawned empty alongside every task dispatch, because a
  // foreground task worker holds the parent for its whole run (no UserPromptSubmit for a message
  // typed meanwhile — Claude Code queues it — and no hooks, none fire inside a subagent), so the
  // idea was to have a triage worker already in place before the parent went dark. That only
  // worked while a RESIDENCY WAIT kept it alive to sweep; task e8psvvpneuj8kpyyx6bx removed the
  // wait, after which the pre-spawned worker read the empty queue and returned within seconds —
  // covering nothing, and putting a green agent on screen once per dispatch. Do not bring it back:
  // whatever lands while the parent is blocked is the supervisor's LIVE SELECT to notice.
  it('spawns NO triage worker with an empty queue, not even at the task-lane dispatch moment', () => {
    expect(chooseWorkers({ capability: CLAUDE_CAPABILITY, counts: { ...done, open: 1 } })).toEqual([
      'task',
    ]);
    // …and not with a backlog either, at any open/active shape the dispatch moment could take.
    expect(chooseWorkers({ capability: CLAUDE_CAPABILITY, counts: { ...done, open: 9 } })).toEqual([
      'task',
    ]);
    expect(
      chooseWorkers({ capability: CLAUDE_CAPABILITY, counts: { ...done, open: 2, active: 1 } }),
    ).toEqual(['task']);
    // The queue is the ONLY thing that spawns the lane: one message is enough, on its own.
    expect(
      chooseWorkers({
        capability: CLAUDE_CAPABILITY,
        counts: { ...done, open: 1, unprocessed: 1 },
      }),
    ).toEqual(['triage', 'task']);
  });

  // Once the foreground worker IS running, the parent is inside its Task call and can act on
  // nothing — a triage worker spawned there works its one item and returns like any other; nothing
  // keeps it resident (task e8psvvpneuj8kpyyx6bx).
  it('asks for no triage worker on a stop the blocked parent cannot act on', () => {
    expect(
      chooseWorkers({ capability: CLAUDE_CAPABILITY, counts: { ...done, active: 1 } }),
    ).toEqual(['task']);
  });

  it('spawns nobody whenever the mode is inline (no subagents, broken tracker, ask-mode)', () => {
    expect(chooseWorkers({ capability: UNKNOWN_CAPABILITY, counts: bothPools })).toEqual([]);
    expect(chooseWorkers({ capability: CLAUDE_CAPABILITY, counts: null })).toEqual([]);
    expect(
      chooseWorkers({ capability: CLAUDE_CAPABILITY, counts: bothPools, askMode: true }),
    ).toEqual([]);
    expect(chooseWorkers({ capability: CLAUDE_CAPABILITY, counts: done })).toEqual([]);
  });
});

describe('onSubagentStop', () => {
  const stop = (
    counts: GuideCounts | null,
    continues: number,
    stepOut = '',
    countsExit = 0,
    countsOutput = '',
  ) => onSubagentStop({ counts, countsExit, countsOutput, continues, stepOut, channel });

  it('keeps the worker going while actionable work is open', () => {
    const r = stop(openWork, 0, 'STEP 7 …');
    expect(r).toMatchObject({ action: 'block', reason: 'step', nextContinues: 1 });
    expect(r.action === 'block' && r.message).toContain('WORKER TURN NOT COMPLETE — keep working');
  });

  it('keeps the worker going for a fulfillment page', () => {
    const r = stop(done, 0, 'STEP {"page":"fulfillment","message":"abc"}');
    expect(r).toMatchObject({ action: 'block', reason: 'fulfillment', nextContinues: 1 });
  });

  it('releases the worker back to the parent when only questions remain', () => {
    const r = stop(questionsOnly, 0);
    expect(r).toMatchObject({ action: 'release', reason: 'defer-questions' });
    expect(r.action === 'release' && r.message).toContain('return this to the parent');
  });

  it('releases the worker back to the parent on a broken tracker (parent fails closed)', () => {
    const r = stop(null, 12, '', 3, 'boom');
    expect(r).toMatchObject({ action: 'release', reason: 'defer-fail-closed' });
  });

  it('releases the worker back to the parent after MAX_CONTINUES stagnant stops', () => {
    const r = stop(openWork, 10);
    expect(r).toMatchObject({ action: 'release', reason: 'defer-stagnant' });
  });

  it('allows the worker to finish when everything is idle', () => {
    expect(stop(done, 0, 'Nothing to do')).toEqual({ action: 'allow' });
  });

  // Two workers on one tracker: each is gated by ITS OWN pool, or a triage worker would be held
  // hostage by the tasks it just created (and a task worker by messages it must not touch).
  const laneStop = (counts: GuideCounts, role: 'task' | 'triage', stepOut = 'STEP 7 …') =>
    onSubagentStop({
      counts,
      countsExit: 0,
      countsOutput: '',
      continues: 0,
      stepOut,
      channel,
      role,
    });

  it('never keeps a TRIAGE worker going over the message queue — checkouts included', () => {
    // `triaging` is a TRACKER-WIDE tally with no owner on it (`laneCounts`), so it can be another
    // live worker's message or a dead run's leftover: it may not hold anybody.
    expect(laneStop({ ...done, unprocessed: 1, triaging: 1 }, 'triage')).toEqual({
      action: 'allow',
    });
    // Open tasks, none checked out: the other lane's BACKLOG must not hold triage. (A task actually
    // in progress does hold it — in its own lane, waiting for messages — see the residency cases.)
    expect(laneStop({ ...done, open: 5 }, 'triage', 'Triage clear')).toEqual({
      action: 'allow',
    });
  });

  // THE RULING THIS BLOCK NOW GUARDS (task e8psvvpneuj8kpyyx6bx, user verbatim: "If there's nothing
  // to triage, the agent must die, not wait!"). A residency HOLD used to live here: a triage worker
  // reaching a returning decision while a task worker held the parent was blocked back into a
  // bounded `watch --role triage --timeout-ms 240000`, counted by `RESIDENT_WAIT_MAX_*`. It is
  // gone. These cases pin the removal from BOTH sides — no hold, and no bounded-wait wording
  // anywhere in what the gate emits — because leaving the text in re-creates the behaviour in the
  // next worker even with the branch deleted.
  const residentStop = (taskLaneLive: boolean | undefined, active = 0) =>
    onSubagentStop({
      counts: { ...done, open: 5, active },
      countsExit: 0,
      countsOutput: '',
      continues: 4,
      stepOut: 'Triage clear',
      channel,
      role: 'triage',
      ...(taskLaneLive === undefined ? {} : { taskLaneLive }),
    });

  it('lets a TRIAGE worker with nothing to triage RETURN, even while a task worker holds the parent', () => {
    expect(residentStop(true)).toEqual({ action: 'allow' });
    expect(residentStop(false)).toEqual({ action: 'allow' });
    expect(residentStop(undefined)).toEqual({ action: 'allow' });
  });

  // THE WHOLE EMPTY-QUEUE DECISION, in one case, because the defect needs BOTH halves to be true
  // at once (task gh4c48g6k711mimdsp71, user verbatim: "i see 0 messages to triage, but triage lane
  // is green. must go gray (dead) when nothing to triage"). A lane goes gray when no run is alive
  // in it, so an empty queue must produce NO HOLD on the worker that is finishing and NO
  // RE-DISPATCH of a fresh one behind it — either half alone leaves the lane green.
  it('ends a triage run on an empty queue and dispatches nothing behind it', () => {
    const emptyQueue: GuideCounts = { ...done, open: 4, unprocessed: 0, triaging: 0 };
    // NO HOLD — the finishing worker is let go, whatever else the tracker is doing. `allow` is the
    // only result that ends the run: `block` keeps it turning, which is what shows green.
    const stopped = onSubagentStop({
      counts: emptyQueue,
      countsExit: 0,
      countsOutput: '',
      continues: 0,
      stepOut: 'STEP {"page":"triage","role":"triage"}\n\nNothing to triage.',
      channel,
      role: 'triage',
      taskLaneLive: true,
    });
    expect(stopped).toEqual({ action: 'allow' });
    // NO RE-DISPATCH — and the task lane is untouched, so this is the triage lane going quiet, not
    // the gate going quiet.
    expect(chooseWorkers({ capability: CLAUDE_CAPABILITY, counts: emptyQueue })).toEqual(['task']);
  });

  // The tracker's own checkout used to hold the lane too, as a second signal when the liveness
  // sentinel was missing. Neither signal holds anything now.
  it('does not hold a TRIAGE worker on the tracker checkout either', () => {
    expect(residentStop(undefined, 1)).toEqual({ action: 'allow' });
    expect(residentStop(false, 1)).toEqual({ action: 'allow' });
    expect(residentStop(true, 1)).toEqual({ action: 'allow' });
  });

  // Parked questions used to route the same stop into the hold via the 'questions' branch. It must
  // now DEFER to the parent — the release path that carries the reason the parent needs to see —
  // and never block.
  it('defers a TRIAGE worker on parked questions instead of holding it, task lane live or not', () => {
    const questionStop = (over: Record<string, unknown>) =>
      onSubagentStop({
        counts: { ...done, open: 2, active: 1, blocked: 1, questions: 4 },
        countsExit: 0,
        countsOutput: '',
        continues: 0,
        stepOut: 'Triage clear',
        channel,
        role: 'triage',
        ...over,
      });
    expect(questionStop({ taskLaneLive: true })).toMatchObject({
      action: 'release',
      reason: 'defer-questions',
    });
    expect(questionStop({})).toMatchObject({ action: 'release', reason: 'defer-questions' });
  });

  it('still defers a TRIAGE worker on questions when no task worker holds the parent', () => {
    expect(
      onSubagentStop({
        counts: { ...done, questions: 4 },
        countsExit: 0,
        countsOutput: '',
        continues: 0,
        stepOut: 'Triage clear',
        channel,
        role: 'triage',
      }),
    ).toMatchObject({ action: 'release', reason: 'defer-questions' });
  });

  // THE TEXT IS HALF THE DEFECT. The worker that produced the report read the hold's own words and
  // ran the recipe in them; a gate that still printed a `watch --timeout-ms` line would re-create
  // the behaviour with the branch deleted. So nothing this gate emits, on ANY decision, may hand a
  // worker a wait.
  it('never emits a bounded-wait instruction on any decision', () => {
    const emitted = [
      residentStop(true),
      residentStop(undefined, 1),
      laneStop({ ...done, unprocessed: 3 }, 'triage', 'Triage clear'),
      laneStop({ ...done, open: 5, active: 1 }, 'task', 'work page'),
      onSubagentStop({
        counts: { ...done, questions: 4 },
        countsExit: 0,
        countsOutput: '',
        continues: 0,
        stepOut: 'Triage clear',
        channel,
        role: 'triage',
      }),
    ]
      .map(r => ('message' in r ? r.message : ''))
      .join('\n');
    expect(emitted).not.toContain('--timeout-ms');
    expect(emitted).not.toContain('HOLD ');
    expect(emitted).not.toContain('RESIDENT_WAIT_MAX');
    expect(emitted.toLowerCase()).not.toContain('bounded wait');
  });

  it('never holds a TASK worker resident — the parent is free the moment it returns', () => {
    expect(
      onSubagentStop({
        counts: { ...done, unprocessed: 2 },
        countsExit: 0,
        countsOutput: '',
        continues: 0,
        stepOut: 'nothing for this lane',
        channel,
        role: 'task',
        taskLaneLive: true,
      }),
    ).toEqual({ action: 'allow' });
  });

  it('never holds a TRIAGE worker on OTHER queued messages once its own checkout is resolved', () => {
    expect(laneStop({ ...done, unprocessed: 3, triaging: 0 }, 'triage', 'Triage clear')).toEqual({
      action: 'allow',
    });
  });

  // ONE task, ONE worker: a task worker that no longer holds an in-progress task has finished
  // what it was spawned for and must be ALLOWED back to the parent, which spawns a FRESH worker
  // for the next task — that is what stops context leaking between tasks. Blocking a returning
  // worker into a second task only makes sense in the inline (non-subagentic) workflow.
  it('ALLOWS a task worker to return once its task is done, even with open tasks left', () => {
    expect(laneStop({ ...done, open: 3 }, 'task', 'STEP {"page":"start","task":"abc"}')).toEqual({
      action: 'allow',
    });
  });

  // ── THE CLAIM INVARIANT (shared/delegate.ts) ────────────────────────────────────────────────
  // Starting a task is a claim that some agent is working it, and a hook cannot make that claim on
  // another agent's behalf. Measured 2026-08-30, twice in a row right after a completion was
  // recorded: the gate answered the finishing worker with "WORKER TURN NOT COMPLETE — keep working"
  // over a work page for a DIFFERENT task, already `[in_progress]`. One task = one worker, so the
  // worker could only refuse and return — and the dispatch landed on nobody, leaving a task
  // in-progress with no agent on it and its "in progress since" clock running against a worker that
  // never existed. It repeated ten times to one worker, which is MAX_CONTINUES: the budget was the
  // only thing that ended it.
  //
  // THE POST-COMPLETION SEQUENCE, end to end at the gate: the pool still has open tasks, nothing is
  // in progress (the completion cleared this worker's checkout), and the read-only render shows the
  // router's PICK page for the next one — still `[open]`, exactly as guide-cli renders it for
  // `{"role":"task","probe":true}`. The gate must let the worker go and dispatch nothing.
  const POST_COMPLETION_PROBE = [
    'STEP {"page":"start","task":"nexttask0000000000aa","role":"task"}',
    '',
    'Pick:   nexttask0000000000aa  [open] Second task',
    '  verify: the second is verified',
  ].join('\n');

  it('lets a worker that just recorded a completion return, dispatching nothing', () => {
    expect(laneStop({ ...done, open: 3, active: 0 }, 'task', POST_COMPLETION_PROBE)).toEqual({
      action: 'allow',
    });
  });

  it("never quotes a DISPATCH page at a lane worker — that claim is the parent's to make", () => {
    // Same page, but with the tracker also showing a task in progress: `open` alone no longer
    // decides this, the PAGE does. A pick page names a task nobody has claimed, so handing it over
    // would be the gate dispatching.
    expect(laneStop({ ...done, open: 3, active: 1 }, 'task', POST_COMPLETION_PROBE)).toEqual({
      action: 'allow',
    });
    expect(
      laneStop({ ...done, open: 3, unprocessed: 2, triaging: 1 }, 'triage', POST_COMPLETION_PROBE),
    ).toEqual({ action: 'allow' });
  });

  // The abandonment block is NOT a dispatch and stays: a work page names the task already checked
  // out to the lane, which somebody did claim.
  it('still blocks over the WORK page of a task already checked out to the lane', () => {
    const r = laneStop(
      { ...done, open: 3, active: 1 },
      'task',
      'STEP {"page":"work","task":"minetask00000000000a","role":"task"}',
    );
    expect(r).toMatchObject({ action: 'block', reason: 'step' });
    // ...and it says so, so a worker holding a DIFFERENT task is not left arguing with the gate.
    expect(r.action === 'block' && r.message).toContain('ALREADY checked out to your lane');
    expect(r.action === 'block' && r.message).toContain('must not adopt it');
  });

  it('still BLOCKS a task worker that returns with its task unfinished (abandonment)', () => {
    expect(laneStop({ ...done, open: 3, active: 1 }, 'task')).toMatchObject({
      action: 'block',
      reason: 'step',
    });
  });

  it('never lets the message queue hold a task worker', () => {
    expect(laneStop({ ...done, unprocessed: 5 }, 'task', 'Task pool clear')).toEqual({
      action: 'allow',
    });
  });

  it('does not hold a task worker for a fulfillment page — that is the triage lane', () => {
    expect(
      laneStop({ ...done, open: 2 }, 'task', 'STEP {"page":"fulfillment","message":"abc"}'),
    ).toEqual({
      action: 'allow',
    });
  });

  // ONE ITEM, ONE WORKER — the fulfillment half. A fulfillment page shown to a triage worker whose
  // own item is already resolved is the NEXT unit of work, not the one it was spawned for, and
  // holding it for that is the same drain `laneCounts` refuses for queued messages: observed live,
  // one worker was driven through three messages and then SIX consecutive fulfillment checks in a
  // single unbroken turn, each time after reporting completion and trying to return. The task lane
  // has always been allowed back here for exactly this reason; the triage lane now matches it. The
  // role-less serial worker keeps the old drain, because nothing respawns it.
  it('does not hold a TRIAGE worker for a fresh fulfillment page either — the parent respawns', () => {
    expect(laneStop(done, 'triage', 'STEP {"page":"fulfillment","message":"abc"}')).toEqual({
      action: 'allow',
    });
  });

  // ...BUT "the parent respawns" is a premise, and a foreground task worker takes it away. This is
  // the hole the residency fix closes: for role 'triage' `laneCounts` zeroes open/active, so once
  // the worker's own checkout resolves `isActionable` is false and ANY queued fulfillment item makes
  // 'fulfillment' the decision — which used to fall past residency into the switch and return
  // {action:'allow'}, emptying the capture channel for the rest of the task run. Fulfillment items
  // are routine (six consecutive checks observed in one turn), so this was the common path, not an
  // exotic one.
  //
  // questions:0 / feedback:0 IS THE POINT. `decideGate` tests `hasPendingDecision` FIRST and reads
  // counts.questions TRACKER-WIDE (laneCounts rewrites only open/active/unprocessed), so parked
  // questions route the same stop down the 'questions' branch residency already covered — which is
  // exactly why this was invisible in a live session with questions parked. With none parked the
  // fulfillment branch is genuinely the one taken.
  const fulfillmentPage = 'STEP {"page":"fulfillment","message":"bgzviu863o7n996v67gr"}';
  const fulfillmentStop = (over: Partial<SubagentStopInput> = {}) =>
    onSubagentStop({
      counts: { ...done, questions: 0, feedback: 0 },
      countsExit: 0,
      countsOutput: '',
      continues: 0,
      stepOut: fulfillmentPage,
      channel,
      role: 'triage',
      ...over,
    });

  it('lets a TRIAGE worker return from a fulfillment page, task worker live or not', () => {
    // This used to be the last surviving hold: a queued fulfillment item is what `decideGate`
    // returns for the triage lane (its own counts are zeroed by `laneCounts`), so it was the common
    // door into residency. The item is not lost by returning — the PARENT's own gate blocks on it,
    // and the next triage worker is spawned for it.
    expect(fulfillmentStop({ taskLaneLive: true })).toEqual({ action: 'allow' });
    expect(fulfillmentStop({ counts: { ...done, active: 1 } })).toEqual({ action: 'allow' });
    expect(fulfillmentStop({ taskLaneLive: false })).toEqual({ action: 'allow' });
    expect(fulfillmentStop()).toEqual({ action: 'allow' });
  });

  // Regression (observed live: 11+ identical repeats in one session): a genuinely drained
  // triage lane's own clear message says "nothing awaiting fulfillment" — a loose /fulfillment/i
  // substring test on stepOut matched that negation and told the worker forever that a real
  // fulfillment page was pending, so it could never stop. Reproduce with the router's real text.
  it('lets a genuinely drained triage lane stop, even though its own clear message says the word "fulfillment"', () => {
    const clearStepOut =
      'STEP {"page":"triage","role":"triage"}\n\n' +
      'Triage clear — no unprocessed messages, nothing awaiting fulfillment.\n' +
      'Task work belongs to the task worker; this lane is done until a message lands.';
    expect(laneStop(done, 'triage', clearStepOut)).toEqual({ action: 'allow' });
  });

  it('keeps the inline (no-role) worker blocking on the open backlog, unchanged', () => {
    expect(stop({ ...done, open: 1 }, 0, 'STEP 7 …')).toMatchObject({
      action: 'block',
      reason: 'step',
    });
  });

  it('tells a blocked worker to stay in its lane on every step call', () => {
    // Only the TASK lane can still be blocked — the triage lane's last block (the residency wait)
    // is gone, so it is always allowed to return and has no message to carry a lane instruction in.
    expect(laneStop({ ...done, unprocessed: 1, triaging: 1, active: 1 }, 'triage')).toEqual({
      action: 'allow',
    });
    const r = laneStop({ ...done, open: 2, active: 1 }, 'task');
    expect(r.action === 'block' && r.message).toContain('"role":"task"');
  });
});

// The gate hands the PARENT a spawn instruction. Claude Code resolves agent definitions at
// session STARTUP, so a plugin agent file added mid-session cannot be spawned until a restart —
// live failure: `Agent type 'progress-guide:guide-triage-worker' not found. Available agents: …`.
// An instruction the parent cannot follow stalls the whole two-lane model, so every agent the
// gate names must either resolve or come with one that does.
describe('spawn instructions the running session can follow', () => {
  /** The agent types Claude Code actually offered in the session that hit this bug. */
  const SESSION_AGENTS = [
    'general-purpose',
    'statusline-setup',
    'claude',
    'Explore',
    'Plan',
    'claude-code-guide',
    'superpowers:code-reviewer',
    'progress-guide:guide-worker',
  ];

  const gateMessage = (counts: GuideCounts): string => {
    const r = onStop({
      counts,
      countsExit: 0,
      countsOutput: '',
      continues: 0,
      stepOut: 'STEP {"page":"start"}',
      channel,
      capability: CLAUDE_CAPABILITY,
      marker: '[marker]',
    });
    return r.action === 'block' ? r.message : '';
  };

  /** Every distinct plugin agent the message names to the parent. */
  const namedAgents = (message: string): string[] => [
    ...new Set([...message.matchAll(/"(progress-guide:[a-z-]+)"/g)].map(m => m[1])),
  ];

  it('pairs an agent this session cannot resolve with one it can', () => {
    const msg = gateMessage({ ...done, open: 2, unprocessed: 3 });
    const named = namedAgents(msg);
    expect(named).toContain('progress-guide:guide-triage-worker');
    expect(named.filter(a => !SESSION_AGENTS.includes(a))).toEqual([
      'progress-guide:guide-triage-worker',
    ]);
    // …and the same message offers the agent that DOES resolve, in the triage lane.
    expect(msg).toContain('progress-guide:guide-worker');
    expect(msg).toMatch(/not available/i);
  });

  it('offers the fallback when triage is the only lane with work', () => {
    const msg = gateMessage({ ...done, unprocessed: 3 });
    expect(msg).toContain('progress-guide:guide-triage-worker');
    expect(msg).toContain('progress-guide:guide-worker');
    expect(msg).toContain('"role":"triage"');
    expect(msg).not.toContain('"role":"task"');
  });

  it('says WHY the triage agent can be missing, so the parent does not read it as a bug', () => {
    expect(gateMessage({ ...done, unprocessed: 1 })).toMatch(/start|restart/i);
  });

  // The PROSE half of the empty-queue decision (task gh4c48g6k711mimdsp71). The gate names the lanes
  // the parent is to spawn, so naming the triage lane over an empty queue IS the re-dispatch, in
  // the one place the parent actually reads. Task work with nothing queued names the task lane
  // alone, as it did before the pre-spawn was added.
  it('does not name the triage lane when nothing is queued', () => {
    const msg = gateMessage({ ...done, open: 2 });
    expect(msg).toContain('progress-guide:guide-worker');
    expect(msg).not.toContain('progress-guide:guide-triage-worker');
  });

  // …and it is still named the moment there IS a message, so this cannot silently kill the lane.
  it('still names the triage lane alongside the task lane once a message is queued', () => {
    const msg = gateMessage({ ...done, open: 2, unprocessed: 1 });
    expect(msg).toContain('progress-guide:guide-worker');
    expect(msg).toContain('progress-guide:guide-triage-worker');
  });
});

// The TRIAGE lane never holds a TASK: its unit of work is the message, so `active` (tasks
// in_progress) stays 0 for a whole healthy triage run — indistinguishable, from counts alone, from
// the broken state the user keeps hitting ("an agent is working and nothing is started"). guide-cli
// now reports that lane's own occupancy as `triaging` (checked-out unprocessed messages); these
// pin that the delegation gate reads it, so a busy triage lane is never mistaken for an idle one.
describe('heldLanes (which lane a running worker already occupies)', () => {
  it('reports the triage lane as HELD while a triage run holds a message, with no task in progress', () => {
    expect(heldLanes({ ...done, unprocessed: 2, triaging: 1 })).toEqual(['triage']);
  });

  it('holds nothing on an idle tracker — unprocessed messages nobody checked out', () => {
    expect(heldLanes({ ...done, unprocessed: 2 })).toEqual([]);
    expect(heldLanes(done)).toEqual([]);
  });

  it('reports the task lane as held by its in-progress task, and both lanes at once', () => {
    expect(heldLanes({ ...done, open: 1, active: 1 })).toEqual(['task']);
    expect(heldLanes({ ...done, open: 1, active: 1, unprocessed: 1, triaging: 1 })).toEqual([
      'triage',
      'task',
    ]);
  });

  // The gap `counts.triaging` cannot see: a triage worker verifying a fulfillment page never
  // checks out a message, so `triaging` stays 0 for its whole run (measured live 2026-08-16) and
  // a SECOND triage worker gets spawned onto the same lane (msg:iklnqunxdvxgmgrbq7bx: "I see green
  // and gray agents both triage"). An OBSERVED live agent must hold the lane even when the
  // count-based read sees nothing.
  it('holds the triage lane from a REAL liveness reading even when triaging/unprocessed are both 0', () => {
    const live = [
      { type: 'progress-guide:guide-triage-worker', description: '', startedAt: null, pid: null },
    ];
    expect(heldLanes(done, live)).toEqual(['triage']);
  });

  it('holds the task lane from a REAL liveness reading even when active is 0', () => {
    const live = [
      { type: 'progress-guide:guide-worker', description: '', startedAt: null, pid: null },
    ];
    expect(heldLanes(done, live)).toEqual(['task']);
  });
});

// AN ORPHANED CHECKOUT IS NOT LIVE WORK. `heldLanes` above is the tracker's CHECKOUT, and a
// checkout outlives the worker that took it: on 2026-08-29 the tracker sat at triaging:1 with no
// triage worker anywhere (a diagnostic probe run against the real engine checked a pending user
// message out to a triage run that never existed) and at active:1 with no task worker (a run that
// went away without releasing its task). Both read as somebody working, and nothing in the system
// could tell them apart from live work or hand them back. These pin the distinction itself.
describe('abandonedLanes (a checkout with nobody on it)', () => {
  const liveTriage = [
    { type: 'progress-guide:guide-triage-worker', description: '', startedAt: null, pid: null },
  ];
  const liveTask = [
    { type: 'progress-guide:guide-worker', description: '', startedAt: null, pid: null },
  ];

  // The reported state, both halves: checked out, probed, nobody there.
  it('recognises a triage checkout with no triage agent alive anywhere', () => {
    expect(abandonedLanes({ ...done, unprocessed: 1, triaging: 1 }, [])).toEqual(['triage']);
  });

  it('recognises an in-progress task with no task agent alive anywhere', () => {
    expect(abandonedLanes({ ...done, open: 1, active: 1 }, [])).toEqual(['task']);
  });

  it('recognises both at once — the exact pair the tracker was sitting on', () => {
    expect(
      abandonedLanes({ ...done, open: 1, active: 1, unprocessed: 1, triaging: 1 }, []),
    ).toEqual(['triage', 'task']);
  });

  // The half that must never regress: a live worker's checkout is its own, and releasing it would
  // put a second worker on the unit it is holding.
  it('leaves a checkout alone while an agent for that lane is observed alive', () => {
    expect(abandonedLanes({ ...done, unprocessed: 1, triaging: 1 }, liveTriage)).toEqual([]);
    expect(abandonedLanes({ ...done, open: 1, active: 1 }, liveTask)).toEqual([]);
  });

  // A probe that found only the OTHER lane still probed this one.
  it('orphans the triage checkout when only a task worker is alive', () => {
    expect(
      abandonedLanes({ ...done, open: 1, active: 1, unprocessed: 1, triaging: 1 }, liveTask),
    ).toEqual(['triage']);
  });

  // "Could not look" is not "looked and found nobody" — the one direction that must stay tolerant,
  // or a harness that cannot probe releases every lane out from under a running worker.
  it('orphans nothing when the harness never probed', () => {
    expect(
      abandonedLanes({ ...done, open: 1, active: 1, unprocessed: 1, triaging: 1 }, undefined),
    ).toEqual([]);
  });

  it('orphans nothing when no lane is checked out in the first place', () => {
    expect(abandonedLanes({ ...done, unprocessed: 2 }, [])).toEqual([]);
  });
});

describe('the start grace window (task joe15rx2fm9kpbua2fu5 — double-dispatch onto one task)', () => {
  // The REPORTED failure, reproduced as counts: a worker rendered the start page moments ago, so
  // the task is in_progress, and the probe ran before the worker's liveness sentinel existed. Left
  // to the liveness rule alone the lane reads as orphaned and the parent dispatches a second worker
  // onto the task the first is mid-way through — which is how two lanes came to run the same repro
  // script and strand five surreal processes nobody reaped.
  it('refuses to orphan a task lane whose run started seconds ago', () => {
    expect(abandonedLanes({ ...done, open: 1, active: 1, activeStartedSecondsAgo: 4 }, [])).toEqual(
      [],
    );
  });

  // The same counts without the grace: the lane is released, a spawn follows. Dead-implementation
  // sensitive — deleting the grace check makes the test above equal this one.
  it('still orphans a task lane whose run started long ago', () => {
    expect(
      abandonedLanes({ ...done, open: 1, active: 1, activeStartedSecondsAgo: 3600 }, []),
    ).toEqual(['task']);
  });

  it('grants no grace when the tracker reported no age at all', () => {
    expect(abandonedLanes({ ...done, open: 1, active: 1 }, [])).toEqual(['task']);
  });

  // The window is the TASK lane's. `triaging` carries no run identity and `counts` reports no age
  // for it, so a fresh task must not quietly shield a triage checkout sitting beside it.
  it('does not extend the window to a triage checkout', () => {
    expect(
      abandonedLanes(
        { ...done, open: 1, active: 1, unprocessed: 1, triaging: 1, activeStartedSecondsAgo: 4 },
        [],
      ),
    ).toEqual(['triage']);
  });

  it('is a window, so the boundary belongs to the side that releases', () => {
    expect(withinStartGrace({ ...done, activeStartedSecondsAgo: 0 }, 'task')).toBe(true);
    expect(
      withinStartGrace({ ...done, activeStartedSecondsAgo: TASK_START_GRACE_SECONDS - 1 }, 'task'),
    ).toBe(true);
    expect(
      withinStartGrace({ ...done, activeStartedSecondsAgo: TASK_START_GRACE_SECONDS }, 'task'),
    ).toBe(false);
  });

  // A live worker already holds its lane through `heldLanes`; the grace must not be the only thing
  // standing between it and a second spawn, and must not survive as a hold once it expires.
  it('leaves the observed-live path untouched', () => {
    const liveTask = [
      { type: 'progress-guide:guide-worker', description: '', startedAt: null, pid: null },
    ];
    expect(
      abandonedLanes({ ...done, open: 1, active: 1, activeStartedSecondsAgo: 3600 }, liveTask),
    ).toEqual([]);
  });
});

describe('recordedLaneFromLive', () => {
  it('returns null when nothing is recorded running', () => {
    expect(recordedLaneFromLive(undefined)).toBeNull();
    expect(recordedLaneFromLive([])).toBeNull();
  });

  it('reads the triage lane from a live triage-worker entry', () => {
    expect(
      recordedLaneFromLive([
        { type: 'progress-guide:guide-triage-worker', description: '', startedAt: null, pid: null },
      ]),
    ).toBe('triage');
  });

  it('reads the task lane from a live guide-worker entry', () => {
    expect(
      recordedLaneFromLive([
        { type: 'progress-guide:guide-worker', description: '', startedAt: null, pid: null },
      ]),
    ).toBe('task');
  });
});

describe('assignLane — at most one agent in the triage lane, EVER', () => {
  // Dead-implementation sensitive pair (msg:iklnqunxdvxgmgrbq7bx): deleting the lane check would
  // make BOTH of these return the same answer regardless of what is recorded running.

  it('routes a second spawn to TASK when the triage lane is already recorded as running', () => {
    expect(assignLane('triage')).toBe('task');
  });

  it('routes a fresh spawn to TRIAGE when no lane is recorded as running', () => {
    expect(assignLane(null)).toBe('triage');
  });
});

describe('the parent gate never spawns into a lane a live worker holds', () => {
  const respawn = (counts: GuideCounts): string[] => {
    const r = onStop({
      counts,
      countsExit: 0,
      countsOutput: '',
      continues: 0,
      stepOut: 'STEP {"page":"start"}',
      channel,
      capability: CLAUDE_CAPABILITY,
      marker: '[marker]',
    });
    return r.action === 'block' ? (r.respawnRoles ?? []) : [];
  };

  it('drops the triage lane while a triage run holds the message', () => {
    expect(respawn({ ...done, unprocessed: 1, triaging: 1 })).toEqual([]);
  });

  it('still spawns triage for messages nobody has checked out', () => {
    expect(respawn({ ...done, unprocessed: 1 })).toEqual(['triage']);
  });

  it('drops only the held lane, never the other one', () => {
    expect(respawn({ ...done, open: 2, unprocessed: 1, triaging: 1 })).toEqual(['task']);
    expect(respawn({ ...done, open: 2, active: 1, unprocessed: 1 })).toEqual(['triage']);
  });
});

// The TRIAGE lane's stop-gate GLUE mirrors one-task-one-worker (`onSubagentStop`'s triage branch,
// `TRIAGE_ONE_ITEM_RULE`): a triage worker is never blocked back in over the message queue — not
// over other queued messages, and not over `counts.triaging` either, which is a TRACKER-WIDE tally
// of checkouts with no run identity on them (see `laneCounts`). This is the same check-then-watch,
// one-item, die contract the agent-facing DOCS (agents/guide-triage-worker.md,
// agents/guide-worker.md, README.md) already describe, and `hooks/nonstop.sh` /
// `hooks/subagent.sh` pick it up automatically — they only marshal this shared engine's decision,
// so no hook-script changes were needed to land it here.
describe('the triage lane returns one message at a time', () => {
  const triageStop = (counts: GuideCounts, stepOut = 'STEP {"page":"triage","role":"triage"}') =>
    onSubagentStop({
      counts,
      countsExit: 0,
      countsOutput: '',
      continues: 0,
      stepOut,
      channel,
      role: 'triage',
    });

  // TWO TRIAGE WORKERS, ONE TRACKER — the collision `counts.triaging` cannot see, and the reason
  // this gate no longer reads it. Worker A resolved the message it was spawned for; worker B is
  // mid-triage on the other one, so the TRACKER-WIDE tally still reads triaging:1 and the gate's
  // read-only probe renders B's message as a full work page. Measured on a throwaway tracker
  // (GUIDE_ENGINE=mem, 2026-09-05): two messages checked out, A's then processed -> counts
  // `unprocessed 1, triaging 1`, and the engine answered A's stop with `block`/`step` quoting B's
  // page verbatim. Field observation first (task 7q1es28ka9jykhukt4d4, 2026-09-04): the same
  // message re-served to a finished worker over two stops while a sibling advanced it two ACs and
  // a whole task body, then a third unrelated message after that.
  const SIBLING_PAGE = [
    'STEP {"page":"triage","message":"ms197gnfrw1l0gxwcf6m","role":"triage"}',
    '',
    '───── message begin (msg:ms197gnfrw1l0gxwcf6m) ─────',
    'MESSAGE B — checked out to worker B, mid-triage',
    '───── message end (msg:ms197gnfrw1l0gxwcf6m) ─────',
  ].join('\n');

  it('RELEASES a finished triage worker while another live worker holds the checked-out message', () => {
    const r = triageStop({ ...done, unprocessed: 1, triaging: 1 }, SIBLING_PAGE);
    expect(r).toEqual({ action: 'allow' });
    // …and the other worker's item is never printed to it as work.
    expect(JSON.stringify(r)).not.toContain('ms197gnfrw1l0gxwcf6m');
    expect(JSON.stringify(r)).not.toContain('WORKER TURN NOT COMPLETE');
  });

  // Same read, other cause: `triage_started_at` is never cleared, so a run that died leaves a
  // checkout behind forever. Every later triage worker used to be blocked onto that one message.
  it('is not held by a STALE checkout no live worker owns either', () => {
    expect(triageStop({ ...done, unprocessed: 2, triaging: 1 }, SIBLING_PAGE)).toEqual({
      action: 'allow',
    });
  });

  it('ALLOWS the return however many OTHER messages remain queued', () => {
    expect(triageStop({ ...done, unprocessed: 3, triaging: 0 })).toEqual({ action: 'allow' });
  });

  it('ALLOWS the return the moment its OWN lane is clear, however many open tasks remain', () => {
    expect(triageStop({ ...done, open: 7 }, 'Triage clear')).toEqual({ action: 'allow' });
  });

  // There is NO block left for the triage lane at all (task e8psvvpneuj8kpyyx6bx): the residency
  // hold that used to be the last one is gone, and a step block was never legal here — a page on
  // screen is the gate's pick, not this worker's unit. So the assertion is total: whatever the
  // queue and the task lane look like, this worker is ALLOWED to return.
  it('has no block left for the triage lane — not a page to work, and not a wait', () => {
    const r = onSubagentStop({
      counts: { ...done, unprocessed: 3, triaging: 1, active: 1 },
      countsExit: 0,
      countsOutput: '',
      continues: 0,
      stepOut: SIBLING_PAGE,
      channel,
      role: 'triage',
    });
    expect(r).toEqual({ action: 'allow' });
  });

  it('never states it to a TASK worker — that lane returns after one task', () => {
    const r = onSubagentStop({
      counts: { ...done, open: 2, active: 1 },
      countsExit: 0,
      countsOutput: '',
      continues: 0,
      stepOut: 'STEP 7 …',
      channel,
      role: 'task',
    });
    expect(r.action === 'block' && r.message).toContain('"role":"task"');
    expect(r.action === 'block' && r.message.includes(TRIAGE_ONE_ITEM_RULE)).toBe(false);
  });

  // The docs describe the same check-then-die contract this gate now enforces —
  // asserted by ABSENCE of the retired drain-rule wording, so a doc that regresses back to
  // quoting it gets caught, same as presence would catch a doc that silently dropped a
  // still-current rule.
  const docText = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');

  it('no longer quotes the old drain rule verbatim in the triage agent doc or the README', () => {
    for (const rel of ['../agents/guide-triage-worker.md', '../README.md']) {
      const text = docText(rel);
      expect(text.includes('DRAINS the whole message queue')).toBe(false);
    }
  });

  it('describes the check-then-DIE contract in the triage agent doc and the README, with no wait in it', () => {
    for (const rel of ['../agents/guide-triage-worker.md', '../README.md']) {
      const text = docText(rel);
      // PRESENCE: an empty table ends the worker.
      expect(text.toLowerCase()).toContain('one item per wake');
    }
    // ABSENCE, in the doc a worker actually READS: the recipe one read and ran. A brief that
    // regresses to handing one out is the whole defect coming back, branch deleted or not. The
    // README is exempt — it is the changelog, and it names the removed constants to say they are
    // removed (and separately quotes `RESIDENT_WAIT_MAX_*` as the identifier oxfmt corrupted).
    const brief = docText('../agents/guide-triage-worker.md');
    expect(brief).not.toContain('--timeout-ms');
    expect(brief).not.toContain('RESIDENT_WAIT_MAX');
  });

  // Order and enrich-before-filing are untouched by the contract change — asserted by PRESENCE, in
  // the doc the triage worker actually reads.
  it('tells the triage worker to take the oldest message and to enrich before filing', () => {
    const text = docText('../agents/guide-triage-worker.md');
    expect(text).toContain('STRICTLY ONE MESSAGE, THE OLDEST ONE');
    expect(text).toContain('never fan out over other waiting messages');
    expect(text).toContain('ENRICH AN EXISTING TASK BEFORE FILING A NEW ONE');
    expect(text).toContain('A NEW task needs a stated reason why no existing task could carry it');
  });
});

describe('onSubagentAskAttempt', () => {
  it('always blocks: a worker must never ask the user directly, it parks instead', () => {
    const r = onSubagentAskAttempt({ channel });
    expect(r).toMatchObject({ action: 'block' });
    expect(r.message).toContain('park it as an embedded question');
    expect(r.message).toContain('return to the parent');
  });

  it('works for both capable runtimes', () => {
    for (const capability of [CLAUDE_CAPABILITY, OPENCODE_CAPABILITY] as Capability[]) {
      void capability;
      expect(onSubagentAskAttempt({ channel }).action).toBe('block');
    }
  });
});

// An obstacle an agent hits used to die in its final message. The user's directive (msg
// 4n6t20rkltnu7dx9ejtz, verbatim: "if any agnt - be that worker or triage, faces an issue, it must
// be logged as a task to work on") names BOTH lanes, so BOTH agent docs carry the rule — asserted
// by PRESENCE, in the section each worker reads on its way out. Measured cost of not having it:
// four obstacles were reported in prose this session and had to be filed retroactively by hand
// (playwright-cli dropping a negative wheel delta, playwright-cli eval dying at exit 137 on long
// arguments, guide-cli having no dx_notes edit affordance, unmeasured type errors in guide-cli).
describe('an obstacle is FILED as a task before the agent returns, in BOTH lanes', () => {
  const laneDoc = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
  const LANE_DOCS = ['../agents/guide-worker.md', '../agents/guide-triage-worker.md'] as const;

  for (const rel of LANE_DOCS) {
    it(`tells ${rel} to file the obstacle BEFORE returning`, () => {
      const text = laneDoc(rel);
      expect(text).toContain('FILE WHAT GOT IN YOUR WAY');
      expect(text).toContain('BEFORE you return');
    });

    it(`tells ${rel} that a final-message mention does not discharge it`, () => {
      const text = laneDoc(rel);
      expect(text).toContain('does NOT discharge it');
      expect(text).toContain('final message');
    });

    it(`tells ${rel} what counts as an obstacle, and to enrich before filing a duplicate`, () => {
      const text = laneDoc(rel);
      expect(text).toContain('tooling trap');
      expect(text).toContain('flaky infrastructure');
      expect(text).toContain('"page":"enrich"');
      expect(text).toContain('"page":"capture"');
    });
  }
});

// The scratchpad directory is SHARED by every worker in one session — the harness assigns it, this
// plugin does not hand it out — so a log a previous worker wrote is still on disk under the next
// worker's feet. Measured cost of not having the rule, task bhv855nlsz3zij0kvpus: `cd <wrong dir>
// && bunx nuxt prepare > scratchpad/prepare.log 2>&1; tail prepare.log` failed the `cd`, so
// `nuxt prepare` never ran, yet `tail` printed a healthy "Types generated in .nuxt" from an EARLIER
// worker's file at the same path — only a separately echoed exit=1 gave it away. Asserted by
// PRESENCE in BOTH lane docs; `bin/vp-test` is the in-repo pattern being pointed at.
describe('a redirect read back needs a UNIQUE path, in BOTH lanes', () => {
  const laneDoc = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
  const LANE_DOCS = ['../agents/guide-worker.md', '../agents/guide-triage-worker.md'] as const;

  for (const rel of LANE_DOCS) {
    it(`tells ${rel} to give every log it reads back a unique name`, () => {
      const text = laneDoc(rel);
      expect(text).toContain('Any redirect you will read back gets a UNIQUE path');
      expect(text).toContain('mktemp');
    });

    it(`tells ${rel} WHY a conventional name is invisible: a stale file answers with somebody else's success`, () => {
      const text = laneDoc(rel);
      expect(text).toContain('scratchpad is SHARED');
      expect(text).toContain('`prepare.log`');
      expect(text).toContain("SOMEBODY ELSE'S SUCCESS");
    });

    it(`tells ${rel} to chain with && so a failed cd cannot reach the read, and cites bin/vp-test`, () => {
      const text = laneDoc(rel);
      expect(text).toContain('Chain with `&&`, never `;`');
      expect(text).toContain('`bin/vp-test`');
    });
  }
});

// The commit protocol used to exist only in whatever prose an orchestrator happened to type into
// the spawn message: measured on task am4r41btr6x25dtxb1q4, `grep jj-commit` over `agents/`,
// `shared/`, `skills/`, `docs/`, `opencode/` and `packages/guide-cli/src` returned ZERO hits, so a
// worker spawned by an orchestrator who did not know the recipe committed by hand — and by hand
// this monorepo has three silent-drop shapes (per-package repos with an unversioned root, a
// fileset a path cannot match creating an EMPTY commit, and zsh not word-splitting `$PATHS`).
// Asserted by PRESENCE in the task-lane doc; the triage lane gets the PROHIBITION instead, because
// it files and never implements, and a background triage worker once committed the foreground task
// worker's half-written tree.
describe('the commit protocol lives in the doc the task worker reads, not in spawn prose', () => {
  const laneDoc = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');

  it('names bin/jj-commit and its absolute-path invocation', () => {
    const text = laneDoc('../agents/guide-worker.md');
    expect(text).toContain('bin/jj-commit');
    expect(text).toContain(
      '/Users/dmitriibaranov/Projects/private/plugins/progress-guide/bin/jj-commit',
    );
  });

  it('names the per-package-repo rule and that the monorepo root is in no repo', () => {
    const text = laneDoc('../agents/guide-worker.md');
    expect(text).toContain('REPOS ARE PER-PACKAGE');
    expect(text).toContain('is in NO repo');
    expect(text).toContain('jj root');
  });

  it('names the unquoted-path-list trap and the xargs form that works', () => {
    const text = laneDoc('../agents/guide-worker.md');
    expect(text).toContain('ONE ARGUMENT, MANY PATHS');
    expect(text).toContain('does NOT word-split an unquoted parameter expansion');
    expect(text).toContain('xargs jj-commit -m "$MSG" < paths.txt');
  });

  it('tells the task worker how to judge the result, never by a piped exit status', () => {
    const text = laneDoc('../agents/guide-worker.md');
    expect(text).toContain('verified — all N path(s) landed');
    expect(text).toContain('exit 65');
  });

  it('forbids the triage lane from committing at all, and says whose tree it would take', () => {
    const text = laneDoc('../agents/guide-triage-worker.md');
    expect(text).toContain('NEVER commit');
    expect(text).toContain('never what you did not write');
    expect(text).toContain('half-written tree');
  });
});

// The tracker lives in TWO trees — `packages/guide-cli` + `plugins/progress-guide` (what every
// hook, every `step` call and the `~/.local/bin/guide` shim actually exec) and the vendored copy
// under `vscode-ext/progress-harness/src/{tracker,agents,engine}` (built separately into
// `dist/guide-cli.cjs`). The user's ruling on question q7obqk8 is BOTH in parallel: a change that
// applies to both places lands in both, and a harness-only fix is NOT done work. Measured cost of
// the rule living only in spawn prose (task 6hbnlaush4oqseke1tqu): FIVE tasks landed verified,
// green, tsc-clean fixes in the vendored copy that the running CLI never loads — `covered_by` on
// the triage page and `message.verdict_by` among them — so the behaviour each set out to fix is
// still reproducible against the real tracker. Asserted by PRESENCE in the task-lane doc, which is
// the file Claude Code loads as the worker's own system prompt.
describe('the both-trees landing rule lives in the doc the task worker reads', () => {
  const laneDoc = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');

  it('names both trees and says neither is frozen', () => {
    const text = laneDoc('../agents/guide-worker.md');
    expect(text).toContain('packages/guide-cli');
    expect(text).toContain('vscode-ext/progress-harness');
    expect(text).toContain('Neither is frozen');
  });

  it('says a change applying to both places lands in BOTH', () => {
    const text = laneDoc('../agents/guide-worker.md');
    expect(text).toContain('LANDS IN BOTH');
  });

  it('says a harness-only fix is not done work, and why: the running CLI never loads it', () => {
    const text = laneDoc('../agents/guide-worker.md');
    expect(text).toContain('harness-only fix is NOT done work');
    expect(text).toContain('Nothing on that path ever loads the harness');
  });

  it('says what to do when the harness has no counterpart', () => {
    const text = laneDoc('../agents/guide-worker.md');
    expect(text).toContain('NO counterpart in the harness');
    expect(text).toContain('do not invent a counterpart');
  });

  it('warns the vendored copy is a drifted fork, so neither side is a superset', () => {
    const text = laneDoc('../agents/guide-worker.md');
    expect(text).toContain('DRIFTED FORK');
    expect(text).toContain('Neither side is a superset');
  });
});

// The POSITIVE liveness claim, which is the one that silences the RESUME PATH — so it is allowlisted
// rather than read off `laneOfAgentType`'s "not triage, therefore task". Under that rule any
// subagent at all (an `Explore` fan-out, a code reviewer) would vouch for the task lane, and a task
// whose worker really did die would then have nothing left to recover it.
describe('taskWorkerLive', () => {
  const live = (type: string) => [{ type, description: '', startedAt: null, pid: 1 }];

  it('is true for the task worker under both spellings it spawns as', () => {
    expect(taskWorkerLive(live('progress-guide:guide-worker'))).toBe(true);
    expect(taskWorkerLive(live('guide-worker'))).toBe(true);
  });

  it('is false for the triage worker, whose type CONTAINS guide-worker', () => {
    expect(taskWorkerLive(live('progress-guide:guide-triage-worker'))).toBe(false);
    expect(taskWorkerLive(live('guide-triage-worker'))).toBe(false);
  });

  it('is false for any subagent that is not a worker', () => {
    for (const type of ['Explore', 'general-purpose', 'superpowers:code-reviewer', 'Plan']) {
      expect(taskWorkerLive(live(type))).toBe(false);
    }
  });

  it('is false for a probe that looked and found nothing, undefined for one that could not look', () => {
    expect(taskWorkerLive([])).toBe(false);
    expect(taskWorkerLive(undefined)).toBeUndefined();
  });

  it('finds the worker among other live agents', () => {
    expect(taskWorkerLive([...live('Explore'), ...live('progress-guide:guide-worker')])).toBe(true);
  });
});

describe('the graceful stop and the two lanes', () => {
  const stopped: GuideCounts = { ...openWork, unprocessed: 2, stopRequested: true };

  it('refuses to delegate at all — no lane worker is spawned', () => {
    expect(chooseWorkMode({ capability: CLAUDE_CAPABILITY, counts: stopped })).toBe('inline');
    expect(chooseWorkers({ capability: CLAUDE_CAPABILITY, counts: stopped })).toEqual([]);
    // Both lanes, not just the one with the bigger pool: unprocessed messages would normally put
    // triage on the list next to task.
    expect(
      chooseWorkers({
        capability: CLAUDE_CAPABILITY,
        counts: { ...stopped, stopRequested: false },
      }),
    ).toEqual(['triage', 'task']);
  });

  it('does NOT cut a running worker loose mid-unit', () => {
    // AC2, and the reason the flag is read here and nowhere else: a worker released while it still
    // holds a checked-out task leaves exactly the abandoned checkout a graceful stop exists to
    // avoid. The in-flight unit finishes on its own gate, and the stop only bites at the next spawn.
    const r = onSubagentStop({
      counts: stopped,
      countsExit: 0,
      countsOutput: '',
      continues: 0,
      stepOut: 'STEP 7 …',
      channel,
    });
    expect(r).toMatchObject({ action: 'block', reason: 'step' });
  });
});
