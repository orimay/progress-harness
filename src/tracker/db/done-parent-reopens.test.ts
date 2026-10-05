import type { RecordId, Surreal } from 'surrealdb';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applySchema, schemaRepairsPending, type TaskRecord } from './schema.ts';
import { createMemDb } from './engine.ts';
import { getTask, insertTask, setTaskState } from './tasks.ts';

/**
 * A TASK WITH AN UNFINISHED CHILD IS NEVER DONE. USER RULING, 2026-10-05, after an FD task
 * sat open under a done FD3: "Have open children? You are open."
 */

const NO_EMBED = { embedding: Array.from({ length: 384 }, () => 0) };

let db: Surreal;
beforeEach(async () => {
  ({ db } = await createMemDb(`reopen_${Date.now()}_${Math.random().toString(36).slice(2)}`));
});
afterEach(async () => {
  await db.close();
});

const mk = (fields: Partial<TaskRecord> & { title: string }): Promise<TaskRecord> =>
  insertTask(db, { summary: fields.title, ...fields } as never, NO_EMBED);
const stateOf = async (id: RecordId<'task'>) => (await getTask(db, id))?.state;

/** audit > foundations > fd3 > reset, all finished bottom-up. */
async function finishedFamily() {
  const audit = await mk({ title: 'Storybook UI audit', state: 'open' });
  const foundations = await mk({ title: 'FOUNDATIONS', state: 'open', parent: audit.id });
  const fd3 = await mk({ title: 'FD3', state: 'open', parent: foundations.id });
  const reset = await mk({ title: 'Reset --leading-*', state: 'open', parent: fd3.id });
  for (const t of [reset, fd3, foundations, audit]) await setTaskState(db, t.id, 'done');
  return { audit, foundations, fd3, reset };
}

describe('a done task with an open child is reopened', () => {
  it('reopens every done ancestor when a child is reopened', async () => {
    const { audit, foundations, fd3, reset } = await finishedFamily();
    await setTaskState(db, reset.id, 'open');
    expect([await stateOf(fd3.id), await stateOf(foundations.id), await stateOf(audit.id)]).toEqual([
      'open',
      'open',
      'open',
    ]);
  });

  it('reopens a done task a live child is moved under', async () => {
    const { fd3 } = await finishedFamily();
    const stray = await mk({ title: 'Stray', state: 'open' });
    await db.query('UPDATE $id SET parent = $parent', { id: stray.id, parent: fd3.id });
    expect(await stateOf(fd3.id)).toBe('open');
  });

  it('keeps open a task written done while a child is still live', async () => {
    const parent = await mk({ title: 'Parent', state: 'open' });
    await mk({ title: 'Child', state: 'open', parent: parent.id });
    await db.query("UPDATE $id SET state = 'done'", { id: parent.id });
    expect(await stateOf(parent.id)).toBe('open');
  });

  it('repairs a tracker left with done parents of open children', async () => {
    const { audit, foundations, fd3, reset } = await finishedFamily();
    // A tracker from before the rule: no event, a live child under a done chain.
    await db.query('REMOVE EVENT task_done_parent_reopens ON task');
    await db.query("UPDATE $id SET state = 'open'", { id: reset.id });
    expect(await stateOf(fd3.id)).toBe('done');
    await db.query('DELETE schema_version:current');

    expect(await schemaRepairsPending(db)).toBe(true);
    await applySchema(db);
    expect([await stateOf(fd3.id), await stateOf(foundations.id), await stateOf(audit.id)]).toEqual([
      'open',
      'open',
      'open',
    ]);
    expect(await schemaRepairsPending(db)).toBe(false);
  });
});
