/**
 * "WORKING" WITH NOTHING TO SHOW — what these pin down.
 *
 * The board used to know two things about a running worker: that the host spawned it, and that its
 * process was alive. Neither is information FROM the worker, so a lane could read "working" for
 * half an hour while nothing happened, and a busy worker and a stuck one looked identical.
 *
 * The worker's own account is its `guide step` calls, tee'd by the shim as they happen. These tests
 * cover the three pieces of that path: reading the new calls out of the log (`drainStepLog`), saying
 * them in the reader's words (`stepMessage`), and the silence signal the board draws from their
 * absence (`quietFor`).
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { QUIET_AFTER_MS, quietFor } from '../webview/useBoard.ts';
import { drainStepLog, type StepObservation } from './agent-runtime.ts';
import { applyWorkerUpdate, liveAgents, resetAgents } from './agents.ts';
import { stepMessage } from './harness.ts';

let dir: string;
let log: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ph-steps-'));
  log = join(dir, 'steps.log');
  resetAgents();
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  resetAgents();
});

/** One block exactly as the `guide` shim writes it: the base64 request, the output, the terminator. */
function appendStep(payload: object, out: string): void {
  const block = `# req ${Buffer.from(JSON.stringify(payload)).toString('base64')}\n${out}\n--end--\n`;
  writeFileSync(log, block, { flag: 'a' });
}

describe('reading what the worker is doing, while it does it', () => {
  it('reports each new step call once, and nothing twice', async () => {
    const seen: StepObservation[] = [];
    appendStep({ page: 'start', task: 'abc123' }, 'the task');

    await drainStepLog(log, seen, s => seen.push(s));
    expect(seen).toMatchObject([{ page: 'start', task: 'abc123' }]);

    // Nothing new: a poll that repeated the last call would make a stalled worker look busy.
    expect(await drainStepLog(log, seen, s => seen.push(s))).toBe(false);
    expect(seen).toHaveLength(1);

    appendStep({ page: 'progress', task: 'abc123' }, 'logged');
    await drainStepLog(log, seen, s => seen.push(s));
    expect(seen).toMatchObject([{ page: 'start' }, { page: 'progress' }]);
  });

  it('is silent before the worker has called anything at all', async () => {
    const seen: StepObservation[] = [];
    expect(await drainStepLog(log, seen, s => seen.push(s))).toBe(false);
    expect(seen).toEqual([]);
  });

  it('still reports a call whose payload it cannot parse — SOMETHING happened', async () => {
    writeFileSync(log, 'not a request header at all\nsome output\n--end--\n');
    const seen: StepObservation[] = [];
    await drainStepLog(log, seen, s => seen.push(s));
    expect(seen).toHaveLength(1);
    expect(seen[0].page).toBeUndefined();
  });
});

describe('how a call ended, read from the result the tracker tees after it', () => {
  const req = (payload: object) => Buffer.from(JSON.stringify(payload)).toString('base64');

  it('fills in the exit of a call it already reported once that call finishes', async () => {
    const seen: StepObservation[] = [];
    const complete = req({ page: 'complete', task: 'abc123' });
    writeFileSync(log, `# req ${complete}\n`);
    await drainStepLog(log, seen, s => seen.push(s));
    expect(seen).toMatchObject([{ page: 'complete', exit: undefined }]);

    writeFileSync(log, `# res ${complete} 1\nrefused\n--end--\n`, { flag: 'a' });
    expect(await drainStepLog(log, seen, s => seen.push(s))).toBe(true);
    expect(seen).toMatchObject([{ page: 'complete', exit: '1' }]);
  });
});

describe('saying a step call in the reader’s words', () => {
  it('names the act, not the page token, and the task it is on', async () => {
    expect(stepMessage({ page: 'progress', task: 'abc123' })).toBe('recording progress — abc123');
    expect(stepMessage({ page: 'complete', task: 'abc123' })).toContain('finished');
  });

  it('falls back to the page name for a page added later, rather than to silence', async () => {
    expect(stepMessage({ page: 'somethingnew' })).toContain('somethingnew');
  });
});

