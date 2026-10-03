import { readFileSync } from 'fs';
import { join } from 'path';
import { beforeEach, describe, expect, it } from 'vitest';
import { applyWorkerUpdate, liveAgents, noteTrackerWrite, resetAgents } from './agents.ts';

/**
 * The flicker case. The symptom the user reported was a worker "appearing every few seconds for a
 * brief moment" while it was in fact running the whole time, and the cause was that a worker row
 * lived only in a one-off overlay while every full snapshot rebuilt `agents` EMPTY — and full
 * snapshots are pushed constantly (the board's live subscription pushes one on every tracker
 * write).
 *
 * "Visible" is defined here exactly as the Board defines it: `RightNowPanel.vue` renders one row per
 * entry of `BoardSnapshot.agents`, so a worker is on screen if and only if it is in that array.
 * The last case is a source guard, because the wiring it protects lives in `index.ts`, which
 * imports `vscode` and cannot be loaded here: a green unit test beside a snapshot builder that
 * still hard-codes `agents: []` would be exactly the "test encodes the bug" trap.
 */

beforeEach(() => {
  resetAgents();
});

describe('worker registry — a running worker stays on the board for its whole run', () => {
  it('keeps the row across any number of unrelated snapshot rebuilds', () => {
    applyWorkerUpdate({
      agent: 'worker-triage',
      lane: 'triage',
      state: 'starting',
      message: 'spawning',
    });
    // Every one of these stands for a full snapshot rebuild triggered by something else entirely
    // (a tracker write, a settings change, a board resubscribe).
    for (let rebuild = 0; rebuild < 10; rebuild++) {
      const rows = liveAgents();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ name: 'worker-triage', role: 'triage', alive: true });
    }

    applyWorkerUpdate({
      agent: 'worker-triage',
      lane: 'triage',
      state: 'working',
      message: 'running',
    });
    expect(liveAgents()).toHaveLength(1);
    expect(liveAgents()[0]?.alive).toBe(true);
  });

  it('marks a finished worker not-alive instead of dropping it, and never duplicates a lane row', () => {
    applyWorkerUpdate({
      agent: 'worker-triage',
      lane: 'triage',
      state: 'starting',
      message: 'spawning',
    });
    applyWorkerUpdate({
      agent: 'worker-triage',
      lane: 'triage',
      state: 'returned',
      message: 'done (12s)',
    });
    const rows = liveAgents();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ name: 'worker-triage', alive: false, briefed: 'done (12s)' });

    applyWorkerUpdate({
      agent: 'worker-triage',
      lane: 'triage',
      state: 'starting',
      message: 'spawning again',
    });
    expect(liveAgents()).toHaveLength(1);
    expect(liveAgents()[0]?.alive).toBe(true);
  });

  /**
   * USER REPORT, 2026-09-22: "worker validate done (261s) / is not ticking the time". The board can
   * only tick a finished row against a stamp of WHEN it finished, and the registry did not keep
   * one — `startedAt` and `lastStepAt` were the only clocks on the row and both belong to the run.
   */
  it('stamps when the run ended, once, and does not reset it on a repeated outcome update', () => {
    applyWorkerUpdate({ agent: 'worker-validate', state: 'starting', message: 'spawning' });
    expect(liveAgents()[0]?.endedAt).toBeUndefined();

    applyWorkerUpdate({ agent: 'worker-validate', state: 'returned', message: 'done (261s)' });
    const endedAt = liveAgents()[0]?.endedAt;
    expect(endedAt).toBeTruthy();
    expect(Number.isNaN(Date.parse(endedAt ?? ''))).toBe(false);

    // The host says the run is over more than once (process exit, then the outcome line). A second
    // one must not restart the counter the board prints against this stamp.
    applyWorkerUpdate({ agent: 'worker-validate', state: 'returned', message: 'done (261s)' });
    expect(liveAgents()[0]?.endedAt).toBe(endedAt);

    // A failed run is over too, and a fresh run under the same name starts with no end stamp.
    applyWorkerUpdate({ agent: 'worker-validate', state: 'starting', message: 'spawning again' });
    expect(liveAgents()[0]?.endedAt).toBeUndefined();
    applyWorkerUpdate({ agent: 'worker-validate', state: 'failed', message: 'crashed' });
    expect(liveAgents()[0]).toMatchObject({ alive: false });
    expect(liveAgents()[0]?.endedAt).toBeTruthy();
  });

  it('reads the lane from the agent name when the update carries none', () => {
    applyWorkerUpdate({ agent: 'worker-validate', state: 'working', message: 'checking' });
    applyWorkerUpdate({ agent: 'parent', state: 'waiting', message: 'gate' });
    expect(liveAgents().map(a => a.role)).toEqual(['validate', 'task']);
  });

  it("is the snapshot builder's only source of worker rows", () => {
    const src = readFileSync(join(import.meta.dirname, 'index.ts'), 'utf8');
    // Still the ONE source, now read through the join that attaches each worker's task summary —
    // `agentsWithTaskSummaries` maps over `liveAgents()` — narrowed to this folder's rows by
    // `agentsHere` — and adds nothing of its own.
    expect(src).toContain('agents: agentsWithTaskSummaries(');
    expect(src).toContain('return agentsHere(s).map(');
    expect(src).toContain('return liveAgents().filter(a => a.root === undefined || a.root === s.root);');
    // The overlay-plus-empty-rebuild shape that produced the flicker must not come back.
    expect(src).not.toContain('agents: [],');
  });
});

