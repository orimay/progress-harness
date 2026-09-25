import type { Surreal } from 'surrealdb';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TaskRecord } from '../tracker/db/schema.ts';
import { createMemDb } from '../tracker/db/engine.ts';
import { insertMessage } from '../tracker/db/messages.ts';
import { insertTask } from '../tracker/db/tasks.ts';
import { readBoardTask } from './guide.ts';

/**
 * ONE TASK BY ID, IN ANY STATE — what the host answers a `loadTask` with, so a link to a done or
 * archived task (neither is on the board snapshot) still opens a full task card.
 */

const NO_EMBED = { embedding: Array.from({ length: 384 }, () => 0) };

let db: Surreal;
beforeEach(async () => {
  ({ db } = await createMemDb(`board_task_${Date.now()}_${Math.random().toString(36).slice(2)}`));
});
afterEach(async () => {
  await db.close();
});

const mk = (fields: Partial<TaskRecord> & { title: string }): Promise<TaskRecord> =>
  insertTask(db, { summary: fields.title, ...fields } as never, NO_EMBED);

describe('readBoardTask', () => {
  it('answers a done task in full: criteria, work log, parent and origin', async () => {
    const message = await insertMessage(db, 'please fix the login');
    const parent = await mk({ title: 'Login rework', state: 'open' });
    const task = await mk({
      title: 'Fix the login bug',
      state: 'open',
      parent: parent.id,
      acs: ['login works'],
    });
    await db.query("UPDATE $id SET state = 'done', messages = [$message], work_log = ['fixed it']", {
      id: task.id,
      message: message.id,
    });

    const row = await readBoardTask(db, String(task.id.id));
    expect(row).toMatchObject({
      id: task.id.id,
      ask: 'Fix the login bug',
      state: 'done',
      stateRaw: 'done',
      acs: ['login works'],
      origin: 'user',
      parent: { id: parent.id.id, summary: 'Login rework' },
      messages: [{ text: 'please fix the login' }],
    });
    expect(row?.workLog).toHaveLength(1);
  });

  it('answers an archived task, and counts its unfinished children', async () => {
    const task = await mk({ title: 'Old umbrella', state: 'archived' });
    await mk({ title: 'still open', state: 'open', parent: task.id });
    await mk({ title: 'finished', state: 'done', parent: task.id });

    const row = await readBoardTask(db, `task:${String(task.id.id)}`);
    expect(row).toMatchObject({ ask: 'Old umbrella', state: 'done', stateRaw: 'archived', children: 1 });
  });

  it('answers null for an id the tracker does not hold', async () => {
    expect(await readBoardTask(db, 'nosuchtask')).toBeNull();
  });
});
