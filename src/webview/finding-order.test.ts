import type { Surreal } from 'surrealdb';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TaskRecord } from '../tracker/db/schema.ts';
import { boardTaskOf, relationsOf } from '../extension/guide.ts';
import { readBoard } from '../tracker/db/board-read.ts';
import { createMemDb } from '../tracker/db/engine.ts';
import { insertTask } from '../tracker/db/tasks.ts';
import { groupTasksForList } from './task-order.ts';

/**
 * USER REPORT (msg 0tm6ouqfc2d1646mlw3u): in another project a new finding was listed after a task
 * that had not started yet. A finding runs before its parent, and the parent before other work, so
 * the board must list it that way.
 */

const NO_EMBED = { embedding: Array.from({ length: 384 }, () => 0) };

let db: Surreal;
beforeEach(async () => {
  ({ db } = await createMemDb(`finding_order_${Date.now()}_${Math.random().toString(36).slice(2)}`));
});
afterEach(async () => {
  await db.close();
});

const mk = (fields: Partial<TaskRecord> & { title: string }): Promise<TaskRecord> =>
  insertTask(db, { summary: fields.title, state: 'open', ...fields } as never, NO_EMBED);

async function openTitles(): Promise<string[] | undefined> {
  const board = await readBoard(db);
  const relations = relationsOf(board.tasks, board.related);
  return groupTasksForList(board.tasks.map(t => boardTaskOf(t, board, relations)))
    .find(g => g.label === 'Open')
    ?.tasks.map(t => t.ask);
}

describe('the board lists a finding before its unstarted parent and other unstarted work', () => {
  it('finding, then parent, then the rest', async () => {
    const other = await mk({ title: 'Other' });
    await mk({ title: 'Other child', parent: other.id });
    const parent = await mk({ title: 'Parent' });
    await mk({ title: 'Finding', parent: parent.id, finding: true });

    expect(await openTitles()).toEqual(['Finding', 'Parent', 'Other child', 'Other']);
  });
});