/**
 * USER REPORT, 2026-09-17: the Board said "quiet 17m" on a task worker whose own runtime read
 * 13m 45s. The rows are keyed by LANE NAME, so a fresh `worker-task` reads the finished one's row
 * as its `previous` — and carried its step stamp, its page and its task forward into a run that had
 * done none of it.
 */
describe('a new run under a lane name inherits nothing from the run before it', () => {
  it('drops the previous worker step stamp, page and task on `starting`', () => {
    applyWorkerUpdate({
      agent: 'worker-task',
      lane: 'task',
      state: 'working',
      message: 'recording progress — old123',
      taskId: 'old123',
      step: { page: 'progress', task: 'old123', at: '2026-09-17T10:00:00.000Z' },
    });
    applyWorkerUpdate({ agent: 'worker-task', lane: 'task', state: 'returned', message: 'done' });

    applyWorkerUpdate({
      agent: 'worker-task',
      lane: 'task',
      state: 'starting',
      message: 'spawning',
    });

    const row = liveAgents()[0];
    expect(row.lastStepAt).toBeUndefined();
    expect(row.lastStep).toBeUndefined();
    expect(row.taskId).toBeUndefined();
    // The one thing a new run DOES get is its own spawn stamp, stamped as it starts.
    expect(Math.abs(Date.now() - Date.parse(row.startedAt!))).toBeLessThan(5_000);
  });

  it('a taken-over run keeps its real spawn time instead of restarting the clock', () => {
    const spawned = '2026-09-25T10:00:00.000Z';
    applyWorkerUpdate({
      agent: 'worker-task',
      lane: 'task',
      state: 'working',
      message: 'taken over from a previous window',
      startedAt: spawned,
    });
    applyWorkerUpdate({ agent: 'worker-task', lane: 'task', state: 'working', message: 'step' });

    expect(liveAgents()[0].startedAt).toBe(spawned);
  });

  it('a `starting` update that names its task keeps that task, not the previous one', () => {
    applyWorkerUpdate({
      agent: 'worker-task',
      lane: 'task',
      state: 'working',
      message: 'working old123',
      taskId: 'old123',
      step: { page: 'progress', task: 'old123', at: '2026-09-17T10:00:00.000Z' },
    });
    applyWorkerUpdate({
      agent: 'worker-task',
      lane: 'task',
      state: 'starting',
      message: 'spawning',
      taskId: 'new456',
    });

    expect(liveAgents()[0]).toMatchObject({ taskId: 'new456', alive: true });
    expect(liveAgents()[0].lastStepAt).toBeUndefined();
  });

  it('still carries the step stamp across updates WITHIN one run', () => {
    applyWorkerUpdate({
      agent: 'worker-task',
      lane: 'task',
      state: 'starting',
      message: 'spawning',
      taskId: 'abc123',
    });
    applyWorkerUpdate({
      agent: 'worker-task',
      lane: 'task',
      state: 'working',
      message: 'recording progress — abc123',
      step: { page: 'progress', task: 'abc123', at: '2026-09-17T11:00:00.000Z' },
    });
    applyWorkerUpdate({ agent: 'worker-task', lane: 'task', state: 'working', message: 'running' });

    expect(liveAgents()[0]).toMatchObject({
      taskId: 'abc123',
      lastStep: 'progress',
      lastStepAt: '2026-09-17T11:00:00.000Z',
    });
  });
});

