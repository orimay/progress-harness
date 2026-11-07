import type { Surreal } from 'surrealdb';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMemDb } from '../tracker/db/engine.ts';
import { insertTask, updateTaskFields } from '../tracker/db/tasks.ts';
import { createTaskSupervisor, TaskSpawn, TaskState } from './task-supervisor.ts';
import { createValidateSupervisor, ValidateSpawn, ValidateState } from './validate-supervisor.ts';
import { slow } from '../test-scale.ts';

/**
 * THE WINDOW, from the side that has to respect it. A check that cannot run in a copy runs in the
 * tree itself, and what these pin is that no lane starts a NEW worker into it — and, just as
 * importantly, that the hold ENDS on its own when the window closes, with no event to wake it.
 * A lane that held forever would be a worse bug than the noise it prevents.
 */

const NO_EMBED = { embedding: Array.from({ length: 384 }, () => 0) };

function settle(ms = 30): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function until(cond: () => boolean, ms = slow(5_000)): Promise<void> {
  const deadline = Date.now() + slow(ms);
  while (Date.now() < deadline) {
    if (cond()) return;
    await settle(20);
  }
}

let db: Surreal;

beforeEach(async () => {
  ({ db } = await createMemDb(`harness-exclusive_${Date.now()}`));
});

afterEach(async () => {
  await db.close();
});

describe('the task lane and an exclusive check', () => {
  it('starts nobody while the window is open, and starts the moment it closes', async () => {
    await insertTask(db, { title: 'a task waiting on the window', summary: 'waiting' }, NO_EMBED);
    let open = true;
    const seen: string[] = [];

    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      exclusiveHold: () => (open ? { cmd: 'docker compose up -d && npm test' } : null),
      exclusiveRecheckMs: 20,
      spawn: async task => {
        seen.push(String(task.id));
        await updateTaskFields(db, task.id as never, { state: 'done' }, NO_EMBED);
        return TaskSpawn.worked;
      },
    });
    sup.start();

    await until(() => sup.state() === TaskState.held);
    expect(sup.state()).toBe(TaskState.held);
    expect(seen).toEqual([]);

    open = false;
    // Nothing is published when a check finishes — only the lane's own re-look ends the hold.
    await until(() => seen.length === 1);
    expect(seen).toHaveLength(1);

    await sup.stop();
  });

  it('says WHICH check is holding it, so a human reading the board is not guessing', async () => {
    await insertTask(db, { title: 'another waiting task', summary: 'waiting' }, NO_EMBED);
    const details: string[] = [];

    const sup = createTaskSupervisor({
      connect: () => Promise.resolve(db),
      exclusiveHold: () => ({ cmd: 'pnpm e2e --headed' }),
      exclusiveRecheckMs: 20,
      onState: (state, detail) => {
        if (state === TaskState.held) details.push(detail);
      },
      spawn: () => Promise.resolve(TaskSpawn.worked),
    });
    sup.start();

    await until(() => details.length > 0);
    expect(details[0]).toContain('pnpm e2e --headed');
    await sup.stop();
  });
});

describe('the validate lane and an exclusive check', () => {
  it('holds its next validator too — a verdict on a tree being edited is not a verdict', async () => {
    let open = true;
    const seen: string[] = [];

    const sup = createValidateSupervisor({
      exclusiveHold: () => (open ? { cmd: 'docker compose up -d && npm test' } : null),
      exclusiveRecheckMs: 20,
      spawn: taskId => {
        seen.push(taskId);
        return Promise.resolve(ValidateSpawn.worked);
      },
    });
    sup.start();
    sup.enqueue('task:abc');

    await until(() => sup.state() === ValidateState.held);
    expect(seen).toEqual([]);

    open = false;
    await until(() => seen.length === 1);
    expect(seen).toEqual(['task:abc']);

    await sup.stop();
  });
});
