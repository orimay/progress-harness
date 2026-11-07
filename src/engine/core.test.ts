import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentWait, LiveAgent } from './liveness.ts';
import { CLAUDE_CAPABILITY, UNKNOWN_CAPABILITY } from './capability.ts';
import { runCliOperation } from './cli.ts';
import {
  decideFailClosed,
  decideGate,
  type GuideCounts,
  isActionable,
  normalizeCounts,
  type WorkerRole,
} from './core.ts';
import { accrueTokens, emptyFoldWindow, foldSize, shouldFold, type StepTokens } from './core.ts';
import { onAskGuard, onEditGuard, onStop, routeTaskChange } from './engine.ts';
import {
  agentStatusLine,
  injectedContext,
  messageCapturedBlock,
  questionAskBlock,
  taskChangedBlock,
  workerAskGuardBlock,
  workerDelegateContext,
  workerFoldContext,
  workerParentStepBlock,
} from './messages.ts';
import { useTestTimeout } from './test-timeout.ts';

// bun reads no config that carries a timeout — `vite.config.ts` is the test runner's and this suite is
// not run by the test runner — so the file sets its own. See shared/test-timeout.ts.
useTestTimeout();

const done: GuideCounts = {
  open: 0,
  active: 0,
  blocked: 0,
  questions: 0,
  feedback: 0,
  unprocessed: 0,
};
const channel = { guideCmd: 'node /opt/guide/cli.js', askTool: 'AskUserQuestion' };

describe('isActionable', () => {
  it('is false when every field is zero', () => {
    expect(isActionable(done)).toBe(false);
  });
  it('is true when any of open/active/unprocessed is non-zero', () => {
    expect(isActionable({ ...done, open: 1 })).toBe(true);
    expect(isActionable({ ...done, active: 1 })).toBe(true);
    expect(isActionable({ ...done, unprocessed: 1 })).toBe(true);
  });
  it('ignores questions/feedback/blocked for actionability', () => {
    expect(isActionable({ ...done, questions: 3 })).toBe(false);
    expect(isActionable({ ...done, feedback: 3 })).toBe(false);
    expect(isActionable({ ...done, blocked: 3 })).toBe(false);
  });

  // guide-cli's `counts()` derives `blocked` from EFFECTIVE state (a parent with any non-terminal
  // child, or a non-empty blocked_by) and buckets an unanswered-question task under `parked`
  // (never `open`/`active`) — see db/tasks.ts's `effectiveState` /
  // `EFFECTIVE_COUNT_KEY`. `isActionable` must not re-count either bucket, or a board where every
  // remaining task is children-blocked or question-parked would still read as actionable and the
  // ask-guard below would never unlock — the exact incident this task was filed to close.
  it('ignores parked (question-parked, effective-state) for actionability too', () => {
    expect(isActionable({ ...done, parked: 8 })).toBe(false);
  });

  it('is false once every remaining task is children-blocked or question-parked, even with a large board', () => {
    // The live fixture from the incident: open/active both effectively zero (everything
    // dispatchable has already drained into `blocked` or `parked`).
    expect(
      isActionable({
        open: 0,
        active: 0,
        blocked: 2,
        questions: 13,
        feedback: 1,
        parked: 8,
        unprocessed: 0,
      }),
    ).toBe(false);
  });
});

describe('decideGate', () => {
  it('forces a step while actionable work is open', () => {
    expect(decideGate({ counts: { ...done, open: 2 }, continues: 0, stepOut: '' })).toEqual({
      action: 'step',
      nextContinues: 1,
    });
  });

  it('releases visibly after MAX_CONTINUES stagnant stops', () => {
    expect(decideGate({ counts: { ...done, active: 1 }, continues: 10, stepOut: '' })).toEqual({
      action: 'release',
      reason: 'stagnant',
    });
  });

  it('continues for a fulfillment page when nothing is actionable', () => {
    expect(
      decideGate({
        counts: done,
        continues: 0,
        stepOut: 'STEP {"page":"fulfillment","message":"abc"}',
      }),
    ).toEqual({ action: 'fulfillment', nextContinues: 1 });
  });

  // Regression (observed live: 11+ identical repeats in one session): the triage lane's own
  // genuinely-clear message says "nothing awaiting fulfillment" — a loose /fulfillment/i substring
  // test matched that negation and told a drained triage worker forever that a fulfillment page
  // was pending. Only the router's actual page marker may trigger the fulfillment branch.
  it('is DONE, not fulfillment, when the clear message merely mentions the word "fulfillment"', () => {
    expect(
      decideGate({
        counts: done,
        continues: 0,
        stepOut:
          'STEP {"page":"triage","role":"triage"}\n\nTriage clear — no unprocessed messages, nothing awaiting fulfillment.\nTask work belongs to the task worker; this lane is done until a message lands.',
      }),
    ).toEqual({ action: 'done' });
  });

  it('forces the ask once actionable work is drained, one block per question cycle', () => {
    expect(decideGate({ counts: { ...done, questions: 2 }, continues: 0, stepOut: '' })).toEqual({
      action: 'questions',
      nextContinues: 1,
    });
    expect(decideGate({ counts: { ...done, feedback: 1 }, continues: 0, stepOut: '' })).toEqual({
      action: 'questions',
      nextContinues: 1,
    });
  });

  it('keeps forcing the ask in ask-mode even when reopened answers make work actionable', () => {
    expect(
      decideGate({
        counts: { ...done, open: 2, questions: 3 },
        continues: 0,
        stepOut: '',
        askMode: true,
      }),
    ).toEqual({ action: 'questions', nextContinues: 1 });
  });

  it('bounds an unresponsive ask-mode with the stagnant valve', () => {
    expect(decideGate({ counts: { ...done, questions: 1 }, continues: 10, stepOut: '' })).toEqual({
      action: 'release',
      reason: 'stagnant',
    });
    expect(
      decideGate({ counts: { ...done, questions: 1 }, continues: 10, stepOut: '', askMode: true }),
    ).toEqual({ action: 'release', reason: 'stagnant' });
  });

  it('allows the stop when the tracker is fully idle', () => {
    expect(decideGate({ counts: done, continues: 0, stepOut: 'Nothing to do' })).toEqual({
      action: 'done',
    });
  });

  it('honours a custom ceiling', () => {
    expect(
      decideGate({ counts: { ...done, open: 1 }, continues: 2, maxContinues: 2, stepOut: '' }),
    ).toEqual({ action: 'release', reason: 'stagnant' });
    expect(
      decideGate({ counts: { ...done, open: 1 }, continues: 1, maxContinues: 2, stepOut: '' }),
    ).toEqual({ action: 'step', nextContinues: 2 });
  });

  it('prefers step over questions when both apply', () => {
    expect(
      decideGate({ counts: { ...done, open: 1, questions: 5 }, continues: 0, stepOut: '' }),
    ).toEqual({ action: 'step', nextContinues: 1 });
  });
});

describe('decideFailClosed', () => {
  it('keeps forcing continuations below the hard ceiling', () => {
    expect(decideFailClosed({ continues: 0 })).toEqual({ action: 'step', nextContinues: 1 });
    expect(decideFailClosed({ continues: 24 })).toEqual({ action: 'step', nextContinues: 25 });
  });

  it('releases at the hard ceiling instead of looping forever', () => {
    expect(decideFailClosed({ continues: 25 })).toEqual({
      action: 'release',
      reason: 'hard-ceiling',
    });
    expect(decideFailClosed({ continues: 99 })).toEqual({
      action: 'release',
      reason: 'hard-ceiling',
    });
  });
});

describe('fold decision', () => {
  const step = (over: Partial<StepTokens> = {}): StepTokens => ({
    input: 3_000,
    output: 400,
    cache: { read: 10_000, write: 2_000 },
    ...over,
  });

  it('accrues turns and token totals per step-finish', () => {
    const w = accrueTokens(accrueTokens(emptyFoldWindow(), step()), step());
    expect(w.turns).toBe(2);
    expect(w.input).toBe(6_000);
    expect(w.output).toBe(800);
    expect(w.cacheRead).toBe(20_000);
    expect(w.cacheWrite).toBe(4_000);
  });

  it('clamps missing or non-finite token fields to 0 so totals stay honest', () => {
    const w = accrueTokens(
      emptyFoldWindow(),
      step({ input: Number.NaN, cache: { read: undefined as unknown as number, write: -5 } }),
    );
    expect(w.turns).toBe(1);
    expect(w.input).toBe(0);
    expect(w.cacheRead).toBe(0);
    expect(w.cacheWrite).toBe(0);
  });

  it('measures the fold as what a fold would replace: input + cache read', () => {
    const w = accrueTokens(
      emptyFoldWindow(),
      step({ input: 5_000, cache: { read: 20_000, write: 0 } }),
    );
    expect(foldSize(w)).toBe(25_000);
  });

  it('does not fold a one-turn exchange however large — summarize costs its equal', () => {
    const oneBig = accrueTokens(
      emptyFoldWindow(),
      step({ input: 200_000, cache: { read: 100_000, write: 0 } }),
    );
    expect(shouldFold(oneBig)).toBe(false);
  });

  it('folds once the window crosses the threshold with at least two turns', () => {
    const aa = accrueTokens(
      accrueTokens(
        emptyFoldWindow(),
        step({ input: 6_000, cache: { read: 16_000, write: 1_000 } }),
      ),
      step({ input: 6_000, cache: { read: 16_000, write: 1_000 } }),
    );
    expect(shouldFold(aa)).toBe(true);
  });

  it('does not fold below the threshold', () => {
    const light = accrueTokens(
      accrueTokens(emptyFoldWindow(), step({ input: 10, cache: { read: 20, write: 0 } })),
      step({ input: 10, cache: { read: 20, write: 0 } }),
    );
    expect(shouldFold(light)).toBe(false);
  });

  it('honours an explicit threshold and minTurns', () => {
    const w = accrueTokens(accrueTokens(emptyFoldWindow(), step()), step());
    expect(shouldFold(w, { threshold: 100_000 })).toBe(false);
    expect(shouldFold(w, { minTurns: 5 })).toBe(false);
  });
});

