// oxlint-disable typescript/require-await -- the spawn stand-in is `async` because the port is
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Surreal } from 'surrealdb';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { WorkerOutcome } from './agent-runtime.ts';
import type { AdoptedClaim } from './worker-registry.ts';
import { createMemDb } from '../tracker/db/engine.ts';
import { insertTask, updateTaskFields } from '../tracker/db/tasks.ts';
import { createAdoptedWorkers } from './adopted-workers.ts';
import { applyWorkerUpdate, liveAgents, resetAgents } from './agents.ts';
import { type HarnessContext, runAdoptedWorker, type WorkerResult } from './harness.ts';
import { createTaskSupervisor, TaskSpawn } from './task-supervisor.ts';

/**
 * A reload on 2026-09-25 took over three live workers, and the window opened paused: the board
 * showed none of them, Stop killed them but left them adopted, and on Continue each lane took over a
 * dead worker that the judge then read as a silent run. See `adopted-workers.ts`.
 */

const NO_EMBED = { embedding: Array.from({ length: 384 }, () => 0) };

function settle(ms = 400): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function until(cond: () => boolean, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (cond()) return;
    await settle(25);
  }
}

const SUBJECT = 'task:adoptedtask00000002';

/** The folder the lanes under test serve. `CLAIM` names no root, which every folder counts as its own. */
const ROOT = '/tmp/ph-adopted-root';

const CLAIM: AdoptedClaim = {
  instance: 'h-this-window',
  pid: 424243,
  role: 'task',
  subject: SUBJECT,
  runDir: '/tmp/ph-worker-adopted',
  command: 'claude',
  startedAt: new Date().toISOString(),
};

const OUTCOME: WorkerOutcome = {
  stepOut: '',
  workedTaskId: SUBJECT,
  footprint: 'silent',
  steps: [],
  stdoutTail: '',
  stderrTail: '',
  ended: 'exited, exit code unknown; nothing on stderr and nothing on stdout',
  code: null,
  canceled: false,
  durationMs: 1_000,
  log: [],
};

/** A taken-over worker whose exit the test decides, painted onto the board's agent rows. */
function harness(alive: Set<number>) {
  const ctx: HarnessContext = {
    askTool: 'test',
    assignments: {},
    guideCliBin: '',
    nodeBin: '',
    projectRoot: '',
    onUpdate: u => applyWorkerUpdate(u),
  };
  const exits = new Map<number, (out: WorkerOutcome) => void>();
  const read: { claim: AdoptedClaim; result: WorkerResult }[] = [];
  const adopted = createAdoptedWorkers({
    watch: claim =>
      runAdoptedWorker(ctx, claim, c => () =>
        new Promise<WorkerOutcome>(resolve => exits.set(c.pid, resolve)),
      ),
    read: (claim, result) => read.push({ claim, result }),
    alive: pid => alive.has(pid),
  });
  const exit = (pid: number) => {
    alive.delete(pid);
    exits.get(pid)?.(OUTCOME);
  };
  return { adopted, read, exit };
}

let db: Surreal;

beforeEach(async () => {
  resetAgents();
  ({ db } = await createMemDb(`harness-adopted-workers_${Date.now()}`));
});

afterEach(async () => {
  resetAgents();
  await db.close();
});

function laneOn(connectDb: Surreal, adopted: ReturnType<typeof harness>['adopted']) {
  const spawned: string[] = [];
  const sup = createTaskSupervisor({
    connect: () => Promise.resolve(connectDb),
    adopted: () => adopted.take('task', ROOT),
    spawn: async task => {
      spawned.push(String(task.id));
      await updateTaskFields(connectDb, task.id as never, { state: 'done' }, NO_EMBED);
      return TaskSpawn.worked;
    },
  });
  return { sup, spawned };
}