describe('the worker’s last move survives the host talking over it', () => {
  it('keeps the step (and its task) when a host update carries neither', async () => {
    applyWorkerUpdate({ agent: 'worker-task', state: 'starting', message: 'spawning' });
    applyWorkerUpdate({
      agent: 'worker-task',
      state: 'working',
      message: 'recording progress — abc123',
      taskId: 'abc123',
      step: { page: 'progress', task: 'abc123', at: '2026-09-17T10:00:00.000Z' },
    });
    applyWorkerUpdate({ agent: 'worker-task', state: 'working', message: 'still running' });

    expect(liveAgents()[0]).toMatchObject({
      taskId: 'abc123',
      lastStep: 'progress',
      lastStepAt: '2026-09-17T10:00:00.000Z',
    });
  });
});

describe('the quiet signal', () => {
  const at = (ms: number) => new Date(ms).toISOString();

  it('says nothing while the worker is still within the threshold', async () => {
    expect(quietFor({ alive: true, lastStepAt: at(1_000_000) }, 1_000_000 + 60_000)).toBe('');
  });

  it('reports the silence in whole minutes once it is worth mentioning', async () => {
    const now = 1_000_000 + QUIET_AFTER_MS + 60_000;
    expect(quietFor({ alive: true, lastStepAt: at(1_000_000) }, now)).toBe('11m');
  });

  it('counts from the spawn when the worker has never called the tracker — the worst case', async () => {
    const now = 1_000_000 + QUIET_AFTER_MS;
    expect(quietFor({ alive: true, startedAt: at(1_000_000) }, now)).toBe('10m');
  });

  it('never warns about a worker that has already exited', async () => {
    const now = 1_000_000 + QUIET_AFTER_MS * 5;
    expect(quietFor({ alive: false, lastStepAt: at(1_000_000) }, now)).toBe('');
  });

  // USER REPORT, 2026-09-17: a task worker 13m 45s into its run was labelled "quiet 17m".
  it('never reports a silence older than the worker itself', async () => {
    const spawn = 2_000_000;
    const now = spawn + QUIET_AFTER_MS + 60_000;
    // A step stamp from BEFORE the spawn belongs to the previous run under this lane name.
    expect(
      quietFor({ alive: true, lastStepAt: at(spawn - 10 * 60_000), startedAt: at(spawn) }, now),
    ).toBe('11m');
  });

  it('still prefers the step stamp once the worker has actually called the tracker', async () => {
    const spawn = 2_000_000;
    const now = spawn + QUIET_AFTER_MS * 2;
    expect(
      quietFor({ alive: true, lastStepAt: at(spawn + QUIET_AFTER_MS), startedAt: at(spawn) }, now),
    ).toBe('10m');
  });
});

describe('the triage lane’s steps in the reader’s words', () => {
  it('says what a triage worker is doing instead of naming the page', async () => {
    expect(stepMessage({ page: 'triage' })).toBe('reading the message');
    expect(stepMessage({ page: 'capture' })).toBe('filing a task');
    expect(stepMessage({ page: 'fulfillment' })).toBe('marking the message addressed');
  });
});

describe('the message a triage worker is on', () => {
  beforeEach(() => resetAgents());

  it('stays on the row through the later updates of the run, and is gone on the next run', async () => {
    const triageMessage = { id: 'message:ub8', text: 'status is not clear' };
    applyWorkerUpdate({ agent: 'worker-triage', lane: 'triage', state: 'starting', message: 'spawning', triageMessage });
    applyWorkerUpdate({
      agent: 'worker-triage',
      lane: 'triage',
      state: 'working',
      message: stepMessage({ page: 'capture' }),
      step: { page: 'capture', at: new Date().toISOString() },
    });
    expect(liveAgents()).toMatchObject([{ briefed: 'filing a task', message: triageMessage }]);

    applyWorkerUpdate({ agent: 'worker-triage', lane: 'triage', state: 'starting', message: 'spawning' });
    expect(liveAgents()[0]?.message).toBeUndefined();
  });
});