describe('onStop', () => {
  const stop = (
    counts: GuideCounts | null,
    continues: number,
    stepOut = '',
    countsExit = 0,
    countsOutput = '',
  ) => onStop({ counts, countsExit, countsOutput, continues, stepOut, channel });

  it('blocks on open work with the next-step message', () => {
    const r = stop({ ...done, open: 1 }, 0, 'STEP 7 …');
    expect(r.action).toBe('block');
    expect(r).toMatchObject({ reason: 'step', nextContinues: 1 });
    expect(r.action === 'block' && r.message).toContain('SESSION NOT COMPLETE — work this now');
    expect(r.action === 'block' && r.message).toContain('"page":"question"');
  });

  it('blocks on fulfillment when nothing else remains', () => {
    const r = stop(done, 0, 'STEP {"page":"fulfillment","message":"abc"}');
    expect(r).toMatchObject({ action: 'block', reason: 'fulfillment' });
  });

  it('blocks and forces the ask when only questions remain, staying in ask-mode', () => {
    const r = stop({ ...done, questions: 2 }, 0);
    expect(r).toMatchObject({
      action: 'block',
      reason: 'questions',
      nextContinues: 1,
      askMode: true,
    });
    expect(r.action === 'block' && r.message).toContain('await USER');
    expect(r.action === 'block' && r.message).toContain('AskUserQuestion');
    expect(r.action === 'block' && r.message).toContain('Do NOT stop while questions remain');
    expect(r.action === 'block' && r.message).toContain('"page":"answer"');
    expect(r.action === 'block' && r.message).toContain(
      'answerable by someone who has never worked on this project',
    );
  });

  it('enters ask-mode from the exit sequence, and exits it once questions are gone', () => {
    expect(stop({ ...done, feedback: 1 }, 0)).toMatchObject({
      action: 'block',
      reason: 'questions',
      askMode: true,
    });
    expect(stop(done, 0)).toMatchObject({ action: 'allow', askMode: false });
  });

  it('releases for stagnant blocked stops, visibly', () => {
    const r = stop({ ...done, open: 1 }, 10);
    expect(r).toMatchObject({ action: 'release', reason: 'stagnant' });
  });

  it('allows the stop when everything is idle', () => {
    expect(stop(done, 0, 'Nothing to do')).toMatchObject({ action: 'allow', askMode: false });
  });

  it('fails closed on broken counts: blocks below the ceiling, releases at it', () => {
    const below = stop(null, 12, '', 3, 'boom');
    expect(below).toMatchObject({ action: 'block', reason: 'counts-error', nextContinues: 13 });
    expect(below.action === 'block' && below.message).toContain('cannot verify open work');

    const at = stop(null, 25, '', 3, 'boom');
    expect(at).toMatchObject({ action: 'release', reason: 'hard-ceiling' });
  });

  it('treats unparseable counts output as fail-closed', () => {
    const r = stop(null, 0, '', 0, 'not json');
    expect(r).toMatchObject({ action: 'block', reason: 'unparseable' });
  });

  it('spawns a fresh guide-worker in worker mode instead of running steps inline', () => {
    const r = onStop({
      counts: { ...done, open: 2 },
      countsExit: 0,
      countsOutput: '',
      continues: 0,
      stepOut: 'STEP 9 …',
      channel,
      capability: CLAUDE_CAPABILITY,
      subagentsEnabled: true,
      marker: '[marker]',
    });
    expect(r).toMatchObject({ action: 'block', reason: 'step', nextContinues: 1 });
    expect(r.action === 'block' && r.message).toContain('guide-worker');
    expect(r.action === 'block' && r.message).toContain('Spawn FRESH');
    expect(r.action === 'block' && r.message).toContain('exact first line: [marker]');
    expect(r.action === 'block' && r.message).not.toContain('run via Bash');
  });

  it('keeps the inline step block when delegation is disabled, even on a subagent-capable runtime', () => {
    const r = onStop({
      counts: { ...done, open: 2 },
      countsExit: 0,
      countsOutput: '',
      continues: 0,
      stepOut: 'STEP 9 …',
      channel,
      capability: CLAUDE_CAPABILITY,
      subagentsEnabled: false,
    });
    expect(r).toMatchObject({ action: 'block', reason: 'step' });
    expect(r.action === 'block' && r.message).toContain('SESSION NOT COMPLETE — work this now');
    expect(r.action === 'block' && r.message).toContain('run via Bash');
  });

  it('keeps the inline step block on a runtime that cannot deal with subagents', () => {
    const r = onStop({
      counts: { ...done, active: 1 },
      countsExit: 0,
      countsOutput: '',
      continues: 0,
      stepOut: '',
      channel,
      capability: UNKNOWN_CAPABILITY,
      subagentsEnabled: true,
    });
    expect(r).toMatchObject({ action: 'block', reason: 'step' });
    expect(r.action === 'block' && r.message).toContain('SESSION NOT COMPLETE');
    expect(r.action === 'block' && r.message).not.toContain('guide-worker');
  });

  it('flags respawnWorker on the worker-mode re-spawn block so the harness resets its budget', () => {
    const r = onStop({
      counts: { ...done, open: 2 },
      countsExit: 0,
      countsOutput: '',
      continues: 0,
      stepOut: 'STEP 9 …',
      channel,
      capability: CLAUDE_CAPABILITY,
      subagentsEnabled: true,
      marker: '[marker]',
    });
    expect(r).toMatchObject({ action: 'block', reason: 'step', respawnWorker: true });
  });

  it('releases visibly when the re-spawned worker STILL made no progress (no re-spawn loop)', () => {
    const r = onStop({
      counts: { ...done, open: 2 },
      countsExit: 0,
      countsOutput: '',
      continues: 1,
      stepOut: 'STEP 9 …',
      channel,
      capability: CLAUDE_CAPABILITY,
      subagentsEnabled: true,
      marker: '[marker]',
    });
    expect(r).toMatchObject({ action: 'release', reason: 'worker-stagnant', askMode: false });
    expect(r.action === 'release' && r.message).toContain('guide-worker');
    expect(r.action === 'release' && r.message).toContain('no tracker progress');
    expect(r.action === 'release' && r.message).not.toContain('Re-spawn');
  });

  it('does NOT release while the freshly spawned worker has not RETURNED yet', () => {
    // The parent's counter is spent on the stop that INSTRUCTED the spawn, so the very next stop
    // (parent turn ended while the background worker was still starting, tracker untouched yet)
    // was indistinguishable from "the replacement returned with nothing" — and released the
    // session one turn after every hand-off, which is the halt that made the next task wait for
    // user input. A worker that never returned cannot have "returned with no progress".
    const r = onStop({
      counts: { ...done, open: 2 },
      countsExit: 0,
      countsOutput: '',
      continues: 1,
      stepOut: 'STEP 9 …',
      channel,
      capability: CLAUDE_CAPABILITY,
      subagentsEnabled: true,
      marker: '[marker]',
      workerReturned: false,
    });
    expect(r).toMatchObject({ action: 'block', reason: 'step' });
    expect(r.action === 'block' && r.message).toContain('guide-worker');
  });

  it('still releases once a worker HAS returned with the tracker unmoved', () => {
    const r = onStop({
      counts: { ...done, open: 2 },
      countsExit: 0,
      countsOutput: '',
      continues: 1,
      stepOut: 'STEP 9 …',
      channel,
      capability: CLAUDE_CAPABILITY,
      subagentsEnabled: true,
      marker: '[marker]',
      workerReturned: true,
    });
    expect(r).toMatchObject({ action: 'release', reason: 'worker-stagnant' });
  });

  it('releases (held-elsewhere), not stagnant, while a VOUCHED-FOR task worker holds the task and nothing else needs spawning', () => {
    // A foreground spawn of THIS session's own worker has already returned by the time Stop
    // fires, so a held task lane with nothing left to spawn — and a record vouching for the
    // holder — can only be a peer session genuinely still working it. Release clean; a real
    // signal (a new message, or a task-notification from a worker this session actually
    // spawned) resumes it.
    const r = onStop({
      counts: { ...done, open: 2, active: 1 },
      countsExit: 0,
      countsOutput: '',
      continues: 1,
      stepOut: 'STEP 9 … tsk123',
      channel,
      capability: CLAUDE_CAPABILITY,
      subagentsEnabled: true,
      marker: '[marker]',
      waitingOn: [
        {
          agent: 'progress-guide:guide-worker',
          task: 'tsk123',
          expiresAt: Math.floor(Date.now() / 1000) + 900,
        },
      ],
    });
    expect(r).toMatchObject({ action: 'release', reason: 'held-elsewhere' });
    expect(r.action === 'release' && r.message).toContain('held by worker outside this session');
  });

  it('still releases via held-elsewhere, not the generic stagnant ceiling, however high continues climbs', () => {
    // The generic stagnant ceiling must not be what fires here — that would misreport WHY the
    // session ended, and a fix to the stagnant valve's threshold should not change this path.
    const r = onStop({
      counts: { ...done, open: 2, active: 1 },
      countsExit: 0,
      countsOutput: '',
      continues: 10,
      stepOut: 'STEP 9 … tsk123',
      channel,
      capability: CLAUDE_CAPABILITY,
      subagentsEnabled: true,
      marker: '[marker]',
      waitingOn: [
        {
          agent: 'progress-guide:guide-worker',
          task: 'tsk123',
          expiresAt: Math.floor(Date.now() / 1000) + 900,
        },
      ],
    });
    expect(r).toMatchObject({ action: 'release', reason: 'held-elsewhere' });
  });

  it('resumes instead of releasing when NOBODY vouches for the holder — it is likely abandoned', () => {
    // No wait record at all: `active` is only the tracker's checkout, not a liveness reading, so
    // releasing here would abandon the task forever with no signal left to ever resume it.
    const r = onStop({
      counts: { ...done, open: 2, active: 1 },
      countsExit: 0,
      countsOutput: '',
      continues: 1,
      stepOut: 'STEP 9 …',
      channel,
      capability: CLAUDE_CAPABILITY,
      subagentsEnabled: true,
      marker: '[marker]',
    });
    expect(r.action).toBe('block');
    expect(r.action === 'block' && r.message).toContain('RESUME PATH');
    expect(r.action === 'block' && r.message).not.toContain('counts --json');
  });

  it('re-spawns the TRIAGE lane only while a task worker holds its task', () => {
    const r = onStop({
      counts: { ...done, open: 2, active: 1, unprocessed: 3 },
      countsExit: 0,
      countsOutput: '',
      continues: 0,
      stepOut: 'STEP 9 …',
      channel,
      capability: CLAUDE_CAPABILITY,
      subagentsEnabled: true,
      marker: '[marker]',
    });
    expect(r).toMatchObject({ action: 'block', respawnRoles: ['triage'], respawnWorker: true });
  });

  it('re-spawns BOTH lanes when nothing holds the task lane', () => {
    const r = onStop({
      counts: { ...done, open: 2, active: 0, unprocessed: 3 },
      countsExit: 0,
      countsOutput: '',
      continues: 0,
      stepOut: 'STEP 9 …',
      channel,
      capability: CLAUDE_CAPABILITY,
      subagentsEnabled: true,
      marker: '[marker]',
    });
    expect(r).toMatchObject({ action: 'block', respawnRoles: ['triage', 'task'] });
  });

  it('keeps the inline 10-block valve when delegation is disabled (continues=1 still blocks)', () => {
    const r = onStop({
      counts: { ...done, open: 2 },
      countsExit: 0,
      countsOutput: '',
      continues: 1,
      stepOut: 'STEP 9 …',
      channel,
      capability: CLAUDE_CAPABILITY,
      subagentsEnabled: false,
    });
    expect(r).toMatchObject({ action: 'block', reason: 'step' });
  });

  it('keeps the inline valve on a runtime without subagents (continues=1 still blocks)', () => {
    const r = onStop({
      counts: { ...done, active: 1 },
      countsExit: 0,
      countsOutput: '',
      continues: 1,
      stepOut: '',
      channel,
      capability: UNKNOWN_CAPABILITY,
      subagentsEnabled: true,
    });
    expect(r).toMatchObject({ action: 'block', reason: 'step' });
  });
});

describe('onAskGuard', () => {
  const guard = (
    counts: GuideCounts | null,
    countsExit = 0,
    countsOutput = '',
    askMode?: boolean,
  ) => onAskGuard({ counts, countsExit, countsOutput, channel, askMode });

  it('blocks while actionable work remains and teaches the park-as-question protocol', () => {
    const r = guard({ ...done, open: 2 });
    expect(r.action).toBe('block');
    expect(r.action === 'block' && r.message).toContain('park it as embedded question');
    expect(r.action === 'block' && r.message).toContain('"page":"question"');
    expect(r.action === 'block' && r.message).toContain('Write ask to stand alone');
    // What the block PROMISES has to match what the guard now does: parking is how the decision
    // is recorded, NOT a way to unlock this tool early.
    expect(r.action === 'block' && r.message).toContain('Parking does NOT unlock this tool');
    expect(r.action === 'block' && r.message).not.toContain('while ANY question awaits answer');
  });

  it('allows when only questions remain (asking is how they resolve)', () => {
    expect(guard({ ...done, questions: 1 })).toEqual({ action: 'allow' });
  });

  // Reversed by the user after this release fired mid-session over open work, verbatim: "progress
  // tool must only ask questions when no other work left (no open/in progress tasks)." The pools
  // it used to release on no longer enter the decision; they are ORDERED after the board, not
  // gated behind it forever — see the drained case below.
  it('denies even with 28 questions parked, while the board still has work', () => {
    expect(
      guard({ open: 49, active: 1, blocked: 0, questions: 28, feedback: 0, unprocessed: 6 }),
    ).toMatchObject({
      action: 'block',
    });
  });

  // The reported incident, verbatim: a main-session AskUserQuestion went through at exactly this
  // state. `open` was 2, and the 34 parked questions are what released it.
  it('denies the reported incident state (open 2, questions 34, feedback 3)', () => {
    expect(
      guard({ open: 2, active: 0, blocked: 0, questions: 34, feedback: 3, unprocessed: 0 }),
    ).toMatchObject({
      action: 'block',
    });
  });

  it('denies over a pending clarification the same way', () => {
    expect(
      guard({ open: 49, active: 1, blocked: 0, questions: 0, feedback: 2, unprocessed: 6 }),
    ).toMatchObject({
      action: 'block',
    });
  });

  // Reachability: the reversal orders questions after the work, it does not bury them. Drained
  // board -> every parked decision is askable at once. If this flipped, they would be
  // unanswerable forever.
  it('lets the whole parked batch through once the board is drained', () => {
    expect(guard({ ...done, questions: 28, feedback: 3 })).toEqual({ action: 'allow' });
  });

  // The exact incident this task closes: the parent needed to ask about ~48 open tasks, but every
  // one of them was either blocked by unfinished children or parked on an unrelated question —
  // nothing was actually actionable, yet the old literal-open-count check kept the guard shut.
  // `open`/`active` here are the tracker's EFFECTIVE tallies (children-blocked and question-parked
  // tasks already excluded, see counts()/effectiveState in db/tasks.ts),
  // so once both read zero the guard must unlock even with a non-trivial blocked/parked pool.
  it('unlocks once every remaining task is blocked-by-children or parked on a question', () => {
    expect(
      guard({
        open: 0,
        active: 0,
        blocked: 2,
        questions: 13,
        feedback: 1,
        parked: 8,
        unprocessed: 0,
      }),
    ).toEqual({ action: 'allow' });
  });

  it('unlocks that same drained-but-blocked board in worker mode too', () => {
    const r = onAskGuard({
      counts: {
        open: 0,
        active: 0,
        blocked: 2,
        questions: 13,
        feedback: 1,
        parked: 8,
        unprocessed: 0,
      },
      countsExit: 0,
      countsOutput: '',
      capability: CLAUDE_CAPABILITY,
      subagentsEnabled: true,
      channel,
    });
    expect(r).toEqual({ action: 'allow' });
  });

  it('denies in worker mode too, and says so with the worker renderer', () => {
    const r = onAskGuard({
      counts: { ...done, open: 49, active: 1, unprocessed: 6, questions: 28 },
      countsExit: 0,
      countsOutput: '',
      capability: CLAUDE_CAPABILITY,
      subagentsEnabled: true,
      channel,
    });
    expect(r.action).toBe('block');
    expect(r.action === 'block' && r.message).toContain('guide-worker');
  });

  // Mid-batch release, with reopened work AND a decision still parked: answering one question
  // reopens its task, and that must not shut the tool on the rest of the batch. This is the only
  // shape askMode releases now.
  it('allows the ask tool mid question-batch when a parked decision is still pending', () => {
    expect(guard({ ...done, open: 2, questions: 3 }, 0, '', true)).toEqual({ action: 'allow' });
  });

  // askMode with questions ALREADY at zero: the batch is OVER and the flag has simply not been
  // cleared (only the next real user message clears it). Every ask reaching here is one the agent
  // invented mid-session, which is the interruption the user objected to — "why do you ask
  // questions when we have tons of open tasks?" — so the stale flag is no longer a licence.
  it('denies a brand-new ad-hoc ask on a stale askMode flag with nothing parked', () => {
    const r = guard({ ...done, open: 2, questions: 0 }, 0, '', true);
    expect(r).toMatchObject({ action: 'block' });
    expect(r.action === 'block' && r.message).toContain(
      'check whether codebase already answers it',
    );
  });

  // The narrowing must not re-create the too-strict guard the askMode release was written for:
  // reachability comes from the DRAINED board, never from the flag. A stale flag on a drained
  // board still allows, so no parked decision is ever unreachable because of it.
  it('still allows on a drained board with a stale askMode flag', () => {
    expect(guard({ ...done, questions: 28 }, 0, '', true)).toEqual({ action: 'allow' });
  });

  // Both renderers carry the standing rule, because the block is the one surface the caller is
  // guaranteed to read at the moment it tries to ask.
  it('teaches check-the-codebase-first and asks-are-the-users-alone in the inline block', () => {
    const r = guard({ ...done, open: 2 });
    expect(r.action === 'block' && r.message).toContain(
      'check whether codebase already answers it',
    );
    expect(r.action === 'block' && r.message).toContain('only user can make');
    expect(r.action === 'block' && r.message).toContain('keep dispatching workers');
  });

  it('teaches the same rule in the worker block', () => {
    const r = onAskGuard({
      counts: { ...done, open: 2 },
      countsExit: 0,
      countsOutput: '',
      capability: CLAUDE_CAPABILITY,
      subagentsEnabled: true,
      channel,
    });
    expect(r.action === 'block' && r.message).toContain(
      'check whether codebase already answers it',
    );
    expect(r.action === 'block' && r.message).toContain('only user can make');
  });

  it('fails closed when the tracker is unreachable', () => {
    expect(guard(null, 4, 'err')).toMatchObject({ action: 'block' });
  });

  // The quieter half: the command SUCCEEDED but said something unparseable, so nothing looks
  // broken. A guard that cannot determine the counts is indistinguishable from one that decided
  // to allow, so it must deny and name the reason.
  it('fails closed when counts are unreadable despite a clean exit', () => {
    const r = guard(null, 0, 'SurrealDB failed to start within 5 seconds');
    expect(r.action).toBe('block');
    expect(r.action === 'block' && r.message).toContain('unparseable output');
    expect(r.action === 'block' && r.message).toContain('cannot verify open work');
  });

  it('emits the worker-aware block when this runtime delegates to a guide-worker', () => {
    const r = onAskGuard({
      counts: { ...done, open: 2 },
      countsExit: 0,
      countsOutput: '',
      capability: CLAUDE_CAPABILITY,
      subagentsEnabled: true,
      channel,
    });
    expect(r.action).toBe('block');
    expect(r.action === 'block' && r.message).toContain('guide-worker');
    expect(r.action === 'block' && r.message).toContain('Wait for running worker');
    expect(r.action === 'block' && r.message).toContain('one task per worker');
    expect(r.action === 'block' && r.message).toContain('spawn FRESH');
    expect(r.action === 'block' && r.message).toContain('does not unlock this guard');
    expect(r.action === 'block' && r.message).not.toContain('while ANY question awaits answer');
  });

  it('keeps the inline block when delegation is disabled, even on a subagent-capable runtime', () => {
    const r = onAskGuard({
      counts: { ...done, open: 2 },
      countsExit: 0,
      countsOutput: '',
      capability: CLAUDE_CAPABILITY,
      subagentsEnabled: false,
      channel,
    });
    expect(r.action).toBe('block');
    expect(r.action === 'block' && r.message).toContain('park it as embedded question');
    expect(r.action === 'block' && r.message).not.toContain('guide-worker');
  });
});

