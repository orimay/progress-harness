import type { Surreal } from 'surrealdb';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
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
import {
  claudeTranscriptPath,
  markContext,
  planSession,
  sessionsPath,
} from './worker-sessions.ts';

/**
 * A FALLBACK RUN GIVES WAY TO A STEP AHEAD OF IT THE MOMENT THAT STEP HAS TOKENS AGAIN.
 *
 * USER MESSAGE, 2026-09-25: "if we have a task running on a fallback model, and a model that has a
 * higher priority wakes up (tokens are available again), the current model must stop and the
 * prioritized model must continue the same session right away. If a model runs out of tokens, it
 * needs to stop and hand over the session to the next available fallback model. So session
 * remains, progress remains, as if model switch never took place".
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
  defaultModel: 'x',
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
async function until(cond: () => boolean, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline && !cond()) await settle(25);
}

describe('one task across a cap and a reset keeps one session', () => {
  let db: Surreal;
  let sup: undefined | { stop: () => Promise<void> };
  let root: string;
  let home: string;

  beforeEach(async () => {
    ({ db } = await createMemDb(`harness-preempt_${Date.now()}`));
    root = mkdtempSync(join(tmpdir(), 'ph-preempt-root-'));
    home = mkdtempSync(join(tmpdir(), 'ph-preempt-home-'));
    mkdirSync(join(root, '.guide'));
  });

  afterEach(async () => {
    await sup?.stop();
    sup = undefined;
    await db.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  it('hands over on a cap, gives the session back on the reset, and never starts a second one', async () => {
    const task = await insertTask(db, { title: 'long task', summary: 's' }, NO_EMBED);
    const clock = { now: Date.now() };
    const configDir = (a: WorkerAssignment) => join(home, a.profile.name);
    const served: { model: string; task: string; resumed: boolean; sessionId: string }[] = [];
    // The running worker, as `index.ts` tracks it (`taskRunning`) — `end` is the process exiting.
    let running: undefined | { assignment: WorkerAssignment; end: (how: TaskSpawn) => void };
    const preempted = new Set<string>();

    // The task lane's spawn as `index.ts` writes it, with the CLI played here: the real
    // `pickFor` over a real chain and the real `planSession` over a real `.guide/`.
    const spawn = async (t: TaskRecord): Promise<TaskSpawn> => {
      const asg = pickFor(pickArgs(clock.now)).assignment;
      if (!asg) return TaskSpawn.skipped;
      const taskId = String(t.id);
      const plan = await planSession({
        root,
        role: 'task',
        task: taskId,
        configDir: configDir(asg),
        resume: t.state === 'in_progress',
        continueSessions: true,
        home,
      });
      served.push({ model: asg.model, task: taskId, resumed: plan.resumed, sessionId: plan.sessionId });
      // The CLI: calls `start`, and appends to the transcript of the session it runs.
      await updateTaskFields(db, t.id, { state: 'in_progress' }, NO_EMBED);
      const transcript = claudeTranscriptPath(configDir(asg), root, plan.sessionId, home);
      mkdirSync(dirname(transcript), { recursive: true });
      writeFileSync(
        transcript,
        `${existsSync(transcript) ? readFileSync(transcript, 'utf8') : ''}${JSON.stringify({ type: 'assistant', model: asg.model })}\n`,
      );
      // `runWorker` on exit: the run was metered short, so it may be continued.
      markContext(root, 'task', taskId, 40_000);
      if (asg.model === 'claude-opus-5-5' && served.length === 1) {
        // Opus runs out of tokens mid-task: held, and the lane goes round to the stand-in.
        capOpus(clock.now);
        return pickFor(pickArgs(clock.now)).assignment ? TaskSpawn.rerouted : TaskSpawn.skipped;
      }
      if (asg.model === 'claude-opus-5-5') {
        await updateTaskFields(db, t.id, { state: 'done' }, NO_EMBED);
        return TaskSpawn.worked;
      }
      // The stand-in keeps working until something stops it.
      const how = await new Promise<TaskSpawn>(end => (running = { assignment: asg, end }));
      running = undefined;
      return preempted.delete(taskId) ? TaskSpawn.rerouted : how;
    };
    // `preemptStandIn` as `index.ts` writes it, with `stopWorkersFor` being the process exiting.
    const preempt = () => {
      const run = running;
      if (!run) return;
      const to = outrankingPick({
        ...pickArgs(clock.now),
        running: { profile: run.assignment.profile.name, model: run.assignment.model },
      });
      if (!to) return;
      preempted.add(String(task.id));
      run.end(TaskSpawn.worked);
    };

    const s = createTaskSupervisor({ connect: () => Promise.resolve(db), spawn });
    sup = s;
    s.start();

    // Opus capped, sonnet took over at once, on the same session.
    await until(() => running !== undefined);
    expect(served.map(r => r.model)).toEqual(['claude-opus-5-5', 'claude-sonnet-5']);

    // A wake before the reset changes nothing: the stand-in keeps running.
    preempt();
    await settle(200);
    expect(running).toBeDefined();
    expect(served).toHaveLength(2);

    // Opus's cap resets (`scheduleLimitWake` fires and calls `preemptStandIn`).
    clock.now = limitHold('personal', 'claude-opus-5-5', clock.now)!.until + 1_000;
    preempt();
    await until(() => served.length === 3);
    await settle(200);

    expect(served.map(r => r.model)).toEqual([
      'claude-opus-5-5',
      'claude-sonnet-5',
      'claude-opus-5-5',
    ]);
    expect(served.every(r => r.task === String(task.id))).toBe(true);
    expect(served.map(r => r.resumed)).toEqual([false, true, true]);
    expect(new Set(served.map(r => r.sessionId)).size).toBe(1);
    // One record, and the conversation opus resumed holds every turn, sonnet's included.
    const store = JSON.parse(readFileSync(sessionsPath(root), 'utf8')) as Record<string, unknown>;
    expect(Object.keys(store)).toEqual([`task:${String(task.id)}`]);
    const turns = readFileSync(
      claudeTranscriptPath(join(home, 'personal'), root, served[0].sessionId, home),
      'utf8',
    )
      .split('\n')
      .filter(Boolean)
      .map(l => (JSON.parse(l) as { model: string }).model);
    expect(turns).toEqual(['claude-opus-5-5', 'claude-sonnet-5', 'claude-opus-5-5']);
    expect((await getTask(db, task.id))?.state).toBe('done');
  });
});

describe('the host is wired to preempt', () => {
  const src = readFileSync(join(import.meta.dirname, 'index.ts'), 'utf8');

  it('checks the running task worker every time a cap resets', () => {
    expect(src).toMatch(/limitWake = setTimeout\([\s\S]*?void preemptStandIn\(s\);/);
    expect(src).toMatch(/async function preemptStandIn\(s: FolderSession\)[\s\S]*?stopWorkersFor\(run\.taskId, 'task'\)/);
  });

  it('tracks the task worker for the length of its run', () => {
    expect(src).toMatch(/taskRunning = running;\s*const worked = await runWorker\(/);
  });

  it('reads a preempted run back as `rerouted`, with nothing judged', () => {
    const read = src.slice(src.indexOf('async function readTaskRun('));
    expect(read).toMatch(/const outranked = s\.preempted\.delete\(taskId\);/);
    expect(read).toMatch(/if \(outranked\) return TaskSpawn\.rerouted;\s*const outcome = spawnFor/);
  });
});
