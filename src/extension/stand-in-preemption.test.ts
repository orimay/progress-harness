import type { Surreal } from 'surrealdb';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { LaneStep, Profile } from '../shared/protocol.ts';
import type { TaskRecord } from '../tracker/db/schema.ts';
import { createMemDb } from '../tracker/db/engine.ts';
import { getTask, insertTask, updateTaskFields } from '../tracker/db/tasks.ts';
import type { WorkerAssignment } from './harness.ts';
import {
  clearAllSessionLimits,
  limitHold,
  noteSessionLimit,
  outrankingPick,
  pickFor,
} from './session-limit.ts';
import { createTaskSupervisor, TaskSpawn } from './task-supervisor.ts';
import { slow } from '../test-scale.ts';

/**
 * A FALLBACK RUN GIVES WAY TO A STEP AHEAD OF IT ONCE THAT STEP HAS TOKENS AGAIN.
 *
 * USER MESSAGE, 2026-09-25: "if we have a task running on a fallback model, and a model that has a
 * higher priority wakes up (tokens are available again), the current model must stop and the
 * prioritized model must continue the same session right away. If a model runs out of tokens, it
 * needs to stop and hand over the session to the next available fallback model. So session
 * remains, progress remains, as if model switch never took place".
 *
 * USER MESSAGE, 2026-10-13: not mid-chunk — the stand-in runs on until its next progress log, and
 * the returning model picks the work up from there.
 */

const PERSONAL: Profile = { name: 'personal', backend: 'claude', models: [] };
const WORK: Profile = { name: 'work', backend: 'claude', models: [] };
const PROFILES = [PERSONAL, WORK];
const CHAIN: LaneStep[] = [
  { profile: 'personal', model: 'claude-opus-5-5' },
  { profile: 'work', model: 'claude-sonnet-5' },
];
const pickArgs = (now: number) => ({
  role: 'task' as const,
  steps: CHAIN,
  profiles: PROFILES,
  now,
});
const capOpus = (now: number) =>
  noteSessionLimit({
    profile: 'personal',
    model: 'claude-opus-5-5',
    limit: { kind: 'rate', raw: 'Rate limit exceeded', resetsAt: now + 120_000 },
    now,
  });

beforeEach(() => clearAllSessionLimits());
afterEach(() => clearAllSessionLimits());

describe('outrankingPick', () => {
  it('leaves a fallback run alone while the step ahead of it is still capped', () => {
    const now = Date.now();
    capOpus(now);
    const running = { profile: 'work', model: 'claude-sonnet-5' };
    expect(outrankingPick({ ...pickArgs(now), running })).toBeUndefined();
  });

  it('names the step ahead once its cap has reset', () => {
    const now = Date.now();
    const hold = capOpus(now);
    const running = { profile: 'work', model: 'claude-sonnet-5' };
    const to = outrankingPick({ ...pickArgs(hold.until + 1_000), running });
    expect(to?.profile.name).toBe('personal');
    expect(to?.model).toBe('claude-opus-5-5');
  });

  it('never moves a run that is already on the first step', () => {
    const running = { profile: 'personal', model: 'claude-opus-5-5' };
    expect(outrankingPick({ ...pickArgs(Date.now()), running })).toBeUndefined();
  });
});

/** Fixed zero vector on the schema's 384 dimensions — keeps these cases off the real embedder. */
const NO_EMBED = { embedding: Array.from({ length: 384 }, () => 0) };

const settle = (ms = 60) => new Promise<void>(resolve => setTimeout(resolve, ms));
async function until(cond: () => boolean, ms = slow(5_000)): Promise<void> {
  const deadline = Date.now() + slow(ms);
  while (Date.now() < deadline && !cond()) await settle(25);
}