describe('onEditGuard', () => {
  const guard = (counts: GuideCounts | null, tool = 'Edit') =>
    onEditGuard({ counts, tool, channel });

  it('blocks a file edit while nothing is in progress and open work exists', () => {
    const r = guard({ ...done, open: 3 });
    expect(r.action).toBe('block');
    expect(r.action === 'block' && r.message).toContain('NO task in progress');
    expect(r.action === 'block' && r.message).toContain('"page":"start"');
    expect(r.action === 'block' && r.message).toContain('Edit');
  });

  it('allows the edit while a task IS in progress — that is the sanctioned state', () => {
    expect(guard({ ...done, open: 3, active: 1 })).toEqual({ action: 'allow' });
  });

  it('allows the edit when there is no open task to start', () => {
    expect(guard({ ...done })).toEqual({ action: 'allow' });
    expect(guard({ ...done, questions: 2, unprocessed: 5 })).toEqual({ action: 'allow' });
  });

  it('fails OPEN when the tracker is unreachable — a broken tracker must not freeze editing', () => {
    expect(guard(null)).toEqual({ action: 'allow' });
  });

  it('tells a delegating parent to spawn a worker instead of starting the task itself', () => {
    const r = onEditGuard({
      counts: { ...done, open: 3 },
      tool: 'Write',
      capability: CLAUDE_CAPABILITY,
      subagentsEnabled: true,
      channel,
    });
    expect(r.action).toBe('block');
    expect(r.action === 'block' && r.message).toContain('guide-worker');
    expect(r.action === 'block' && r.message).toContain('Write');
  });

  it('keeps the inline start instruction when delegation is disabled', () => {
    const r = onEditGuard({
      counts: { ...done, open: 3 },
      tool: 'Edit',
      capability: CLAUDE_CAPABILITY,
      subagentsEnabled: false,
      channel,
    });
    expect(r.action).toBe('block');
    expect(r.action === 'block' && r.message).toContain('"page":"start"');
    expect(r.action === 'block' && r.message).not.toContain('guide-worker');
  });

  // Trackers are per project (see `EditGuardInput.trackerRoot`); `trackerRoot` names the source.
  it('names which project the counts came from when trackerRoot is supplied', () => {
    const r = onEditGuard({
      counts: { ...done, open: 3 },
      tool: 'Edit',
      channel,
      trackerRoot: '/work/project',
    });
    expect(r.action).toBe('block');
    expect(r.action === 'block' && r.message).toContain(
      'These counts are from tracker at: /work/project',
    );
  });

  it('omits the tracker-source line when trackerRoot is absent (older counts payloads)', () => {
    const r = guard({ ...done, open: 3 });
    expect(r.action).toBe('block');
    expect(r.action === 'block' && r.message).not.toContain('tracker at');
  });

  describe('file outside the tracker that supplied the counts', () => {
    const base = mkdtempSync(join(tmpdir(), 'edit-guard-'));
    const outer = join(base, 'outer');
    const inner = join(outer, 'inner');
    const bare = join(base, 'bare');
    for (const d of [join(outer, '.guide'), join(inner, '.guide'), join(outer, 'src'), bare]) {
      mkdirSync(d, { recursive: true });
    }
    const edit = (filePath: string, trackerRoot = outer) =>
      onEditGuard({ counts: { ...done, open: 3 }, tool: 'Edit', channel, trackerRoot, filePath });

    it('blocks a file under the tracker root', () => {
      expect(edit(join(outer, 'src', 'a.ts')).action).toBe('block');
    });
    it('blocks a not-yet-existing file in a missing dir under the tracker root', () => {
      expect(edit(join(outer, 'new', 'deep', 'b.ts')).action).toBe('block');
    });
    it('allows a file in a folder with no tracker of its own', () => {
      expect(edit(join(bare, 'c.ts')).action).toBe('allow');
    });
    it('allows a file owned by a nested project with its own tracker', () => {
      expect(edit(join(inner, 'd.ts')).action).toBe('allow');
    });
    it('blocks a nested-project file when that nested tracker supplied the counts', () => {
      expect(edit(join(inner, 'd.ts'), inner).action).toBe('block');
    });
    it('a sibling whose name only prefixes the root is not under it', () => {
      mkdirSync(`${outer}-x`, { recursive: true });
      expect(edit(join(`${outer}-x`, 'e.ts')).action).toBe('allow');
    });
  });
});

describe('injectedContext', () => {
  it('includes capture/next/counts and the question-parking teaching', () => {
    const text = injectedContext({
      captured: 'cap',
      next: 'nxt',
      countsOut: '{"open":1}',
      askTool: 'AskUserQuestion',
    });
    expect(text).toContain('=== GUIDE');
    expect(text).toContain('Capture:\ncap');
    expect(text).toContain('Counts: {"open":1}');
    expect(text).toContain('"page":"question","task":"<task id>"');
    expect(text).toContain(
      '"page":"answer","task":"<id>","question":"<question id>","answer":"..."',
    );
    // The batch is one uninterrupted ask PHASE, but AskUserQuestion caps at 4 questions per
    // call — so the mechanics have to be stated or 'all in one batch' reads as one call.
    expect(text).toContain('back-to-back AskUserQuestion calls of at most 4 questions each');
    expect(text).toContain('until ZERO questions remain parked');
    expect(text).not.toContain('in one batch');
    expect(text).toContain('Write ask to stand alone');
  });

  it('falls back to placeholders when guide-cli output is missing', () => {
    const text = injectedContext({ askTool: 'AskUserQuestion' });
    expect(text).toContain('(capture-message unavailable)');
    expect(text).toContain('(guide-cli unavailable)');
  });
});

// The stop-hook block is what actually puts the parent in ask-mode, so it is the block that has
// to carry the drain MECHANICS: a parent read "Ask ALL in one batch", asked 4 (the tool's cap),
// and worked on those answers while 26 questions stayed parked.
describe('questionAskBlock', () => {
  it('instructs back-to-back capped calls until the parked queue is empty', () => {
    const text = questionAskBlock({
      guideCmd: 'node /opt/guide/cli.js',
      askTool: 'AskUserQuestion',
      counts: {
        open: 0,
        active: 0,
        blocked: 0,
        questions: 30,
        feedback: 0,
        unprocessed: 0,
      },
    });
    expect(text).toContain('30 question(s)');
    expect(text).toContain('back-to-back AskUserQuestion calls of at most 4 questions each');
    expect(text).toContain('until zero questions remain parked');
    expect(text).not.toContain('in one batch');
  });
});

describe('workerParentStepBlock', () => {
  // Foreground, one subagent per task: the user watches the worker while it works instead of
  // staring at a parent that has gone quiet behind a backgrounded run.
  it('tells the parent to re-spawn the worker in the foreground, and not to double up', () => {
    const text = workerParentStepBlock({
      guideCmd: 'node /opt/guide/cli.js',
      counts: { ...done, open: 3 },
      marker: '[marker]',
    });
    expect(text).toContain('Spawn it in FOREGROUND (run_in_background: false)');
    expect(text).toContain('ALREADY running');
  });

  it('tells the parent to spawn a FRESH worker for ONE task, not to hand it the pool', () => {
    const text = workerParentStepBlock({
      guideCmd: 'node /opt/guide/cli.js',
      counts: { ...done, open: 3 },
      marker: '[marker]',
    });
    expect(text).toContain('FRESH');
    expect(text).toContain('ONE task');
    expect(text).not.toContain('continue guide loop');
    expect(text).not.toContain('until no actionable work remains');
  });

  it('says a worker returning with work still open is NORMAL and to spawn the next one', () => {
    const text = workerParentStepBlock({
      guideCmd: 'node /opt/guide/cli.js',
      counts: { ...done, open: 3 },
      marker: '[marker]',
    });
    expect(text).toContain('NORMAL');
    expect(text).toContain('keep spawning fresh worker while open tasks remain');
  });

  it('keeps the stagnant valve pinned to genuine no-tracker-progress, not to a finished task', () => {
    const text = workerParentStepBlock({
      guideCmd: 'node /opt/guide/cli.js',
      counts: { ...done, open: 3 },
      marker: '[marker]',
    });
    expect(text).toContain('without tracker moving at all');
    expect(text).toContain('report blocker');
  });
});

describe('normalizeCounts', () => {
  it("reads guide-cli's unprocessed_messages key as unprocessed", () => {
    expect(
      normalizeCounts({
        open: 0,
        active: 0,
        blocked: 0,
        questions: 0,
        feedback: 0,
        unprocessed_messages: 2,
      }),
    ).toEqual({
      ...done,
      unprocessed: 2,
      triaging: 0,
      remaining: 0,
      parked: 0,
      stopRequested: false,
    });
  });

  it('makes raw guide-cli counts with only unprocessed messages actionable', () => {
    const raw = {
      open: 0,
      active: 0,
      blocked: 0,
      questions: 0,
      feedback: 0,
      unprocessed_messages: 1,
    };
    expect(isActionable(normalizeCounts(raw)!)).toBe(true);
  });

  it('leaves already-normalized counts unchanged', () => {
    // `triaging` is filled in even when the raw counts predate it (absent = that lane is free),
    // so every gate can read the triage lane's occupancy without an undefined check.
    expect(normalizeCounts({ ...done, unprocessed: 3 })).toEqual({
      ...done,
      unprocessed: 3,
      triaging: 0,
      remaining: 0,
      parked: 0,
      stopRequested: false,
    });
    expect(normalizeCounts({ ...done, unprocessed: 3, triaging: 1 })).toEqual({
      ...done,
      unprocessed: 3,
      triaging: 1,
      remaining: 0,
      parked: 0,
      stopRequested: false,
    });
  });

  it('reads remaining and parked from counts --json, absent means 0 (pre-06fdf1af build)', () => {
    expect(normalizeCounts({ ...done, remaining: 35, parked: 12 })).toEqual({
      ...done,
      remaining: 35,
      parked: 12,
      triaging: 0,
      stopRequested: false,
    });
    expect(normalizeCounts({ ...done })).toEqual({
      ...done,
      remaining: 0,
      parked: 0,
      triaging: 0,
      stopRequested: false,
    });
  });

  it('returns null for non-object input so callers fail closed', () => {
    expect(normalizeCounts(null)).toBeNull();
    expect(normalizeCounts('nope')).toBeNull();
  });
});

describe('workerDelegateContext', () => {
  it('tells the parent to spawn the guide-worker and never run steps itself', () => {
    const text = workerDelegateContext({
      guideCmd: 'node /opt/guide/cli.js',
      countsOut: '{"open":1}',
      askTool: 'AskUserQuestion',
      marker: '[marker]',
    });
    expect(text).toContain('WORKER MODE');
    expect(text).toContain('guide-worker');
    expect(text).toContain('Do NOT run guide steps yourself');
  });

  // The no-`roles` fallback spawn text, which renders whenever the caller passes no lanes at all.
  it('tells the parent to run the worker in the foreground so the user sees it work', () => {
    const text = workerDelegateContext({
      guideCmd: 'node /opt/guide/cli.js',
      askTool: 'AskUserQuestion',
      marker: '[marker]',
    });
    expect(text).toContain('Spawn it in FOREGROUND (run_in_background: false)');
    expect(text).toContain('worker while it works');
    expect(text).not.toContain('run_in_background: true');
    expect(text).toContain('ALREADY running');
  });

  it('briefs the parent for ONE task per worker, re-spawning for the next', () => {
    const text = workerDelegateContext({
      guideCmd: 'node /opt/guide/cli.js',
      askTool: 'AskUserQuestion',
      marker: '[marker]',
    });
    expect(text).toContain('ONE task');
    expect(text).toContain('keep spawning fresh worker while open tasks remain');
    expect(text).not.toContain('run guide loop');
  });

  it('mentions the parent-only ask batch and the marker line', () => {
    const text = workerDelegateContext({
      guideCmd: 'node /opt/guide/cli.js',
      askTool: 'AskUserQuestion',
      marker: '[marker]',
    });
    expect(text).toContain('back-to-back AskUserQuestion calls of at most 4 questions each');
    expect(text).toContain('exact first line: [marker]');
  });
});