/**
 * USER REPORT, 2026-09-17 (same screenshot): a progress line had just landed on the task and the
 * lane still read "quiet". The step-log poll was the clock's only feeder; the work_log the board
 * re-reads on every repaint is the same worker talking through the tracker instead of the shim.
 */
describe('a tracker write on a held task counts as the worker talking', () => {
  const run = (taskId: string) =>
    applyWorkerUpdate({
      agent: 'worker-task',
      lane: 'task',
      state: 'starting',
      message: 'spawning',
      taskId,
    });

  it('moves the clock forward for the live worker holding that task', () => {
    run('abc123');
    const at = new Date(Date.now() + 1_000).toISOString();
    noteTrackerWrite('abc123', at);
    expect(liveAgents()[0].lastStepAt).toBe(at);
  });

  it("ignores a line stamped before this run started — it is the previous worker's", () => {
    run('abc123');
    noteTrackerWrite('abc123', new Date(Date.now() - 60 * 60_000).toISOString());
    expect(liveAgents()[0].lastStepAt).toBeUndefined();
  });

  it('never moves the clock BACKWARD off a newer step', () => {
    run('abc123');
    const newer = new Date(Date.now() + 60_000).toISOString();
    noteTrackerWrite('abc123', newer);
    noteTrackerWrite('abc123', new Date(Date.now() + 1_000).toISOString());
    expect(liveAgents()[0].lastStepAt).toBe(newer);
  });

  it('leaves a worker on a different task, and a finished one, alone', () => {
    run('abc123');
    noteTrackerWrite('other99', new Date(Date.now() + 1_000).toISOString());
    expect(liveAgents()[0].lastStepAt).toBeUndefined();

    applyWorkerUpdate({ agent: 'worker-task', lane: 'task', state: 'returned', message: 'done' });
    noteTrackerWrite('abc123', new Date(Date.now() + 1_000).toISOString());
    expect(liveAgents()[0].lastStepAt).toBeUndefined();
  });
});

/** User report, 2026-10-03: "lane shows task, even though it's not working on anything". */
describe('worker registry — an ended triage row quotes no message', () => {
  it.each(['returned', 'failed'] as const)('drops the message on a %s update', (state) => {
    const triageMessage = { id: 'message:h2e', text: 'any findings must be child tasks' };
    applyWorkerUpdate({ agent: 'worker-triage', lane: 'triage', state: 'starting', message: 'spawning', triageMessage });
    applyWorkerUpdate({ agent: 'worker-triage', lane: 'triage', state: 'working', message: 'filing a task' });
    expect(liveAgents()[0].message).toEqual(triageMessage);

    applyWorkerUpdate({ agent: 'worker-triage', lane: 'triage', state, message: 'done (12s)' });
    expect(liveAgents()[0]).toMatchObject({ alive: false, briefed: 'done (12s)' });
    expect(liveAgents()[0].message).toBeUndefined();
  });
});
