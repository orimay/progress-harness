import type { Surreal } from 'surrealdb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkerClaim } from './worker-registry.ts';
import { createMemDb } from '../tracker/db/engine.ts';
import { getTask, insertTask, updateTaskFields } from '../tracker/db/tasks.ts';
import { ArgvKind } from '../tracker/argv.ts';
import { shortId } from '../tracker/display.ts';
import { runStep } from '../tracker/step.ts';
import { createTaskSupervisor, TaskSpawn } from './task-supervisor.ts';
import { slow } from '../test-scale.ts';

/**
 * Task yey570nhdgtlnqzrcet1: the task lane passes over an in-progress task another window's worker
 * holds and dispatches the next leaf — and that worker's first call, `start`, was refused with
 * "already in-progress — one task at a time" over the held task. Router and start gate must agree:
 * a task the lane served starts.
 */

const NO_EMBED = { embedding: Array.from({ length: 384 }, () => 0) };
const ENV = ['GUIDE_PROJECT_ROOT', 'GUIDE_MESSAGE_ID', 'GUIDE_TASK_ID', 'HARNESS_WORKER', 'GUIDE_ENGINE'];

let db: Surreal;
const saved: Record<string, string | undefined> = {};

beforeEach(async () => {
  for (const k of ENV) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  ({ db } = await createMemDb(`dispatch-start_${Date.now()}`));
});

afterEach(async () => {
  await db.close();
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

async function step(payload: Record<string, unknown>): Promise<{ code: number; text: string }> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(String).join(' '));
  });
  const err = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    out.push(args.map(String).join(' '));
  });
  try {
    const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
    return { code, text: out.join('\n') };
  } finally {
    log.mockRestore();
    err.mockRestore();
  }
}

/** In progress under a worker that logged a minute ago — well inside the start gate's liveness window. */
async function heldElsewhere(title: string) {
  const task = await insertTask(db, { title, summary: title, verify: 'done' }, NO_EMBED);
  await updateTaskFields(
    db,
    task.id,
    {
      state: 'in_progress',
      started_at: new Date(Date.now() - 2 * 60_000),
      work_log: [`[${new Date(Date.now() - 60_000).toISOString()}] still going`],
    } as never,
    NO_EMBED,
  );
  return task;
}

function claimOf(taskId: string): WorkerClaim {
  return {
    instance: 'another-window',
    host: 4321,
    pid: 2580,
    role: 'task',
    subject: taskId,
    command: 'claude',
    startedAt: new Date(Date.now() - 2 * 60_000).toISOString(),
  };
}

async function until(cond: () => boolean, ms = slow(5_000)): Promise<void> {
  const deadline = Date.now() + slow(ms);
  while (Date.now() < deadline && !cond()) await new Promise(r => setTimeout(r, 25));
}

describe('a task the lane dispatches is one its worker can start', () => {
  it('start succeeds on the leaf served past a task held by another window', async () => {
    const held = await heldElsewhere('window A is working this');
    const free = await insertTask(db, { title: 'nobody is on this', summary: 'free', verify: 'done' }, NO_EMBED);
    const starts: { id: string; code: number; text: string }[] = [];

    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      liveWorkers: () => [claimOf(String(held.id))],
      spawn: async task => {
        const res = await step({ page: 'start', task: shortId(task.id as never) });
        starts.push({ id: String(task.id), ...res });
        await updateTaskFields(db, task.id as never, { state: 'done' }, NO_EMBED);
        return TaskSpawn.worked;
      },
    });
    sup.start();
    await until(() => starts.length === 1);
    await sup.stop();

    expect(starts.map(s => s.id)).toEqual([String(free.id)]);
    expect(starts[0].text).not.toContain('already in-progress');
    expect(starts[0].text).toContain(`started ${shortId(free.id)}`);
    expect(starts[0].code).toBe(0);
    expect((await getTask(db, held.id))?.state).toBe('in_progress');
  });

  it('start of an OPEN task is still refused while another is in progress', async () => {
    const held = await heldElsewhere('the one in progress');
    const other = await insertTask(db, { title: 'second front', summary: 'second', verify: 'done' }, NO_EMBED);

    const res = await step({ page: 'start', task: shortId(other.id) });

    expect(res.text).toContain(`${shortId(held.id)} "`);
    expect(res.text).toContain('already in-progress — one task at a time');
    expect((await getTask(db, other.id))?.state).toBe('open');
  });

  it('start of the in-progress task itself still succeeds', async () => {
    const held = await heldElsewhere('resume me');

    const res = await step({ page: 'start', task: shortId(held.id) });

    expect(res.text).not.toContain('already in-progress');
    expect((await getTask(db, held.id))?.state).toBe('in_progress');
  });
});