describe('a worker taken over at activation', () => {
  it('is on the board as running on its subject while spawning is paused, and holds its lane until it exits', async () => {
    const { adopted, read, exit } = harness(new Set([CLAIM.pid]));
    adopted.adopt([CLAIM]);

    // Paused: no lane has started, and the row is already there.
    await until(() => liveAgents().length === 1);
    expect(liveAgents()).toEqual([
      expect.objectContaining({ role: 'task', alive: true, taskId: 'adoptedtask00000002' }),
    ]);

    // Continue: the lane takes the run that is already being watched and starts nobody beside it.
    const next = await insertTask(db, { title: 'next open task', summary: 'next' }, NO_EMBED);
    const { sup, spawned } = laneOn(db, adopted);
    sup.start();
    await settle(500);
    expect(spawned).toEqual([]);
    expect(adopted.pending()).toEqual([]);

    exit(CLAIM.pid);
    await until(() => spawned.length === 1);
    expect(spawned).toEqual([String(next.id)]);
    // It ended on its own, so its lane reads it.
    expect(read.map(r => r.claim.pid)).toEqual([CLAIM.pid]);
    await sup.stop();
  });

  it('is dropped by Stop: nothing is pending, a resumed lane takes nothing over, and its end is not read', async () => {
    const { adopted, read, exit } = harness(new Set([CLAIM.pid]));
    adopted.adopt([CLAIM]);
    expect(adopted.pending()).toEqual([CLAIM]);

    // What `stopWorkersNow` does with the pids `stopAllWorkers` signalled.
    adopted.drop([CLAIM.pid]);
    exit(CLAIM.pid);
    expect(adopted.pending()).toEqual([]);

    const next = await insertTask(db, { title: 'next open task', summary: 'next' }, NO_EMBED);
    const taken: unknown[] = [];
    const { sup, spawned } = laneOn(db, adopted);
    const take = adopted.take.bind(adopted);
    adopted.take = (role, root) => {
      const run = take(role, root);
      if (run) taken.push(run);
      return run;
    };
    sup.start();
    await until(() => spawned.length === 1);
    expect(taken).toEqual([]);
    expect(spawned).toEqual([String(next.id)]);
    await settle(100);
    expect(read).toEqual([]);
    await sup.stop();
  });

  it('with a dead pid is neither run by a lane nor sent to the judge', async () => {
    const alive = new Set<number>();
    const { adopted, read } = harness(alive);
    adopted.adopt([CLAIM]);
    expect(adopted.pending()).toEqual([]);
    expect(adopted.take('task', ROOT)).toBeUndefined();
    expect(liveAgents()).toEqual([]);

    // Adopted alive, dead by the time a lane asks: not handed over, and its end not read.
    const later = { ...CLAIM, pid: CLAIM.pid + 1 };
    alive.add(later.pid);
    const second = harness(alive);
    second.adopted.adopt([later]);
    alive.delete(later.pid);
    expect(second.adopted.take('task', ROOT)).toBeUndefined();
    second.exit(later.pid);
    await settle(100);
    expect(second.read).toEqual([]);
    expect(read).toEqual([]);
  });
});

describe('a worker taken over in another folder', () => {
  it("is left to that folder's lane: this folder's lane neither takes it nor counts it pending", () => {
    const elsewhere = { ...CLAIM, root: '/tmp/ph-adopted-elsewhere' };
    const { adopted } = harness(new Set([elsewhere.pid]));
    adopted.adopt([elsewhere]);
    expect(adopted.pending(ROOT)).toEqual([]);
    expect(adopted.take('task', ROOT)).toBeUndefined();
    expect(adopted.pending(elsewhere.root)).toEqual([elsewhere]);
    expect(adopted.take('task', elsewhere.root)).toBeDefined();
  });
});

describe('the host wiring', () => {
  const host = readFileSync(join(__dirname, 'index.ts'), 'utf8');
  const body = (fn: string) => host.slice(host.indexOf(fn), host.indexOf('\n}\n', host.indexOf(fn)));

  it('drops what Stop and "end other sessions" signal from the adopted workers', () => {
    for (const fn of ['async function stopWorkersNow', 'async function stopOtherSessions']) {
      expect(body(fn)).toContain('adoptedWorkers?.drop(signalled.map(w => w.pid));');
    }
  });

  it('starts watching the taken-over workers at activation, whatever the pause switch says', () => {
    expect(body('export function activate')).toContain('adoptedWorkers.adopt(adopted);');
  });
});
