import type { Surreal } from 'surrealdb';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TaskRecord } from './schema.ts';
import { createMemDb } from './engine.ts';
import { getTask, insertTask, setTaskState } from './tasks.ts';

const NO_EMBED = { embedding: Array.from({ length: 384 }, () => 0) };

let db: Surreal;
beforeEach(async () => {
  ({ db } = await createMemDb(`completed_${Date.now()}_${Math.random().toString(36).slice(2)}`));
});
afterEach(async () => {
  await db.close();
});

const mk = (fields: Partial<TaskRecord> & { title: string }): Promise<TaskRecord> =>
  insertTask(db, { summary: fields.title, ...fields } as never, NO_EMBED);

const stamp = async (task: TaskRecord): Promise<string | undefined> =>
  (await getTask(db, task.id))?.completed_at?.toString();

describe('completed_at', () => {
  it('is unset while a task is live', async () => {
    const task = await mk({ title: 'live', state: 'open' });
    await setTaskState(db, task.id, 'in_progress');
    expect(await stamp(task)).toBeUndefined();
  });

  it('is stamped when the task enters done, and kept through archive', async () => {
    const task = await mk({ title: 'finish', state: 'in_progress' });
    await setTaskState(db, task.id, 'done');
    const done = await stamp(task);
    expect(done).toBeDefined();
    await setTaskState(db, task.id, 'archived');
    expect(await stamp(task)).toBe(done);
  });

  it('is not moved by a later write to a done task', async () => {
    const task = await mk({ title: 'finish', state: 'in_progress' });
    await setTaskState(db, task.id, 'done');
    const done = await stamp(task);
    await db.query('UPDATE $id SET summary = "renamed"', { id: task.id });
    expect(await stamp(task)).toBe(done);
  });

  it('is cleared when the task is reopened', async () => {
    const task = await mk({ title: 'reopen', state: 'in_progress' });
    await setTaskState(db, task.id, 'done');
    await setTaskState(db, task.id, 'open');
    expect(await stamp(task)).toBeUndefined();
  });

  it('keeps the stamp a row is created with', async () => {
    const at = new Date('2026-01-02T03:04:05Z');
    const task = await mk({ title: 'copied', state: 'done', completed_at: at } as never);
    expect(new Date((await stamp(task)) ?? '').toISOString()).toBe(at.toISOString());
  });
});