describe('two-worker parent context', () => {
  it('tells the parent to spawn the triage worker and the task worker CONCURRENTLY', () => {
    const text = workerDelegateContext({
      guideCmd: 'node /opt/guide/cli.js',
      countsOut: '{"open":1,"unprocessed_messages":2}',
      askTool: 'AskUserQuestion',
      marker: '[marker]',
      roles: ['triage', 'task'],
    });
    expect(text).toContain('progress-guide:guide-triage-worker');
    expect(text).toContain('progress-guide:guide-worker');
    expect(text).toContain('same message');
    expect(text).toContain('"role":"triage"');
    expect(text).toContain('"role":"task"');
  });

  it('names only the worker whose pool has work', () => {
    const triageOnly = workerDelegateContext({
      guideCmd: 'node /opt/guide/cli.js',
      askTool: 'AskUserQuestion',
      marker: '[marker]',
      roles: ['triage'],
    });
    expect(triageOnly).toContain('progress-guide:guide-triage-worker');
    expect(triageOnly).not.toContain('"role":"task"');
    // guide-worker is named ONLY as the triage lane's fallback, never as a second lane to run.
    expect(triageOnly).toContain('"progress-guide:guide-worker" for this lane instead');
    expect(triageOnly).not.toContain('it never triages message queue');
  });

  it('keeps the single-worker wording when no roles are given', () => {
    const text = workerDelegateContext({
      guideCmd: 'node /opt/guide/cli.js',
      askTool: 'AskUserQuestion',
      marker: '[marker]',
    });
    expect(text).toContain('progress-guide:guide-worker');
    expect(text).not.toContain('guide-triage-worker');
  });

  it('re-spawns both lanes from the stop gate too', () => {
    const text = workerParentStepBlock({
      guideCmd: 'node /opt/guide/cli.js',
      counts: { ...done, open: 2, unprocessed: 1 },
      marker: '[marker]',
      roles: ['triage', 'task'],
    });
    expect(text).toContain('progress-guide:guide-triage-worker');
    expect(text).toContain('progress-guide:guide-worker');
    expect(text).toContain('"role":"triage"');
  });

  it('describes the task lane as ONE task per worker in both spawn texts', () => {
    const stop = workerParentStepBlock({
      guideCmd: 'node /opt/guide/cli.js',
      counts: { ...done, open: 2, unprocessed: 1 },
      marker: '[marker]',
      roles: ['triage', 'task'],
    });
    const context = workerDelegateContext({
      guideCmd: 'node /opt/guide/cli.js',
      askTool: 'AskUserQuestion',
      marker: '[marker]',
      roles: ['triage', 'task'],
    });
    for (const text of [stop, context]) {
      expect(text).toContain('EXACTLY ONE task');
      expect(text).toContain('keep spawning fresh worker while open tasks remain');
      expect(text).toContain('Run TASK lane in FOREGROUND (run_in_background: false)');
      // Scoped to the TASK lane: triage is backgrounded in this very text, so a bare
      // `not.toContain('run_in_background: true')` would assert the wrong lane's rule.
      expect(text).not.toContain('TASK lane in BACKGROUND');
    }
  });

  // The two lanes are ASYMMETRIC on purpose: "Triage messages in BG ... But the task worker agent
  // must be in FG ... This way, the user will see how the progress goes." Backgrounded triage is
  // what pays for the task lane's foreground rule — otherwise the parent is held twice over and the
  // queue is only converted between task runs.
  it('backgrounds the triage lane while the task lane stays in the foreground', () => {
    const text = workerDelegateContext({
      guideCmd: 'node /opt/guide/cli.js',
      askTool: 'AskUserQuestion',
      marker: '[marker]',
      roles: ['triage', 'task'],
    });
    expect(text).toContain('Run TASK lane in FOREGROUND (run_in_background: false)');
    expect(text).toContain('Run TRIAGE lane in BACKGROUND (run_in_background: true)');
    expect(text).toContain('do NOT wait for it, so you stay free for FOREGROUND task lane');
    expect(text).toContain(
      'spawn TRIAGE lane for it in BACKGROUND (run_in_background: true)',
    );
    expect(text).toContain('Both lanes therefore go out in ONE message and run side by side');
    expect(text).toContain('Each task gets FRESH task worker');
    // Positive count, not "at least one": the background clause is single-sourced, and both triage
    // spawn directives in this text must carry it — no more, no fewer.
    expect(text.split('in BACKGROUND (run_in_background: true)').length - 1).toBe(2);
    expect(text.split('run_in_background: false').length - 1).toBe(1);
  });

  // The stop-hook spawn block renders the same lane lines, so the asymmetry has to survive there too.
  it('backgrounds triage in the stop-block spawn text as well', () => {
    const text = workerParentStepBlock({
      guideCmd: 'node /opt/guide/cli.js',
      counts: { ...done, open: 2, unprocessed: 1 },
      marker: '[marker]',
      roles: ['triage', 'task'],
    });
    expect(text).toContain('Run TRIAGE lane in BACKGROUND (run_in_background: true)');
    expect(text).toContain('Run TASK lane in FOREGROUND (run_in_background: false)');
  });

  // Triage-only: the lane still names its own placement, because this is the text the parent reads
  // when a message lands with no task to spawn alongside it.
  it('backgrounds the triage lane when it is the only lane with work', () => {
    const text = workerParentStepBlock({
      guideCmd: 'node /opt/guide/cli.js',
      counts: { ...done, open: 0, unprocessed: 1 },
      marker: '[marker]',
      roles: ['triage'],
    });
    expect(text).toContain('Run TRIAGE lane in BACKGROUND (run_in_background: true)');
    expect(text).not.toContain('run_in_background: false');
  });

  // The mid-run push: the message arrived while a task worker is running, which is exactly the
  // moment a foreground triage spawn would stall the parent behind the queue.
  it('tells the parent to spawn the captured-message triage run in the background', () => {
    const text = messageCapturedBlock({
      guideCmd: 'node /opt/guide/cli.js',
      ids: ['abc'],
    });
    expect(text).toContain('"progress-guide:guide-triage-worker"');
    expect(text).toContain('in BACKGROUND (run_in_background: true)');
    expect(text).toContain('do NOT wait for it, so you stay free for FOREGROUND task lane');
    expect(text.split('in BACKGROUND (run_in_background: true)').length - 1).toBe(1);
  });

  // The foreground rule replaced a background rule whose reasoning was NOT wrong about the cost:
  // a foreground worker really does hold the parent for its whole run. Deleting that sentence
  // would have left the directive looking like messages queue behind the worker, so the text has
  // to SAY how they are still consumed while it runs — capture, concurrent triage, addressed push.
  it('states the parent-blocking cost of a foreground task worker and how messages are still consumed while it runs', () => {
    const texts = [
      workerDelegateContext({
        guideCmd: 'node /opt/guide/cli.js',
        askTool: 'AskUserQuestion',
        marker: '[marker]',
        roles: ['triage', 'task'],
      }),
      workerParentStepBlock({
        guideCmd: 'node /opt/guide/cli.js',
        counts: { ...done, open: 2, unprocessed: 1 },
        marker: '[marker]',
        roles: ['triage', 'task'],
      }),
      // The single-lane fallbacks render their own spawn text and must carry it too.
      workerDelegateContext({
        guideCmd: 'node /opt/guide/cli.js',
        askTool: 'AskUserQuestion',
        marker: '[marker]',
      }),
      workerParentStepBlock({
        guideCmd: 'node /opt/guide/cli.js',
        counts: { ...done, open: 3 },
        marker: '[marker]',
      }),
    ];
    for (const text of texts) {
      // The cost is named, not deleted.
      expect(text).toContain('ties you up for its whole run');
      // …and the honest account of what does and does not keep messages moving. TWO wrong claims
      // have stood here: the PreToolUse sweep (hooks do not fire inside a subagent, and a parent
      // held in a Task call makes no tool calls of its own) and then the RESIDENT TRIAGE WORKER,
      // which was true only while a residency wait kept one alive to sweep. Task
      // e8psvvpneuj8kpyyx6bx removed that wait, so nothing captures mid-run and the sentence must
      // say so — a gap named is a gap the next reader does not close by reviving the waiter.
      expect(text).toContain('NOT captured while you are held');
      expect(text).toContain('swept the moment your turn ends');
      expect(text).not.toContain('resident triage worker');
      expect(text).toContain(
        'TRIAGE lane keeps converting whatever is ALREADY queued alongside running worker',
      );
      expect(text).toContain('push channel tells that worker alone');
      // The user's conditional policy, both halves.
      expect(text).toContain('WAITS by default');
      expect(text).toContain('unrelated message lets worker finish');
    }
  });

  it('keeps the triage lane draining its own queue', () => {
    const text = workerDelegateContext({
      guideCmd: 'node /opt/guide/cli.js',
      askTool: 'AskUserQuestion',
      marker: '[marker]',
      roles: ['triage'],
    });
    expect(text).toContain('never executes task');
    expect(text).toContain('until message queue is clear');
  });
});

describe('workerFoldContext', () => {
  const card = (role: WorkerRole) =>
    workerFoldContext({
      guideCmd: 'node /opt/guide/cli.js',
      role,
      countsOut: '{"open":1}',
    });

  it('names the lane duty and role flag so the worker survives its own fold', () => {
    const text = card('task');
    expect(text).toContain('conversation folded');
    expect(text).toContain('executes EXACTLY ONE task');
    expect(text).toContain('"role":"task"');
    expect(text).toContain('Cannot ask user');
  });

  it('states the triage one-item rule verbatim for a triage lane', () => {
    const text = card('triage');
    expect(text).toContain('"role":"triage"');
    expect(text).toContain('one item per wake');
    expect(text).not.toContain('EXACTLY ONE task');
  });

  it('never promises the parent-only ask batch to a folded worker', () => {
    expect(card('task')).not.toContain('back-to-back AskUserQuestion');
  });
});

// A task worker starts with NO conversation, so the spawn prompt IS its whole contract. Live
// failure: the parent spawned `progress-guide:guide-worker` with nothing but the marker line and
// the worker returned saying it never received a briefing — because no parent-facing text ever
// asked for one, and the only step-related instruction the parent had was "do NOT run guide steps
// yourself", which leaves it no way to learn a task id at all.
describe('task worker briefing', () => {
  const injected = (roles: WorkerRole[], active = 0) =>
    workerDelegateContext({
      guideCmd: 'node /opt/guide/cli.js',
      askTool: 'AskUserQuestion',
      marker: '[marker]',
      roles,
      active,
    });

  it('makes the task id a REQUIRED part of the spawn prompt', () => {
    const text = injected(['task']);
    expect(text).toContain('BRIEF IT WITH TASK');
    expect(text).toContain('task id');
    expect(text).toContain('done-when');
  });

  it('tells the parent where to GET the brief, as the one exception to not running steps', () => {
    const text = injected(['task']);
    expect(text).toContain('step \'{"role":"task"}\'');
    expect(text).toContain('exception');
    // The contradiction that caused the failure: forbidden from steps, yet expected to name a task.
    expect(text).toContain('Do NOT run guide steps yourself');
  });

  it('never demands a task brief for the triage lane', () => {
    expect(injected(['triage'])).not.toContain('BRIEF IT WITH TASK');
  });

  it('demands the brief in the roleless single-worker wording too', () => {
    const text = workerDelegateContext({
      guideCmd: 'node /opt/guide/cli.js',
      askTool: 'AskUserQuestion',
      marker: '[marker]',
    });
    expect(text).toContain('BRIEF IT WITH TASK');
  });

  // The stop gate has ALREADY run the step (nonstop.sh) and holds the page that names and starts
  // the task — worker mode threw it away, so the parent was told to spawn a worker for a task it
  // had just been shown and could no longer see.
  const stop = (opts: { roles?: WorkerRole[]; active?: number; stepOut?: string }) =>
    workerParentStepBlock({
      guideCmd: 'node /opt/guide/cli.js',
      counts: { ...done, open: 2, active: opts.active ?? 0 },
      marker: '[marker]',
      roles: opts.roles,
      stepOut: opts.stepOut,
    });

  it('hands the parent the DISPATCH page it already has, verbatim', () => {
    const text = stop({
      roles: ['task'],
      stepOut: 'STEP {"page":"start"}\n✓ started abc123 "Do the thing"',
    });
    expect(text).toContain('✓ started abc123 "Do the thing"');
    expect(text).toContain('BRIEF IT WITH TASK');
  });

  it('threads the page through the stop gate, not just the message builder', () => {
    const r = onStop({
      counts: { ...done, open: 2 },
      countsExit: 0,
      countsOutput: '',
      continues: 0,
      stepOut: 'STEP {"page":"start"}\n✓ started zzz999 "Threaded through"',
      channel,
      capability: CLAUDE_CAPABILITY,
      subagentsEnabled: true,
      marker: '[marker]',
    });
    expect(r.action).toBe('block');
    expect(r.action === 'block' ? r.message : '').toContain('✓ started zzz999 "Threaded through"');
  });

  it('does NOT hand over a page while the task lane is held — that would spawn a second worker', () => {
    const text = stop({
      roles: ['task'],
      active: 1,
      stepOut: 'STEP {"page":"work"}\n✓ started abc123 "Already mine"',
    });
    expect(text).not.toContain('✓ started abc123 "Already mine"');
    expect(text).toContain('ALREADY running');
  });

  // The third parent-facing text that says "spawn a worker for the next task" — same omission,
  // same consequence, so it carries the same demand.
  it('demands the brief in the ask-guard spawn instruction too', () => {
    const text = workerAskGuardBlock({
      guideCmd: 'node /opt/guide/cli.js',
      counts: { ...done, open: 2 },
    });
    expect(text).toContain('spawn FRESH "progress-guide:guide-worker"');
    expect(text).toContain('BRIEF IT WITH TASK');
  });

  it('still demands a brief when the gate has no page to hand over', () => {
    const text = stop({ roles: ['task'] });
    expect(text).toContain('BRIEF IT WITH TASK');
    expect(text).toContain('step \'{"role":"task"}\'');
  });
});

