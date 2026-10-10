import type { Surreal } from 'surrealdb';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMemDb } from './engine.ts';
import type { TaskRecord } from './schema.ts';
import {
  addBlockers,
  archiveAllDone,
  completeTask,
  deleteTaskDeep,
  getTask,
  insertTask,
  nextLeaf,
  setTaskState,
} from './tasks.ts';

/**
 * User ruling (question `qpbcaa3` on `n465r8su7y7s3xzg92z1`): a `depends` edge stays stored after
 * its blocker is done, so a reopened blocker blocks its dependants again with no new `depends`.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);

describe('depends edge across blocker completion', () => {
  let db: Surreal;

  beforeEach(async () => {
    ({ db } = await createMemDb());
  });

  afterEach(async () => {
    await db.close();
  });

  const add = (title: string): Promise<TaskRecord> =>
    insertTask(db, { title, summary: title }, { embedding: ZERO_EMBEDDING });
  const edgesOf = async (t: TaskRecord): Promise<string[]> =>
    ((await getTask(db, t.id))?.blocked_by ?? []).map(String);
  const servable = async (
    t: TaskRecord,
    blocker: TaskRecord,
  ): Promise<boolean> => {
    const leaf = await nextLeaf(
      db,
      c => c.id.toString() === blocker.id.toString(),
    );
    return leaf?.id.toString() === t.id.toString();
  };

  it('keeps the edge on completion, frees the dependant, and blocks it again on reopen', async () => {
    const blocker = await add('Blocker');
    const dependant = await add('Dependant');
    await addBlockers(db, dependant.id, [blocker.id]);
    expect(await servable(dependant, blocker)).toBe(false);

    const receipt = await completeTask(db, blocker.id);
    expect(receipt.unblocked.map(t => t.id.toString())).toEqual([
      dependant.id.toString(),
    ]);
    expect(await edgesOf(dependant)).toEqual([blocker.id.toString()]);
    expect(await servable(dependant, blocker)).toBe(true);

    await completeTask(db, blocker.id);
    expect((await getTask(db, blocker.id))?.state).toBe('done');
    expect(await edgesOf(dependant)).toEqual([blocker.id.toString()]);
    expect(await servable(dependant, blocker)).toBe(true);

    await setTaskState(db, blocker.id, 'open');
    expect(await servable(dependant, blocker)).toBe(false);
  });

  it('does not report a dependant still waiting on another open blocker', async () => {
    const blocker = await add('Blocker');
    const other = await add('Other blocker');
    const dependant = await add('Dependant');
    await addBlockers(db, dependant.id, [blocker.id, other.id]);

    const receipt = await completeTask(db, blocker.id);
    expect(receipt.unblocked).toEqual([]);
  });

  it('removes the edge when the blocker is archived, one by one or in bulk', async () => {
    const single = await add('Archived alone');
    const bulk = await add('Archived in bulk');
    const dependant = await add('Dependant');
    await addBlockers(db, dependant.id, [single.id, bulk.id]);

    await setTaskState(db, single.id, 'archived');
    expect(await edgesOf(dependant)).toEqual([bulk.id.toString()]);

    await setTaskState(db, bulk.id, 'done');
    await archiveAllDone(db);
    expect(await edgesOf(dependant)).toEqual([]);
  });

  it('removes the edge when the blocker is deleted', async () => {
    const blocker = await add('Blocker');
    const dependant = await add('Dependant');
    await addBlockers(db, dependant.id, [blocker.id]);

    const result = await deleteTaskDeep(db, blocker.id);
    expect(result.unblocked).toEqual([dependant.id.toString()]);
    expect(await edgesOf(dependant)).toEqual([]);
  });
});