describe('one task across a cap and a reset', () => {
  let db: Surreal;
  let sup: undefined | { stop: () => Promise<void> };
  let root: string;

  beforeEach(async () => {
    ({ db } = await createMemDb(`harness-preempt_${Date.now()}`));
    root = mkdtempSync(join(tmpdir(), 'ph-preempt-root-'));
    mkdirSync(join(root, '.guide'));
  });

  afterEach(async () => {
    await sup?.stop();
    sup = undefined;
    await db.close();
    rmSync(root, { recursive: true, force: true });
  });

  /** The task lane as `index.ts` runs it, with the CLI played here: the real `pickFor` over a real
   *  chain, `preemptStandIn` marking the switch, `switchAtProgressLog` making it. */
  async function lane() {
    const task = await insertTask(db, { title: 'long task', summary: 's' }, NO_EMBED);
    const clock = { now: Date.now() };
    const served: { model: string; task: string }[] = [];
    // The running worker, as `index.ts` tracks it (`taskRunning`) — `end` is the process exiting.
    let running:
      | undefined
      | { assignment: WorkerAssignment; end: (how: TaskSpawn) => void; pendingSwitch?: boolean };
    const preempted = new Set<string>();
    const stops: string[] = [];

    const spawn = async (t: TaskRecord): Promise<TaskSpawn> => {
      const asg = pickFor(pickArgs(clock.now)).assignment;
      if (!asg) return TaskSpawn.skipped;
      const taskId = String(t.id);
      served.push({ model: asg.model, task: taskId });
      // The CLI: calls `start`.
      await updateTaskFields(db, t.id, { state: 'in_progress' }, NO_EMBED);
      if (asg.model === 'claude-opus-5-5' && served.length === 1) {
        // Opus runs out of tokens mid-task: held, and the lane goes round to the stand-in.
        capOpus(clock.now);
        return pickFor(pickArgs(clock.now)).assignment ? TaskSpawn.rerouted : TaskSpawn.skipped;
      }
      if (asg.model === 'claude-opus-5-5') {
        await updateTaskFields(db, t.id, { state: 'done' }, NO_EMBED);
        return TaskSpawn.worked;
      }
      // The stand-in keeps working until something stops it, or it ends on its own.
      const how = await new Promise<TaskSpawn>(end => (running = { assignment: asg, end }));
      running = undefined;
      return preempted.delete(taskId) ? TaskSpawn.rerouted : how;
    };
    const ahead = () => {
      const run = running!;
      return outrankingPick({
        ...pickArgs(clock.now),
        running: { profile: run.assignment.profile.name, model: run.assignment.model },
      });
    };
    // `preemptStandIn`: marks the switch, stops nothing.
    const preempt = () => {
      if (!running || running.pendingSwitch || !ahead()) return;
      running.pendingSwitch = true;
    };
    // `switchAtProgressLog`: the worker's next `guide step` call, as `onStep` hands it over.
    const logStep = (page: string) => {
      const run = running;
      if (!run?.pendingSwitch || page !== 'progress') return;
      run.pendingSwitch = false;
      if (!ahead()) return;
      preempted.add(String(task.id));
      stops.push(String(task.id));
      run.end(TaskSpawn.worked);
    };

    const s = createTaskSupervisor({ connect: () => Promise.resolve(db), spawn });
    sup = s;
    s.start();

    // Opus capped, sonnet took over at once.
    await until(() => running !== undefined);
    expect(served.map(r => r.model)).toEqual(['claude-opus-5-5', 'claude-sonnet-5']);

    // A wake before the reset changes nothing: the stand-in keeps running.
    preempt();
    await settle(200);
    expect(running?.pendingSwitch).toBeUndefined();
    expect(served).toHaveLength(2);

    // Opus's cap resets (`scheduleLimitWake` fires and calls `preemptStandIn`).
    clock.now = limitHold('personal', 'claude-opus-5-5', clock.now)!.until + 1_000;
    preempt();
    await settle(200);
    // Not stopped mid-chunk: the switch only waits.
    expect(running).toBeDefined();
    expect(running?.pendingSwitch).toBe(true);
    expect(served).toHaveLength(2);
    return { task, served, stops, logStep, running: () => running };
  }

  it('lets the stand-in run on after a reset until its next progress log, then hands back', async () => {
    const { task, served, stops, logStep, running } = await lane();

    // A step call that is not a progress log does not trigger it.
    logStep('show');
    await settle(200);
    expect(running()).toBeDefined();
    expect(served).toHaveLength(2);

    // The progress log lands: now the stand-in gives way, and opus continues the task.
    logStep('progress');
    await until(() => served.length === 3);
    await settle(200);

    expect(stops).toEqual([String(task.id)]);
    expect(served.map(r => r.model)).toEqual([
      'claude-opus-5-5',
      'claude-sonnet-5',
      'claude-opus-5-5',
    ]);
    expect(served.every(r => r.task === String(task.id))).toBe(true);
    expect((await getTask(db, task.id))?.state).toBe('done');
  });

  it('never stops a stand-in whose run ends before another progress log', async () => {
    const { task, served, stops, running } = await lane();

    // The stand-in finishes the task and exits on its own, with the switch still pending.
    await updateTaskFields(db, task.id, { state: 'done' }, NO_EMBED);
    running()!.end(TaskSpawn.worked);
    await settle(300);

    expect(stops).toEqual([]);
    expect(served.map(r => r.model)).toEqual(['claude-opus-5-5', 'claude-sonnet-5']);
    expect((await getTask(db, task.id))?.state).toBe('done');
  });
});

describe('the host is wired to preempt', () => {
  const src = readFileSync(join(import.meta.dirname, 'index.ts'), 'utf8');

  it('checks the running task worker every time a cap resets', () => {
    expect(src).toMatch(/limitWake = setTimeout\([\s\S]*?void preemptStandIn\(s\);/);
  });

  it('marks the switch on a reset and makes it on the next progress log only', () => {
    const mark = src.slice(src.indexOf('async function preemptStandIn('), src.indexOf('async function stepAheadOf('));
    expect(mark).toMatch(/run\.pendingSwitch = true;/);
    expect(mark).toMatch(/waiting on the running worker's next progress log/);
    expect(mark).not.toMatch(/stopWorkersFor/);
    const make = src.slice(src.indexOf('async function switchAtProgressLog('));
    expect(make).toMatch(/step\.page !== 'progress'/);
    expect(make).toMatch(/after its progress log: \$\{to\.profile\.name\} \(\$\{to\.model\}\) takes over/);
    expect(make).toMatch(/s\.preempted\.add\(run\.taskId\);[\s\S]*?stopWorkersFor\(run\.taskId, 'task'\)/);
    expect(src).toMatch(/if \(upd\.lane === 'task' && upd\.step\) void switchAtProgressLog\(s, upd\.step, upd\.taskId\);/);
  });

  it('tracks the task worker for the length of its run', () => {
    expect(src).toMatch(/const running = s\.taskRuns\.start\([^;]*\);\s*const worked = await runWorker\(/);
  });

  it('reads a preempted run back as `rerouted`, with nothing judged', () => {
    const read = src.slice(src.indexOf('async function readTaskRun('));
    expect(read).toMatch(/const outranked = s\.preempted\.delete\(taskId\);/);
    expect(read).toMatch(/if \(outranked\) return TaskSpawn\.rerouted;\s*const outcome = spawnFor/);
  });
});