// A task in progress means a worker is holding it RIGHT NOW, which is the one state where the
// gate must not ask for a task-lane spawn — the parent's only legal move is to wait.
describe('task lane while a task is already in progress', () => {
  const gate = (counts: GuideCounts, waitingOn?: AgentWait[]) => {
    const r = onStop({
      counts,
      countsExit: 0,
      countsOutput: '',
      continues: 0,
      stepOut: 'STEP 9 … tsk123',
      channel,
      capability: CLAUDE_CAPABILITY,
      subagentsEnabled: true,
      marker: '[marker]',
      waitingOn,
    });
    return r.action === 'block' || r.action === 'release'
      ? r.message
      : `(not a block: ${r.action})`;
  };

  it('releases cleanly when the task lane is VOUCHED FOR and nothing else needs spawning', () => {
    const text = gate({ ...done, open: 75, active: 1 }, [
      {
        agent: 'progress-guide:guide-worker',
        task: 'tsk123',
        expiresAt: Math.floor(Date.now() / 1000) + 900,
      },
    ]);
    expect(text).toContain('held by worker outside this session');
    expect(text).not.toContain('Spawn FRESH worker');
  });

  it('resumes (RESUME PATH block, not a release) when nothing vouches for the holder', () => {
    const text = gate({ ...done, open: 75, active: 1 });
    expect(text).toContain('RESUME PATH');
    expect(text).not.toContain('held by worker outside this session');
  });

  it('keeps the spawn instruction when tasks are open and none is in progress', () => {
    const text = gate({ ...done, open: 75 });
    // The TASK lane alone: the queue is empty, and an empty triage lane is no longer dispatched
    // alongside the task worker (task gh4c48g6k711mimdsp71 — a spawn over nothing is the green
    // lane the user reported). With a message queued this reads "BOTH lanes CONCURRENTLY" again,
    // which the case below pins.
    expect(text).toContain('Spawn FRESH worker for lane that has work');
    expect(text).toContain('EXACTLY ONE task');
    expect(text).not.toContain('ALREADY running');
  });

  it('names BOTH lanes as soon as the queue is not empty', () => {
    const text = gate({ ...done, open: 75, unprocessed: 1 });
    expect(text).toContain('Spawn FRESH worker for BOTH lanes CONCURRENTLY');
  });

  it("leaves the triage lane's spawn instruction untouched while a task runs", () => {
    const text = gate({ ...done, open: 75, active: 1, unprocessed: 2 });
    expect(text).toContain('Spawn FRESH worker for lane that has work');
    expect(text).toContain('progress-guide:guide-triage-worker');
    expect(text).toContain('"role":"triage"');
    expect(text).toContain('wait for it and spend wait on messages');
    expect(text).not.toContain('it never triages message queue');
  });

  // The auto-injected context is the OTHER surface that names lanes to spawn. It must hold the
  // task lane exactly as the stop gate does, or the two contradict each other in the same turn.
  const injected = (opts: { roles: WorkerRole[]; active?: number }) =>
    workerDelegateContext({
      guideCmd: 'node /opt/guide/cli.js',
      countsOut: '{"open":75,"active":1}',
      askTool: 'AskUserQuestion',
      marker: '[marker]',
      roles: opts.roles,
      active: opts.active,
    });

  it('holds the task lane in the auto-injected context too', () => {
    const text = injected({ roles: ['task'], active: 1 });
    expect(text).toContain(
      'Task worker is ALREADY running — wait for it and spend wait on messages',
    );
    expect(text).toContain('RESUME PATH');
    expect(text).not.toContain('Spawn FRESH worker for lane that has work');
  });

  it('keeps the injected spawn instruction when nothing is in progress', () => {
    const text = injected({ roles: ['task'], active: 0 });
    expect(text).toContain('Spawn FRESH worker for lane that has work');
    expect(text).not.toContain('ALREADY running — wait for it');
  });

  it('still spawns the triage lane from the injected context while a task runs', () => {
    const text = injected({ roles: ['triage', 'task'], active: 1 });
    expect(text).toContain('Spawn FRESH worker for lane that has work');
    expect(text).toContain('progress-guide:guide-triage-worker');
    expect(text).toContain('"role":"triage"');
    expect(text).toContain('wait for it and spend wait on messages');
  });
});

// A checked-out unprocessed message means a triage worker is holding it RIGHT NOW. Only the
// machine-side respawn honoured that; the PROSE still told the parent to spawn the triage lane
// onto a message a live triage run already owns, which is the same collision the task lane is
// protected from.
describe('triage lane while a triage run already holds a message', () => {
  const gate = (counts: GuideCounts) => {
    const r = onStop({
      counts,
      countsExit: 0,
      countsOutput: '',
      continues: 0,
      stepOut: 'STEP 9 …',
      channel,
      capability: CLAUDE_CAPABILITY,
      subagentsEnabled: true,
      marker: '[marker]',
    });
    return r.action === 'block' ? r.message : `(not a block: ${r.action})`;
  };

  const gateAny = (counts: GuideCounts, waitingOn?: AgentWait[]) => {
    const r = onStop({
      counts,
      countsExit: 0,
      countsOutput: '',
      continues: 0,
      stepOut: 'STEP 9 … tsk123',
      channel,
      capability: CLAUDE_CAPABILITY,
      subagentsEnabled: true,
      marker: '[marker]',
      waitingOn,
    });
    return r;
  };

  it('tells the parent to wait instead of spawning a second triage worker', () => {
    const text = gate({ ...done, unprocessed: 2, triaging: 1 });
    expect(text).toContain('Triage worker is ALREADY running');
    expect(text).not.toContain('turns unprocessed messages into tasks');
    expect(text).not.toContain('Spawn FRESH worker');
  });

  it('carries a resume path so an abandoned checked-out message cannot deadlock the parent', () => {
    const text = gate({ ...done, unprocessed: 2, triaging: 1 });
    expect(text).toContain('RESUME PATH');
    expect(text).toContain('NO triage worker is actually running');
    expect(text).toContain('"role":"triage"');
  });

  it('keeps the triage spawn instruction when no message is checked out', () => {
    const text = gate({ ...done, unprocessed: 2 });
    expect(text).toContain('Spawn FRESH worker for lane that has work');
    expect(text).toContain('progress-guide:guide-triage-worker');
    expect(text).not.toContain('Triage worker is ALREADY running');
  });

  it("leaves the task lane's spawn instruction untouched while triage runs", () => {
    const text = gate({ ...done, open: 3, unprocessed: 2, triaging: 1 });
    expect(text).toContain('Spawn FRESH worker for lane that has work');
    expect(text).toContain('"role":"task"');
    expect(text).toContain('Triage worker is ALREADY running');
    expect(text).not.toContain('turns unprocessed messages into tasks');
  });

  it('releases when both lanes are checked out at once and the task lane is VOUCHED FOR — nothing left for THIS session to spawn or watch', () => {
    const r = gateAny({ ...done, open: 3, active: 1, unprocessed: 2, triaging: 1 }, [
      {
        agent: 'progress-guide:guide-worker',
        task: 'tsk123',
        expiresAt: Math.floor(Date.now() / 1000) + 900,
      },
    ]);
    expect(r).toMatchObject({ action: 'release', reason: 'held-elsewhere' });
  });

  it('resumes the task lane instead when both lanes are checked out but nobody vouches for the holder', () => {
    const r = gateAny({ ...done, open: 3, active: 1, unprocessed: 2, triaging: 1 });
    expect(r.action).toBe('block');
    expect(r.action === 'block' && r.message).toContain('RESUME PATH');
  });

  // The auto-injected context names lanes to spawn too — it must hold triage exactly as the gate
  // does, or the two surfaces contradict each other in the same turn.
  const injected = (opts: { roles: WorkerRole[]; triaging?: number }) =>
    workerDelegateContext({
      guideCmd: 'node /opt/guide/cli.js',
      countsOut: '{"unprocessed_messages":2}',
      askTool: 'AskUserQuestion',
      marker: '[marker]',
      roles: opts.roles,
      triaging: opts.triaging,
    });

  it('holds the triage lane in the auto-injected context too', () => {
    const text = injected({ roles: ['triage'], triaging: 1 });
    expect(text).toContain('Triage worker is ALREADY running');
    expect(text).toContain('RESUME PATH');
    expect(text).not.toContain('Spawn FRESH worker for lane that has work');
  });

  it('keeps the injected triage spawn instruction when nothing is checked out', () => {
    const text = injected({ roles: ['triage'], triaging: 0 });
    expect(text).toContain('Spawn FRESH worker for lane that has work');
    expect(text).not.toContain('Triage worker is ALREADY running');
  });
});

// THE QUIET WAIT. A held task lane blocks every parent turn end for as long as the worker runs,
// and each of those stops used to re-render the IDENTICAL full-length wait block — so a turn whose
// only content was "still waiting" cost a full re-read, and the transcript filled with duplicate
// holding text ("I now have quite some spam"). Nothing had moved, so nothing needed re-saying: the
// repeat collapses to ONE line, and the block hands the parent a BLOCKING hold so the whole wait
// costs one silent tool call instead of one holding message per gate fire.
// The collapse is not the repeat's to make alone: it also needs a record vouching for the worker,
// or a wait over an ABANDONED task would go quiet — see "liveness dominates the repeat" below.
describe('quiet repeat-wait while a task worker runs', () => {
  const gate = (opts: {
    counts: GuideCounts;
    repeatWait?: boolean;
    askMode?: boolean;
    waitingOn?: AgentWait[];
  }) =>
    onStop({
      counts: opts.counts,
      countsExit: 0,
      countsOutput: '',
      continues: 0,
      stepOut: 'STEP 9 … tsk123',
      channel,
      capability: CLAUDE_CAPABILITY,
      subagentsEnabled: true,
      marker: '[marker]',
      repeatWait: opts.repeatWait,
      askMode: opts.askMode,
      waitingOn: opts.waitingOn,
    });
  const msgOf = (r: ReturnType<typeof gate>) =>
    r.action === 'block' || r.action === 'release' ? r.message : `(${r.action})`;
  const held: GuideCounts = { ...done, open: 75, active: 1 };
  // Every collapse below is handed this: the repeat is only ALLOWED to quiet a wait the parent has
  // vouched for (see "liveness dominates the repeat" in the wait-record suite). It is passed even to
  // the cases that must stay LOUD, so that what makes them loud is the reason under test and not a
  // missing record.
  const vouched: AgentWait[] = [
    {
      agent: 'progress-guide:guide-worker',
      task: 'tsk123',
      expiresAt: Math.floor(Date.now() / 1000) + 900,
    },
  ];

  // A foreground spawn of THIS session's own worker has already returned by the time Stop fires,
  // so a task lane still held here can only be a peer session (or a stale record) — nothing this
  // session can watch or be notified about. Release clean instead of polling for it.
  it('releases cleanly, once, when nothing else needs spawning and the holder is vouched for', () => {
    const r = gate({ counts: held, waitingOn: vouched });
    expect(r.action).toBe('release');
    expect(r.action === 'release' ? r.reason : undefined).toBe('held-elsewhere');
    const text = msgOf(r);
    expect(text).toContain('held by worker outside this session');
    expect(text).not.toContain('RESUME PATH');
    expect(text).not.toContain('counts --json');
    expect(text).not.toContain('WAITING');
  });

  it('resumes instead of releasing when nothing vouches for the holder', () => {
    const r = gate({ counts: held });
    expect(r.action).toBe('block');
    const text = msgOf(r);
    expect(text).toContain('RESUME PATH');
  });

  it('releases the same way on a repeat — nothing here to collapse or re-announce', () => {
    for (const repeatWait of [true, false]) {
      const r = gate({ counts: held, repeatWait, waitingOn: vouched });
      expect(r.action).toBe('release');
      expect(r.action === 'release' ? r.reason : undefined).toBe('held-elsewhere');
    }
  });

  // Everything that MOVED still gets the full block — a released wait that swallowed a real state
  // change would be a worse defect than the noise it removes. This is also the one remaining path
  // where the wait record still matters: it decides whether the block carries RESUME PATH or names
  // the worker it is vouched for.
  it('still renders the FULL block when another lane needs spawning', () => {
    const text = msgOf(
      gate({ counts: { ...held, unprocessed: 2 }, repeatWait: true, waitingOn: vouched }),
    );
    expect(text).toContain('progress-guide:guide-triage-worker');
    expect(text).toContain('Task worker is ALREADY running');
    expect(text).not.toContain('RESUME PATH');
    expect(text).toContain('HELD BY progress-guide:guide-worker');
  });

  it('keeps RESUME PATH in that same FULL block when nothing vouches for the holder', () => {
    const text = msgOf(gate({ counts: { ...held, unprocessed: 2 } }));
    expect(text).toContain('progress-guide:guide-triage-worker');
    expect(text).toContain('RESUME PATH');
  });

  it('never quiets a stop that is not a wait at all', () => {
    const text = msgOf(gate({ counts: { ...done, open: 75 }, repeatWait: true }));
    expect(text).toContain('Spawn FRESH worker for lane that has work');
  });

  // The quiet line SPEAKS for the task lane, so it may only stand in for the task lane's block. A
  // held TRIAGE lane with no task running has different instructions and a different resume path.
  it('never claims a task worker is running when only the TRIAGE lane is held', () => {
    const text = msgOf(
      gate({ counts: { ...done, unprocessed: 2, triaging: 1 }, repeatWait: true }),
    );
    expect(text).toContain('Triage worker is ALREADY running');
    expect(text).not.toContain('WAITING —');
  });

  it('never quiets ask-mode', () => {
    const text = msgOf(
      gate({ counts: { ...held, questions: 2 }, repeatWait: true, askMode: true }),
    );
    expect(text).toContain('AskUserQuestion');
    expect(text).not.toContain('WAITING —');
  });

  it('never quiets the fail-closed counts error', () => {
    const r = onStop({
      counts: null,
      countsExit: 1,
      countsOutput: 'boom',
      continues: 0,
      stepOut: '',
      channel,
      capability: CLAUDE_CAPABILITY,
      subagentsEnabled: true,
      marker: '[marker]',
      repeatWait: true,
    });
    expect(msgOf(r)).toContain('boom');
  });
});

