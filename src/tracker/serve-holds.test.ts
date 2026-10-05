import type { Surreal } from 'surrealdb';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMemDb } from './db/engine.ts';
import type { TaskRecord } from './db/schema.ts';
import { deferTask, foldServeOrder, insertTask } from './db/tasks.ts';
import { shortId } from './display.ts';

/**
 * USER MESSAGE msg:5zhpkgzhpmcqww6wro8h: "Not clear who of them is blocked and why". Every open task
 * the router never reaches gets a `holds` entry naming what holds it.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);

describe('foldServeOrder holds', () => {
  let db: Surreal;

  beforeEach(async () => {
    ({ db } = await createMemDb());
  });

  afterEach(async () => {
    await db.close();
  });

  const add = (title: string, fields: Partial<TaskRecord> = {}): Promise<TaskRecord> =>
    insertTask(db, { title, summary: title, ...fields }, { embedding: ZERO_EMBEDDING });

  it('names the hold on the task itself, its parents, its blocked dependant and its subtree', async () => {
    const top = await add('Top parent');
    const middle = await add('Middle parent', { parent: top.id });
    const grandchild = await add('Grandchild', { parent: middle.id });
    await deferTask(db, grandchild.id, { on: 'ci', reason: 'pipeline running' });
    const waiter = await add('Waiter', { blocked_by: [grandchild.id] });
    const paused = await add('Paused parent');
    await deferTask(db, paused.id, { on: 'review', reason: 'awaiting review' });
    const under = await add('Under paused', { parent: paused.id });
    const ready = await add('Ready work');

    const [forest] = await db.query<[TaskRecord[]]>('SELECT * OMIT embedding FROM task');
    const { holds, served } = foldServeOrder(forest, forest);
    const said = (t: TaskRecord) => {
      const h = holds.get(t.id.toString());
      return h && { by: shortId(h.by.id), via: h.via, why: h.why };
    };

    expect(served.has(ready.id.toString())).toBe(true);
    expect(holds.has(ready.id.toString())).toBe(false);
    expect(said(grandchild)).toEqual({ by: shortId(grandchild.id), via: 'self', why: 'deferred on ci: pipeline running' });
    expect(said(middle)).toEqual({ by: shortId(grandchild.id), via: 'subtask', why: 'deferred on ci: pipeline running' });
    expect(said(top)).toEqual({ by: shortId(grandchild.id), via: 'subtask', why: 'deferred on ci: pipeline running' });
    expect(said(waiter)).toEqual({ by: shortId(grandchild.id), via: 'blocker', why: 'it must finish first' });
    expect(said(under)).toEqual({ by: shortId(paused.id), via: 'ancestor', why: 'deferred on review: awaiting review' });
    expect(holds.size).toBe(6);
  });
});
