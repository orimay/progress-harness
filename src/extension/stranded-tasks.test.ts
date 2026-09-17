/**
 * The rule these pin down: a hold is released only when the holder is one of OUR dead workers, and
 * only from `in_progress` — every other state belongs to a lane that is still owed its turn, and
 * every task we did not spawn a worker for may be somebody else's live session on the same store.
 */
import type { Surreal } from 'surrealdb';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TaskRecord } from '../tracker/db/schema.ts';
import { createMemDb } from '../tracker/db/engine.ts';
import { shortId } from '../tracker/db/schema.ts';
import { insertTask, setTaskState } from '../tracker/db/tasks.ts';
import { releaseStrandedTasks } from './stranded-tasks.ts';

const ZERO_EMBEDDING = new Array<number>(384).fill(0);

let db: Surreal;

beforeEach(async () => {
  ({ db } = await createMemDb());
});
afterEach(async () => {
  await db.close();
});

async function seed(title: string): Promise<TaskRecord> {
  return insertTask(
    db,
    { title, summary: title, verify: 'says so' },
    { embedding: ZERO_EMBEDDING },
  );
}

async function stateOf(task: TaskRecord): Promise<string> {
  const [rows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id: task.id });
  return rows?.[0]?.state ?? '(gone)';
}

describe('releasing tasks whose worker is gone', () => {
  it('hands a held task back to the pool and says so in its work log', async () => {
    const task = await seed('the task the dead worker was holding');
    await setTaskState(db, task.id, 'in_progress');

    const released = await releaseStrandedTasks(db, [shortId(task.id)]);
    expect(released).toEqual([
      { id: shortId(task.id), title: 'the task the dead worker was holding' },
    ]);
    expect(await stateOf(task)).toBe('open');

    const [rows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id: task.id });
    const log = rows?.[0]?.work_log ?? [];
    // The next worker reads the log to find where it stands; "the last attempt was cut off" is the
    // one thing it cannot work out for itself.
    expect(log.at(-1)).toContain('released back to the pool');
  });

  it('leaves a task that is not `in_progress` exactly where it is', async () => {
    const open = await seed('nobody was holding this');
    const checking = await seed('a validator owns this one');
    await setTaskState(db, checking.id, 'validating');

    const released = await releaseStrandedTasks(db, [shortId(open.id), shortId(checking.id)]);
    expect(released).toEqual([]);
    expect(await stateOf(open)).toBe('open');
    expect(await stateOf(checking)).toBe('validating');
  });

  it('ignores a subject that is not a task at all — a triage worker holds a message', async () => {
    await expect(releaseStrandedTasks(db, ['nosuchidatall'])).resolves.toEqual([]);
  });

  it('releases each task once, however many claims named it', async () => {
    const task = await seed('named twice');
    await setTaskState(db, task.id, 'in_progress');
    const sid = shortId(task.id);
    expect(await releaseStrandedTasks(db, [sid, sid])).toHaveLength(1);
  });
});