// THE WAIT RECORD. `active > 0` says a task is CHECKED OUT, never that an agent is working it, so
// the wait block had to hedge: every fire carried the RESUME PATH ("if NO task worker is actually
// running, spawn one"), including the fires where a worker demonstrably was. That paragraph is the
// bulk of the block, and it is re-read on every turn end of a run that can last an hour.
// The missing fact is one the PARENT holds and nothing else does: WHICH agent it spawned, and for
// WHICH task. It records that as a lease under `.guide/`, the gate consumes it, and only then does
// the resume path drop out. Absent, expired, or naming a task that is not the one in progress → the
// loud block, unchanged: a quiet gate over an ABANDONED task is a worse defect than the noise.
// A held task lane with NOTHING else to spawn now releases unconditionally (see the
// `held-elsewhere` release above) — the wait record no longer has a wording to change there. It
// still matters in the one surviving case where the gate stays LOUD anyway: the task lane is held
// AND another lane (triage) needs spawning this turn, so `unprocessed` is nonzero throughout this
// block to keep that branch live.
describe('the wait record tells a live worker apart from an abandoned task', () => {
  const held: GuideCounts = { ...done, open: 75, active: 1, unprocessed: 2 };
  const STEP_PAGE = 'Work: tsk123 "Alpha work"\nVerify: it passes';
  const soon = Math.floor(Date.now() / 1000) + 900;
  const waitOn = (over: Partial<AgentWait> = {}): AgentWait => ({
    agent: 'progress-guide:guide-worker',
    task: 'tsk123',
    expiresAt: soon,
    ...over,
  });
  const gate = (opts: {
    waitingOn?: AgentWait[];
    repeatWait?: boolean;
    counts?: GuideCounts;
    stepOut?: string;
  }) =>
    onStop({
      counts: opts.counts ?? held,
      countsExit: 0,
      countsOutput: '',
      continues: 0,
      stepOut: opts.stepOut ?? STEP_PAGE,
      channel,
      capability: CLAUDE_CAPABILITY,
      subagentsEnabled: true,
      marker: '[marker]',
      waitingOn: opts.waitingOn,
      repeatWait: opts.repeatWait,
    });
  const msgOf = (r: ReturnType<typeof gate>) =>
    r.action === 'block' ? r.message : `(${r.action})`;

  it('drops the RESUME PATH when the parent named a live agent holding THIS task', () => {
    const text = msgOf(gate({ waitingOn: [waitOn()] }));
    expect(text).not.toContain('RESUME PATH');
    expect(text).toContain('Task worker is ALREADY running');
    // Named, not merely implied: the parent has to be able to check the claim against the agent it
    // actually spawned. (Asserted on the sentence itself — the renew command below it repeats both
    // strings, so a looser match is satisfied without the wait ever being attributed to anyone.)
    expect(text).toContain('HELD BY progress-guide:guide-worker');
    expect(text).toContain('working tsk123');
  });

  it('still tells the parent to wait on the task lane while spawning only the lane left to spawn', () => {
    const r = gate({ waitingOn: [waitOn()] });
    expect(msgOf(r)).toContain('Task worker is ALREADY running');
    expect(r.action === 'block' ? r.respawnRoles : undefined).toEqual(['triage']);
    expect(r.action === 'block' ? r.waiting : undefined).toBe(true);
  });

  // The loud path is the one that must survive: everything below is a reason NOT to trust a record.
  it('keeps the RESUME PATH when no record was ever written', () => {
    expect(msgOf(gate({}))).toContain('RESUME PATH');
    expect(msgOf(gate({ waitingOn: [] }))).toContain('RESUME PATH');
  });

  it('keeps the RESUME PATH when the lease has expired', () => {
    const stale = waitOn({ expiresAt: Math.floor(Date.now() / 1000) - 1 });
    expect(msgOf(gate({ waitingOn: [stale] }))).toContain('RESUME PATH');
  });

  // The trap the record is keyed against: a record left behind by a finished worker must not
  // silence the gate for the NEXT task. The task it names has to be the task in progress — read
  // off the step page the gate already ran, which names the task being worked.
  it('keeps the RESUME PATH when the record names a DIFFERENT task than the one in progress', () => {
    expect(msgOf(gate({ waitingOn: [waitOn({ task: 'oldtask9' })] }))).toContain('RESUME PATH');
  });

  it('ignores a record with no task or no agent recorded', () => {
    expect(msgOf(gate({ waitingOn: [waitOn({ task: '' })] }))).toContain('RESUME PATH');
    expect(msgOf(gate({ waitingOn: [waitOn({ agent: '' })] }))).toContain('RESUME PATH');
    expect(msgOf(gate({ waitingOn: [waitOn({ expiresAt: null })] }))).toContain('RESUME PATH');
  });

  // A harness that cannot read the records omits the field entirely; that is not the same as
  // reading them and finding none, but both must land on the loud block.
  it('picks the matching record out of several', () => {
    const text = msgOf(
      gate({ waitingOn: [waitOn({ task: 'oldtask9', agent: 'stale:worker' }), waitOn()] }),
    );
    expect(text).not.toContain('RESUME PATH');
    expect(text).not.toContain('stale:worker');
  });

  // The gate teaches the parent how to record it — otherwise the fact stays where it is today:
  // known to the parent, invisible to the gate.
  it('tells the parent how to record the wait, on the block that lacks one', () => {
    const text = msgOf(gate({}));
    expect(text).toContain('.guide/agent-wait-');
    expect(text).toContain('date +%s');
  });

  it('tells the parent to renew the record it is holding on', () => {
    expect(msgOf(gate({ waitingOn: [waitOn()] }))).toContain('.guide/agent-wait-tsk123');
  });

  // The quiet one-line collapse (`quietWait` in engine.ts) only ever applied to a PURE wait — the
  // task lane held with nothing else to spawn — and that case now releases outright (see
  // `held-elsewhere` above) before the collapse logic is ever consulted. Every fixture in THIS
  // describe block keeps a lane (triage) that still needs spawning, so the repeat here always stays
  // on the loud, full-block path regardless of vouching — there is no quiet form of it left to test.
  it('never collapses the repeat here — another lane still needs spawning, vouched or not', () => {
    const text = msgOf(gate({ waitingOn: [waitOn()], repeatWait: true }));
    expect(text).toContain('\n');
    expect(text).toContain('progress-guide:guide-triage-worker');
    expect(text).not.toContain('RESUME PATH');
  });

  it('keeps the RESUME PATH on a REPEAT wait that nothing vouches for', () => {
    const lapsed = waitOn({ expiresAt: Math.floor(Date.now() / 1000) - 1 });
    for (const waitingOn of [undefined, [], [lapsed], [waitOn({ task: 'oldtask9' })]]) {
      const text = msgOf(gate({ waitingOn, repeatWait: true }));
      expect(text).toContain('RESUME PATH');
      // The claim the one-liner makes on its own authority: unbacked, it is exactly the wrong
      // instruction. Matched on the reminder's own sentence — the loud block's "A task worker is
      // ALREADY running" stands next to the resume path that qualifies it, and is not this.
      expect(text).not.toContain('task worker is still running and nothing has moved');
      expect(text.split('\n').length).toBeGreaterThan(3);
    }
  });

  // Both lanes checked out at once leaves nothing left to spawn, same as the single-lane case —
  // a task-lane wait record does not change that; the triage lane being ALSO held is not this
  // session's to watch either.
  it('releases when the triage lane is ALSO held, regardless of the task-lane record', () => {
    const r = gate({ counts: { ...held, triaging: 1 }, waitingOn: [waitOn()] });
    expect(r.action).toBe('release');
    expect(r.action === 'release' ? r.reason : undefined).toBe('held-elsewhere');
  });
});

// LIVENESS OVERRULES THE LEASE. The wait record is a PROMISE with a 15-minute expiry, so a session
// that was killed — or a worker that died without its PostToolUse:Task firing to clear the record —
// keeps vouching for a worker that does not exist. The gate then read the lane as held by a peer,
// released the turn as "nothing to spawn or watch", and the in-progress task sat with nobody on it
// until the user prompted again (msg:u0w87kpzosms1xxh42fc: "it doesn't see like there's a worker on
// tasks now. We need a way to properly detect it and spawn a new one, if there's none spawned").
// `live` is that detection: PROCESS existence, read from the per-spawn sentinels lifecycle.sh keeps
// while their owning session is alive, across every session on this tracker. Probed-and-empty beats
// both the lease and the tracker's checkout; NOT probed (`live` omitted) changes nothing.
describe('a task lane whose worker is proven gone is spawned into, not waited on', () => {
  const soon = Math.floor(Date.now() / 1000) + 900;
  const vouched: AgentWait[] = [
    { agent: 'progress-guide:guide-worker', task: 'tsk123', expiresAt: soon },
  ];
  const liveWorker: LiveAgent[] = [
    {
      type: 'progress-guide:guide-worker',
      description: 'task lane',
      startedAt: soon - 900,
      pid: 4242,
    },
  ];
  const liveTriageOnly: LiveAgent[] = [
    {
      type: 'progress-guide:guide-triage-worker',
      description: 'triage lane',
      startedAt: soon - 900,
      pid: 4243,
    },
  ];
  const gate = (opts: { counts?: GuideCounts; live?: LiveAgent[]; waitingOn?: AgentWait[] }) =>
    onStop({
      counts: opts.counts ?? { ...done, open: 75, active: 1 },
      countsExit: 0,
      countsOutput: '',
      continues: 0,
      stepOut: 'Work: tsk123 "Alpha work"',
      channel,
      capability: CLAUDE_CAPABILITY,
      subagentsEnabled: true,
      marker: '[marker]',
      live: opts.live,
      waitingOn: opts.waitingOn,
    });
  const msgOf = (r: ReturnType<typeof gate>) =>
    r.action === 'block' || r.action === 'release' ? r.message : `(${r.action})`;

  // The reported defect, end to end: an unexpired record, an in-progress task, and no process.
  it('blocks and spawns the task lane when the vouching record has no live worker behind it', () => {
    const r = gate({ live: [], waitingOn: vouched });
    expect(r.action).toBe('block');
    expect(r.action === 'block' ? r.respawnRoles : undefined).toEqual(['task']);
    // Not a wait: the harness must not remember this stop as one, or the next stop collapses it.
    expect(r.action === 'block' ? r.waiting : undefined).toBe(false);
    const text = msgOf(r);
    expect(text).toContain('Spawn FRESH worker for lane that has work');
    expect(text).toContain('NO worker on it');
    expect(text).not.toContain('Task worker is ALREADY running');
    expect(text).not.toContain('held by worker outside this session');
  });

  // The successor's other half: WHAT the dead run already wrote. Nothing pointed at
  // `{"page":"writes"}` at the one moment it is needed, so the replacement had to infer which of
  // the dead worker's calls landed — the inference that duplicated a task on 2026-08-31.
  it('points the replacement at the dead run landed writes, actor and all', () => {
    const text = msgOf(gate({ live: [], waitingOn: vouched }));
    expect(text).toContain('step \'{"page":"writes","actor":"<dead session id>"}\'');
    expect(text).toContain('Every row there COMMITTED');
  });

  // And ONLY there: an ordinary dispatch has no dead run to read, so the pointer would be noise.
  it('says nothing about writes when the lane is spawned with no death behind it', () => {
    const text = msgOf(gate({ counts: { ...done, open: 75, unprocessed: 2 }, live: [] }));
    expect(text).toContain('Spawn FRESH worker');
    expect(text).not.toContain('"page":"writes"');
  });

  // A probe that only found the OTHER lane is still a probe of this one.
  it('treats a live TRIAGE worker as no evidence for the task lane', () => {
    const r = gate({
      counts: { ...done, open: 75, active: 1, unprocessed: 2, triaging: 1 },
      live: liveTriageOnly,
      waitingOn: vouched,
    });
    expect(r.action).toBe('block');
    expect(r.action === 'block' ? r.respawnRoles : undefined).toEqual(['task']);
  });

  // The half that must not regress: a peer's BACKGROUNDED worker is genuinely running, and its
  // sentinel outlives the stop that would otherwise report it dead.
  it('still releases as held-elsewhere while a task-lane agent is observed alive', () => {
    const r = gate({ live: liveWorker, waitingOn: vouched });
    expect(r.action).toBe('release');
    expect(r.action === 'release' ? r.reason : undefined).toBe('held-elsewhere');
  });

  // "Could not look" is not "looked and found nobody" — OpenCode and any older harness omit `live`.
  it('leaves an unprobed harness on the lease alone', () => {
    const r = gate({ waitingOn: vouched });
    expect(r.action).toBe('release');
    expect(r.action === 'release' ? r.reason : undefined).toBe('held-elsewhere');
  });

  // No record at all, and no process either: the same conclusion, reached without a lease to overrule.
  it('spawns the task lane on a probed-empty lane with no record at all', () => {
    const r = gate({ live: [] });
    expect(r.action).toBe('block');
    expect(r.action === 'block' ? r.respawnRoles : undefined).toEqual(['task']);
    expect(msgOf(r)).toContain('Spawn FRESH worker for lane that has work');
  });

  // Both lanes have work and only the task lane is dead: the triage spawn must survive alongside it.
  it('spawns BOTH lanes when triage also has work and the task holder is gone', () => {
    const r = gate({
      counts: { ...done, open: 75, active: 1, unprocessed: 2 },
      live: [],
      waitingOn: vouched,
    });
    expect(r.action === 'block' ? r.respawnRoles : undefined).toEqual(['triage', 'task']);
    expect(msgOf(r)).toContain('BOTH lanes');
  });
});

