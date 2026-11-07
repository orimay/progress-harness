// oxlint-disable typescript/require-await -- the spawn stand-in is `async` because the port is
import type { Surreal } from 'surrealdb';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { WorkerOutcome } from './agent-runtime.ts';
import type { AdoptedClaim, AdoptedRun } from './worker-registry.ts';
import { createMemDb } from '../tracker/db/engine.ts';
import { insertTask, updateTaskFields } from '../tracker/db/tasks.ts';
import { type HarnessContext, runAdoptedWorker, type WorkerUpdate } from './harness.ts';
import { createTaskSupervisor, TaskSpawn, TaskState } from './task-supervisor.ts';
import { slow } from '../test-scale.ts';

/**
 * A reload leaves the previous window's task worker running, and this window takes it over
 * (`adoptForeignWorkers`). The task lane must treat that run as its one worker: show it on the board
 * with its subject, start nobody beside it, and serve the next task only once it has ended.
 */

const NO_EMBED = { embedding: Array.from({ length: 384 }, () => 0) };

function settle(ms = 400): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function until(cond: () => boolean, ms = slow(5_000)): Promise<void> {
  const deadline = Date.now() + slow(ms);
  while (Date.now() < deadline) {
    if (cond()) return;
    await settle(25);
  }
}

const SUBJECT = 'task:adoptedtask00000001';

const CLAIM: AdoptedClaim = {
  instance: 'h-this-window',
  pid: 424242,
  role: 'task',
  subject: SUBJECT,
  runDir: '/tmp/ph-worker-adopted',
  command: 'claude',
  startedAt: new Date().toISOString(),
};

const OUTCOME: WorkerOutcome = {
  stepOut: '',
  workedTaskId: SUBJECT,
  footprint: 'ended',
  steps: [],
  stdoutTail: '',
  stderrTail: '',
  ended: 'exited, exit code unknown; nothing on stderr and nothing on stdout',
  code: null,
  canceled: false,
  durationMs: 1_000,
  log: [],
};

let db: Surreal;

beforeEach(async () => {
  ({ db } = await createMemDb(`harness-adopted-lane_${Date.now()}`));
});

afterEach(async () => {
  await db.close();
});

describe('a worker taken over from a previous window runs as its lane’s one worker', () => {
  it('shows it on its subject, starts nobody beside it, and serves the next task after it ends', async () => {
    const next = await insertTask(db, { title: 'next open task', summary: 'next' }, NO_EMBED);

    const updates: WorkerUpdate[] = [];
    const ctx: HarnessContext = {
      askTool: 'test',
      assignments: {},
      guideCliBin: '',
      nodeBin: '',
      projectRoot: '',
      onUpdate: u => updates.push(u),
    };
    let endAdopted: (out: WorkerOutcome) => void = () => undefined;
    const adoptedClaims: AdoptedClaim[] = [];
    const adopt = (claim: AdoptedClaim) => {
      adoptedClaims.push(claim);
      return () => new Promise<WorkerOutcome>(resolve => (endAdopted = resolve));
    };
    let pending: AdoptedClaim[] = [CLAIM];
    const takeAdopted = (): AdoptedRun | undefined => {
      const [claim] = pending;
      if (!claim) return undefined;
      pending = [];
      return { subject: claim.subject, done: runAdoptedWorker(ctx, claim, adopt) };
    };

    const spawned: string[] = [];
    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      adopted: takeAdopted,
      spawn: async task => {
        spawned.push(String(task.id));
        await updateTaskFields(db, task.id as never, { state: 'done' }, NO_EMBED);
        return TaskSpawn.worked;
      },
    });
    sup.start();

    await until(() => adoptedClaims.length === 1 && updates.length > 0);
    expect(adoptedClaims).toEqual([CLAIM]);
    expect(updates).toContainEqual(
      expect.objectContaining({
        lane: 'task',
        taskId: SUBJECT,
        state: 'working',
        startedAt: CLAIM.startedAt,
        message: expect.stringContaining(SUBJECT),
      }),
    );

    // Pending: the lane is working on the adopted run, and the open task behind it waits.
    await settle(500);
    expect(sup.state()).toBe(TaskState.working);
    expect(spawned).toEqual([]);

    endAdopted(OUTCOME);
    await until(() => spawned.length === 1);
    expect(spawned).toEqual([String(next.id)]);
    expect(updates).toContainEqual(
      expect.objectContaining({ lane: 'task', taskId: SUBJECT, state: 'returned' }),
    );

    await sup.stop();
  });
});