// AND THE STATE BETWEEN THE TWO: a task worker is OBSERVED ALIVE, but no wait record names the task
// it holds. The wait record is written by the PARENT, by hand, from prose the gate prints — so every
// parent that had not yet run that `printf` (a fresh orchestrator, a compacted one, one that never
// read the line) produced a block that read the missing record as DEATH. Measured incident: a second
// worker was briefed verbatim "a previous run died without a live worker. You are RESUMING it, not
// racing a sibling" while the first was mid-implementation — two files it had not written appeared in
// the tree during a 45s wait. The damage is not the wasted worker, it is the TREE: two agents editing
// one checkout interleave, and either one committing sweeps up the other half-written files.
// The evidence that settles it was already in the input and used only NEGATIVELY (to veto a stale
// lease): `live`, the per-spawn sentinels lifecycle.sh keeps with the owner pid. Read positively it
// says "a worker process exists RIGHT NOW", which is enough to refuse the resume even when nothing
// can say which task it is on.
describe('an observed-live task worker is never briefed away as a dead run', () => {
  const started = Math.floor(Date.now() / 1000) - 120;
  const agent = (type: string): LiveAgent[] => [
    { type, description: 'task lane', startedAt: started, pid: 4242 },
  ];
  const gate = (opts: { live?: LiveAgent[]; counts?: GuideCounts }) =>
    onStop({
      counts: opts.counts ?? { ...done, open: 75, active: 1, unprocessed: 2 },
      countsExit: 0,
      countsOutput: '',
      continues: 0,
      stepOut: 'Work: tsk123 "Alpha work"',
      channel,
      capability: CLAUDE_CAPABILITY,
      subagentsEnabled: true,
      marker: '[marker]',
      live: opts.live,
    });
  const msgOf = (r: ReturnType<typeof gate>) =>
    r.action === 'block' || r.action === 'release' ? r.message : `(${r.action})`;

  // THE REPRODUCTION: lane one holds tsk123 in progress with a live worker on it and no wait record;
  // lane two ends a turn and asks the gate what to do. It must not be told to resume.
  it('says the owner is ALIVE instead of the RESUME PATH when no record names the task', () => {
    const text = msgOf(gate({ live: agent('progress-guide:guide-worker') }));
    expect(text).not.toContain('RESUME PATH');
    expect(text).toContain('Task worker is ALREADY running');
    expect(text).toContain('OWNER ALIVE');
    // The two things the brief got wrong, named as such: it is not dead, and it is not resumable.
    expect(text).toContain('Do NOT brief anyone to resume this task');
  });

  it('keeps the task lane out of the spawn list while its worker is observed alive', () => {
    const r = gate({ live: agent('progress-guide:guide-worker') });
    expect(r.action === 'block' ? r.respawnRoles : undefined).toEqual(['triage']);
    expect(r.action === 'block' ? r.waiting : undefined).toBe(true);
  });

  // Same agent spawned from `~/.claude/agents/` resolves under its BARE name; the hook stores
  // whichever was passed, so both spellings have to count as the same worker.
  it('recognises the worker under its bare agent name too', () => {
    expect(msgOf(gate({ live: agent('guide-worker') }))).toContain('OWNER ALIVE');
  });

  // THE ALLOWLIST, and why it is not `laneAgentLive`: that one classifies by negation, so ANY
  // subagent the session happens to be running would silence the resume path and strand a task that
  // really was abandoned. Only a worker is evidence of a worker.
  it('does not let a stray non-worker subagent vouch for the lane', () => {
    for (const type of ['Explore', 'general-purpose', 'superpowers:code-reviewer']) {
      expect(msgOf(gate({ live: agent(type) }))).toContain('RESUME PATH');
    }
  });

  // HOW STALE THE EVIDENCE MAY GET, asserted rather than asserted-in-prose: a sentinel is only as
  // fresh as the probe that verified its pid, and a harness that cannot probe at all supplies none.
  // "Could not look" must stay on the loud block — the pre-existing behaviour, unchanged.
  it('keeps the RESUME PATH for a harness that cannot probe at all', () => {
    expect(msgOf(gate({}))).toContain('RESUME PATH');
  });

  // Looked, and found nobody: that is the abandoned case, which spawns rather than waits — the
  // resume path is gone from here because the lane is FREE, not because anyone is holding it.
  it('still spawns the lane when the probe looked and found no worker', () => {
    const r = gate({ live: [] });
    expect(r.action === 'block' ? r.respawnRoles : undefined).toEqual(['triage', 'task']);
    expect(msgOf(r)).toContain('NO worker on it');
  });
});

// THE SAME READING FOR THE TRIAGE LANE, which had none. A message checked out to a triage run that
// never existed (a diagnostic probe pointed at the real engine did exactly this on 2026-08-29, and
// the tracker then sat at triaging:1 with no triage worker anywhere) pinned the lane HELD: the
// queue looked attended, the lane was filtered out of `respawnRoles`, and the only route back was
// a prose RESUME PATH asking the parent to work out from the outside whether anyone was there. An
// orphaned checkout is now released for whichever lane it sits in — `abandonedLanes` in
// delegate.ts is the one rule both lanes read.
describe('a triage lane whose worker is proven gone is spawned into, not waited on', () => {
  const liveTriage: LiveAgent[] = [
    {
      type: 'progress-guide:guide-triage-worker',
      description: 'triage lane',
      startedAt: null,
      pid: 4243,
    },
  ];
  const gate = (opts: { live?: LiveAgent[] }) =>
    onStop({
      counts: { ...done, unprocessed: 1, triaging: 1 },
      countsExit: 0,
      countsOutput: '',
      continues: 0,
      stepOut: 'Triage: msg:abc',
      channel,
      capability: CLAUDE_CAPABILITY,
      subagentsEnabled: true,
      marker: '[marker]',
      live: opts.live,
    });
  const msgOf = (r: ReturnType<typeof gate>) =>
    r.action === 'block' || r.action === 'release' ? r.message : `(${r.action})`;

  it('releases the orphaned message back to a fresh triage worker', () => {
    const r = gate({ live: [] });
    expect(r.action).toBe('block');
    expect(r.action === 'block' ? r.respawnRoles : undefined).toEqual(['triage']);
    const text = msgOf(r);
    expect(text).toContain('NO triage worker on it');
    expect(text).not.toContain('Triage worker is ALREADY running');
    // The triage lane writes to the tracker too (that IS its whole duty), so its resume needs the
    // same reading of what the dead run landed.
    expect(text).toContain('step \'{"page":"writes","actor":"<dead session id>"}\'');
  });

  it('still waits on a checkout a live triage agent is holding', () => {
    const r = gate({ live: liveTriage });
    expect(r.action === 'block' ? r.respawnRoles : undefined).toEqual([]);
    expect(msgOf(r)).toContain('Triage worker is ALREADY running');
  });

  it('leaves an unprobed harness holding the lane', () => {
    const r = gate({});
    expect(r.action === 'block' ? r.respawnRoles : undefined).toEqual([]);
    expect(msgOf(r)).toContain('Triage worker is ALREADY running');
  });
});

describe('taskChangedBlock', () => {
  it('carries the tracker notice verbatim and says to act on it before continuing', () => {
    const text = taskChangedBlock({
      notice: 'msg:abc was linked to this task while you were working it: "also handle timeouts"',
      guideCmd: 'node /opt/guide/cli.js',
    });
    expect(text).toContain('CHANGED WHILE YOU WORKED IT');
    expect(text).toContain('also handle timeouts');
    expect(text).toContain('before continuing');
  });

  it('tells the worker to re-read the task rather than trust its plan', () => {
    const text = taskChangedBlock({
      notice: 'changed',
      guideCmd: 'node /opt/guide/cli.js',
    });
    expect(text).toContain('node /opt/guide/cli.js');
    expect(text).toContain('shown once');
  });

  // The one sanctioned interrupt of a running task worker. It has to say WHY it is allowed to
  // interrupt — otherwise the worker cannot tell this apart from "another message arrived", which
  // under the user's policy is precisely the case it must ignore and finish.
  it('frames the interrupt as a restart of the same task, and says an unrelated message would not have fired', () => {
    const text = taskChangedBlock({
      notice: 'changed',
      guideCmd: 'node /opt/guide/cli.js',
    });
    expect(text).toContain('landed on YOUR task');
    expect(text).toContain('unrelated message would have let');
    expect(text).toContain('restart of this same task with updated context');
  });
});

/**
 * The push channel must be ADDRESSED, not broadcast: a mid-turn message becomes a task change,
 * and only the agent holding THAT task needs to hear about it. Everything else is spam that
 * interrupts a worker with work it must not widen into.
 */
describe('routeTaskChange', () => {
  const notice =
    'msg:abc was linked to this task while you were working it: "also handle timeouts"';

  it('notifies when the touched task IS the task being worked', () => {
    const result = routeTaskChange({ touched: ['t1'], active: 't1', notice, channel });
    expect(result.action).toBe('notify');
    if (result.action !== 'notify') throw new Error('expected notify');
    expect(result.task).toBe('t1');
    expect(result.message).toContain('CHANGED WHILE YOU WORKED IT');
    expect(result.message).toContain('also handle timeouts');
  });

  it('stays silent when the change touched some OTHER task', () => {
    const result = routeTaskChange({ touched: ['t2', 't3'], active: 't1', notice, channel });
    expect(result).toEqual({ action: 'silent', reason: 'other-task' });
  });

  it('stays silent when no task is in progress — nobody is mid-flight to interrupt', () => {
    expect(routeTaskChange({ touched: ['t1'], active: '', notice, channel })).toEqual({
      action: 'silent',
      reason: 'no-active-task',
    });
  });

  it('matches ids whether or not they carry the record prefix', () => {
    expect(routeTaskChange({ touched: ['task:t1'], active: 't1', notice, channel }).action).toBe(
      'notify',
    );
  });

  it('notifies when the harness cannot say which task was touched (fail loud, not silent)', () => {
    expect(routeTaskChange({ touched: [], active: 't1', notice, channel }).action).toBe('notify');
  });
});

// The user could not tell a working agent from a dead one ("i don't see if the agent is still
// running"). The lifecycle notices only fire on TRANSITIONS; this is the STATE readout that says,
// in the user's own words, which of the three situations they are in right now.
describe('agentStatusLine', () => {
  it('names RUNNING when a task is in progress — someone is holding it', () => {
    const line = agentStatusLine({ counts: { ...done, active: 1, open: 4 } });
    expect(line).toContain('AGENT RUNNING');
    expect(line).not.toContain('IDLE');
    expect(line).not.toContain('STOPPED');
    // What is being worked, and what is queued behind it.
    expect(line).toContain('1 task in progress');
    expect(line).toContain('4 open');
  });

  it('names IDLE when nothing is running but work is still queued', () => {
    const line = agentStatusLine({ counts: { ...done, open: 3, unprocessed: 2 } });
    expect(line).toContain('AGENT IDLE');
    expect(line).not.toContain('RUNNING');
    expect(line).not.toContain('STOPPED');
    expect(line).toContain('3 open');
    expect(line).toContain('2 unprocessed');
  });

  it('names IDLE — not STOPPED — when only questions are left: they are work, waiting on the user', () => {
    const line = agentStatusLine({ counts: { ...done, questions: 2 } });
    expect(line).toContain('AGENT IDLE');
    expect(line).toContain('2 question');
  });

  it('names STOPPED only when nothing runs and nothing is left', () => {
    const line = agentStatusLine({ counts: done });
    expect(line).toContain('AGENT STOPPED');
    expect(line).not.toContain('RUNNING');
    expect(line).not.toContain('IDLE');
  });

  it('never guesses: an unreadable tracker is reported as unknown, not as stopped', () => {
    const line = agentStatusLine({ counts: null });
    expect(line).toContain('AGENT STATE UNKNOWN');
    expect(line).not.toContain('STOPPED');
  });

  it('is one line the user can read at a glance, and says who it is from', () => {
    for (const counts of [null, done, { ...done, open: 1 }, { ...done, active: 1 }]) {
      const line = agentStatusLine({ counts });
      expect(line).toContain('progress-guide');
      expect(line.split('\n')).toHaveLength(1);
    }
  });
});

// "there's no way to tell if the work is being processed by agent or not": counts alone cannot
// answer that — `active > 0` says a TASK is held, which stays true after the worker holding it was
// killed. When the harness can take a real liveness reading, the line reports THAT instead.
describe('agentStatusLine with a real liveness probe', () => {
  const worker = {
    type: 'progress-guide:guide-worker',
    description: 'Execute task bd66',
    startedAt: 0,
    pid: 123,
  };

  it('names the live agent — not just the task — when a probe found one running', () => {
    const line = agentStatusLine({ counts: { ...done, active: 1, open: 4 }, live: [worker] });
    expect(line).toContain('AGENT RUNNING');
    expect(line).toContain('progress-guide:guide-worker');
    expect(line).toContain('Execute task bd66');
    expect(line).toContain('4 open');
  });

  it('reports NOT RUNNING when a task is in progress but the probe found nobody holding it', () => {
    const line = agentStatusLine({ counts: { ...done, active: 1, open: 2 }, live: [] });
    expect(line).toContain('AGENT NOT RUNNING');
    expect(line).not.toContain('● AGENT RUNNING');
    expect(line).toContain('1 task in progress');
  });

  it('falls back to the task reading when no probe was taken — a harness that cannot probe is not a crash', () => {
    const line = agentStatusLine({ counts: { ...done, active: 1 } });
    expect(line).toContain('● AGENT RUNNING');
    expect(line).not.toContain('NOT RUNNING');
  });

  it('still says IDLE, not NOT RUNNING, when no agent runs and no task is held', () => {
    const line = agentStatusLine({ counts: { ...done, open: 3 }, live: [] });
    expect(line).toContain('AGENT IDLE');
    expect(line).not.toContain('NOT RUNNING');
  });

  it('stays one line even with an agent whose description is long', () => {
    const line = agentStatusLine({
      counts: { ...done, active: 1 },
      live: [{ ...worker, description: 'Execute task '.repeat(20) }],
    });
    expect(line.split('\n')).toHaveLength(1);
  });

  it('is carried by onStop, so every stop reports the probe reading', () => {
    const r = onStop({
      counts: { ...done, active: 1, open: 1 },
      countsExit: 0,
      countsOutput: '',
      continues: 0,
      stepOut: 'x',
      channel,
      live: [],
    });
    expect(r.status).toContain('AGENT NOT RUNNING');
  });
});

describe('onStop carries the status readout on every outcome', () => {
  const stop = (counts: GuideCounts | null, continues: number, stepOut = '', countsExit = 0) =>
    onStop({ counts, countsExit, countsOutput: 'boom', continues, stepOut, channel });

  it('says RUNNING while a task is in progress (the wait block)', () => {
    const r = onStop({
      counts: { ...done, active: 1, open: 1 },
      countsExit: 0,
      countsOutput: '',
      continues: 0,
      stepOut: 'STEP …',
      capability: CLAUDE_CAPABILITY,
      channel,
    });
    expect(r.action).toBe('block');
    expect(r.status).toContain('AGENT RUNNING');
  });

  it('says IDLE on a block that still has to spawn someone', () => {
    expect(stop({ ...done, open: 1 }, 0, 'STEP …').status).toContain('AGENT IDLE');
  });

  it('says STOPPED when the stop is allowed — the one moment nothing will run next', () => {
    expect(stop(done, 0, 'Nothing to do').status).toContain('AGENT STOPPED');
  });

  it('says UNKNOWN when the tracker cannot be read (fail-closed block and hard-ceiling release)', () => {
    expect(stop(null, 0, '', 3).status).toContain('AGENT STATE UNKNOWN');
    expect(stop(null, 25, '', 3).status).toContain('AGENT STATE UNKNOWN');
  });

  it('says IDLE on the stagnant release, so a released session still names its state', () => {
    expect(stop({ ...done, open: 1 }, 10).status).toContain('AGENT IDLE');
  });
});

describe('cli round-trip — in-process (vendored cli.ts replaces the upstream bun spawn)', () => {
  // Upstream shelled out to a bun entry point; the vendored copy exposes the exact same
  // request schema through `runCliOperation`, so every case below exercises the identical switch,
  // with the JSON hop in place.
  function cliOut(req: unknown): Promise<string> {
    // Not `async`: nothing here awaits. The callers do, because the real CLI boundary is async.
    return Promise.resolve(runCliOperation(JSON.stringify(req)).trim());
  }

  it('renders a stop decision', async () => {
    const out: unknown = JSON.parse(
      await cliOut({
        op: 'stop',
        counts: done,
        countsExit: 0,
        countsOutput: '',
        continues: 0,
        stepOut: 'Nothing to do',
        channel,
      }),
    );
    // The status readout has to survive the JSON hop — it is what the hook shows the user.
    expect(out).toMatchObject({ action: 'allow', askMode: false });
    expect((out as { status: string }).status).toContain('AGENT STOPPED');
  });

  it('treats raw guide-cli counts (unprocessed_messages) as actionable work', async () => {
    const rawCounts = {
      open: 0,
      active: 0,
      blocked: 0,
      questions: 0,
      feedback: 0,
      unprocessed_messages: 1,
    };
    const out = JSON.parse(
      await cliOut({
        op: 'stop',
        counts: rawCounts,
        countsExit: 0,
        countsOutput: '',
        continues: 0,
        stepOut: 'Nothing to do',
        channel,
      }),
    ) as { action: string };
    expect(out.action).toBe('block');
  });

  it('renders an ask-guard block', async () => {
    const out = JSON.parse(
      await cliOut({
        op: 'ask-guard',
        counts: { ...done, open: 1 },
        countsExit: 0,
        countsOutput: '',
        channel,
      }),
    ) as { action: string };
    expect(out.action).toBe('block');
  });

  it('renders the injected context', async () => {
    const out = JSON.parse(
      await cliOut({
        op: 'context',
        captured: 'cap',
        next: 'nxt',
        countsOut: '0',
        askTool: 'AskUserQuestion',
      }),
    ) as { text: string };
    expect(out.text).toContain('=== GUIDE');
  });

  it('renders the worker-mode context', async () => {
    const out = JSON.parse(
      await cliOut({
        op: 'context',
        countsOut: '{"open":1}',
        askTool: 'AskUserQuestion',
        worker: true,
        guideCmd: 'node /opt/guide/cli.js',
        marker: '[marker]',
      }),
    ) as { text: string };
    expect(out.text).toContain('WORKER MODE');
    expect(out.text).toContain('guide-worker');
    expect(out.text).toContain('[marker]');
  });

  it('renders a subagent-stop decision', async () => {
    const out = JSON.parse(
      await cliOut({
        op: 'subagent-stop',
        counts: { ...done, open: 1 },
        countsExit: 0,
        countsOutput: '',
        continues: 0,
        stepOut: 'STEP 7 …',
        channel,
      }),
    ) as { action: string; reason: string };
    expect(out.action).toBe('block');
    expect(out.reason).toBe('step');
  });

  it('renders a worker-mode stop decision (re-spawn) via cli', async () => {
    const out = JSON.parse(
      await cliOut({
        op: 'stop',
        counts: { ...done, open: 1 },
        countsExit: 0,
        countsOutput: '',
        continues: 0,
        stepOut: 'STEP 3 …',
        capability: CLAUDE_CAPABILITY,
        subagentsEnabled: true,
        marker: '[marker]',
        channel,
      }),
    ) as { action: string; message: string };
    expect(out.action).toBe('block');
    expect(out.message).toContain('guide-worker');
    expect(out.message).toContain('exact first line: [marker]');
  });

  it('flags respawnWorker on the worker-mode re-spawn block via cli', async () => {
    const out = JSON.parse(
      await cliOut({
        op: 'stop',
        counts: { ...done, open: 1 },
        countsExit: 0,
        countsOutput: '',
        continues: 0,
        stepOut: 'STEP 3 …',
        capability: CLAUDE_CAPABILITY,
        subagentsEnabled: true,
        marker: '[marker]',
        channel,
      }),
    ) as { action: string; respawnWorker?: boolean };
    expect(out.action).toBe('block');
    expect(out.respawnWorker).toBe(true);
  });

  it('carries respawnRoles through the cli so the harness resets only the lanes it spawns', async () => {
    const out = JSON.parse(
      await cliOut({
        op: 'stop',
        counts: { ...done, open: 1, active: 1, unprocessed: 2 },
        countsExit: 0,
        countsOutput: '',
        continues: 0,
        stepOut: 'STEP 3 …',
        capability: CLAUDE_CAPABILITY,
        subagentsEnabled: true,
        marker: '[marker]',
        channel,
      }),
    ) as { action: string; respawnRoles?: string[] };
    expect(out.action).toBe('block');
    expect(out.respawnRoles).toEqual(['triage']);
  });

  it('renders the worker-stagnant release (no re-spawn loop) via cli', async () => {
    const out = JSON.parse(
      await cliOut({
        op: 'stop',
        counts: { ...done, open: 1 },
        countsExit: 0,
        countsOutput: '',
        continues: 1,
        stepOut: 'STEP 3 …',
        capability: CLAUDE_CAPABILITY,
        subagentsEnabled: true,
        marker: '[marker]',
        channel,
      }),
    ) as { action: string; reason: string; message: string };
    expect(out.action).toBe('release');
    expect(out.reason).toBe('worker-stagnant');
    expect(out.message).toContain('no tracker progress');
    expect(out.message).not.toContain('Re-spawn');
  });

  it('renders a subagent ask-attempt block', async () => {
    const out = JSON.parse(await cliOut({ op: 'subagent-ask-attempt', channel })) as {
      action: string;
    };
    expect(out.action).toBe('block');
  });

  it('mode: claude + open work → worker', async () => {
    const out = JSON.parse(
      await cliOut({
        op: 'mode',
        capability: CLAUDE_CAPABILITY,
        counts: { ...done, open: 1 },
      }),
    ) as { mode: string };
    expect(out.mode).toBe('worker');
  });

  it('mode: unknown runtime → inline', async () => {
    const out = JSON.parse(
      await cliOut({ op: 'mode', capability: UNKNOWN_CAPABILITY, counts: { ...done, open: 1 } }),
    ) as { mode: string };
    expect(out.mode).toBe('inline');
  });

  it('mode: claude + subagents disabled → inline', async () => {
    const out = JSON.parse(
      await cliOut({
        op: 'mode',
        capability: CLAUDE_CAPABILITY,
        counts: { ...done, open: 1 },
        subagentsEnabled: false,
      }),
    ) as { mode: string };
    expect(out.mode).toBe('inline');
  });

  it('mode: claude + only questions → inline', async () => {
    const out = JSON.parse(
      await cliOut({
        op: 'mode',
        capability: CLAUDE_CAPABILITY,
        counts: { ...done, questions: 3 },
      }),
    ) as { mode: string };
    expect(out.mode).toBe('inline');
  });

  it('mode: hands the harness the workers to spawn, not just the mode', async () => {
    const out = JSON.parse(
      await cliOut({
        op: 'mode',
        capability: CLAUDE_CAPABILITY,
        counts: { ...done, open: 1, unprocessed_messages: 2 },
      }),
    ) as { mode: string; roles: string[] };
    expect(out.mode).toBe('worker');
    expect(out.roles).toEqual(['triage', 'task']);
  });

  it('context: worker mode with two lanes names both agents', async () => {
    const out = JSON.parse(
      await cliOut({
        op: 'context',
        worker: true,
        roles: ['triage', 'task'],
        guideCmd: channel.guideCmd,
        askTool: 'AskUserQuestion',
        marker: '[marker]',
      }),
    ) as { text: string };
    expect(out.text).toContain('progress-guide:guide-triage-worker');
    expect(out.text).toContain('"role":"task"');
  });

  it('subagent-stop: a triage worker is not held by open tasks', async () => {
    const out = JSON.parse(
      await cliOut({
        op: 'subagent-stop',
        role: 'triage',
        counts: { ...done, open: 4 },
        countsExit: 0,
        countsOutput: '',
        continues: 0,
        stepOut: 'Triage clear',
        channel,
      }),
    ) as { action: string };
    expect(out.action).toBe('allow');
  });

  it('renders the task-changed push block', async () => {
    const out = JSON.parse(
      await cliOut({ op: 'task-changed', notice: 'msg:abc changed this task', channel }),
    ) as { text: string };
    expect(out.text).toContain('CHANGED WHILE YOU WORKED IT');
    expect(out.text).toContain('msg:abc changed this task');
  });

  it('task-changed: routes the push to the agent whose task was touched', async () => {
    const out = JSON.parse(
      await cliOut({
        op: 'task-changed',
        notice: 'msg:abc changed this task',
        touched: ['t1'],
        active: 't1',
        channel,
      }),
    ) as { text: string };
    expect(out.text).toContain('CHANGED WHILE YOU WORKED IT');
  });

  it('task-changed: empty text when the change touched another task (hook stays silent)', async () => {
    const out = JSON.parse(
      await cliOut({
        op: 'task-changed',
        notice: 'msg:abc changed this task',
        touched: ['t2'],
        active: 't1',
        channel,
      }),
    ) as { text: string };
    expect(out.text).toBe('');
  });

  it('renders the message-captured push block', async () => {
    const out = JSON.parse(
      await cliOut({ op: 'message-captured', ids: ['abc', 'def'], channel }),
    ) as { text: string };
    // Both lanes are addressed in one block: the hook cannot tell a subagent's tool call from the
    // parent's, so the block must be correct read by either.
    expect(out.text).toContain('2 MESSAGES');
    expect(out.text).toContain('msg:abc, msg:def');
    expect(out.text).toContain('PARENT:');
    expect(out.text).toContain('WORKER:');
  });

  it('mode: broken counts → inline (never delegate on a broken tracker)', async () => {
    const out = JSON.parse(
      await cliOut({
        op: 'mode',
        capability: CLAUDE_CAPABILITY,
        counts: null,
        countsExit: 1,
        countsOutput: 'boom',
      }),
    ) as { mode: string };
    expect(out.mode).toBe('inline');
  });
});

// ---------------------------------------------------------------------------
// The graceful stop — "stop both lanes after they are done with the current triage/task"
// (msg:gffch5tvjwgv2jh6z1pj). the tracker owns the state (`.guide/stop-requested`, reported as
// `stop_requested`); everything below is the half that decides, and the promise it has to keep is
// narrow: WITHHOLD THE NEXT SPAWN, touch nothing that is already running.
// ---------------------------------------------------------------------------
describe('stop_requested', () => {
  const stopped: GuideCounts = { ...done, open: 3, unprocessed: 2, stopRequested: true };

  it('is read off raw counts in either spelling, and absent means not stopped', () => {
    expect(normalizeCounts({ ...done, stop_requested: true })?.stopRequested).toBe(true);
    expect(normalizeCounts({ ...done, stopRequested: true })?.stopRequested).toBe(true);
    expect(normalizeCounts({ ...done })?.stopRequested).toBe(false);
    // A truthy non-boolean is NOT a stop: only guide-cli writes this field, and a lane that
    // quiesces on a malformed tracker read is a session that silently stops working.
    expect(normalizeCounts({ ...done, stop_requested: 'yes' })?.stopRequested).toBe(false);
  });

  const stop = (counts: GuideCounts) =>
    onStop({
      counts,
      countsExit: 0,
      countsOutput: '',
      continues: 0,
      stepOut: 'STEP {"page":"start"}',
      channel,
      capability: CLAUDE_CAPABILITY,
    });

  it('ends the session idle even with open tasks and unprocessed messages left', () => {
    const r = stop(stopped);
    expect(r).toMatchObject({ action: 'release', reason: 'stopped' });
    // A release, not an allow: the harness still runs its commit gate and still prints, so a
    // stopped session reads as deliberate rather than as one that died.
    expect(r.action === 'release' && r.message).toContain('GRACEFUL STOP');
    expect(r.action === 'release' && r.message).toContain('resume');
  });

  it('demands both lanes again the moment the request is cleared', () => {
    const r = stop({ ...stopped, stopRequested: false });
    expect(r.action).toBe('block');
    expect(r.action === 'block' && r.respawnRoles).toEqual(['triage', 'task']);
  });

  it('carries no spawn demand while stopped — the release has no roles to refill', () => {
    const r = stop(stopped);
    expect((r as { respawnRoles?: WorkerRole[] }).respawnRoles).toBeUndefined();
    expect((r as { respawnWorker?: boolean }).respawnWorker).toBeUndefined();
  });
});
