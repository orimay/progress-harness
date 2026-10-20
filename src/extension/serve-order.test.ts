import type { Surreal } from 'surrealdb';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TaskRecord } from '../tracker/db/schema.ts';
import { readBoard } from '../tracker/db/board-read.ts';
import { createMemDb } from '../tracker/db/engine.ts';
import { addBlockers, getChildren, insertTask, nextLeaf } from '../tracker/db/tasks.ts';
import { groupTasksForList } from '../webview/task-order.ts';
import { boardTaskOf, relationsOf } from './guide.ts';

/**
 * USER REPORT, 2026-10-02: "The Tasks view should exactly reflect what is picked next" — blocked
 * and child tasks were painted at their plain sort position, not where the router serves them.
 *
 * The truth here is the ROUTER ITSELF, asked again and again: `nextLeaf` over the real store, each
 * pick finished before the next question. The Tasks view's Open group must read the same sequence.
 */

const NO_EMBED = { embedding: Array.from({ length: 384 }, () => 0) };

let db: Surreal;
beforeEach(async () => {
  ({ db } = await createMemDb(`serve_${Date.now()}_${Math.random().toString(36).slice(2)}`));
});
afterEach(async () => {
  await db.close();
});

const mk = (fields: Partial<TaskRecord> & { title: string }): Promise<TaskRecord> =>
  insertTask(db, { summary: fields.title, state: 'open', ...fields } as never, NO_EMBED);

const finish = (task: TaskRecord) => db.query("UPDATE $id SET state = 'done'", { id: task.id });

/** The Tasks view as the webview paints it: the host's rows, cut into groups. */
async function tasksView(): Promise<{ label: string; titles: string[] }[]> {
  const board = await readBoard(db);
  const relations = relationsOf(board.tasks, board.related, board.finishedChildren);
  return groupTasksForList(board.tasks.map(t => boardTaskOf(t, board, relations))).map(g => ({
    label: g.label,
    titles: g.tasks.map(t => t.ask),
  }));
}

describe('the Tasks view lists open work in the order the router serves it', () => {
  it('matches the router pick for pick: marks, blockers, children and held work', async () => {
    const plainOld = await mk({ title: 'plain-old' });
    const plainNew = await mk({ title: 'plain-new' });
    const umbrella = await mk({ title: 'umbrella', priority: 2 });
    await mk({ title: 'kid-1', parent: umbrella.id });
    const kid2 = await mk({ title: 'kid-2', parent: umbrella.id });
    await addBlockers(db, kid2.id, [plainNew.id]);
    const running = await mk({ title: 'running', parent: umbrella.id, state: 'in_progress' });
    await mk({ title: 'urgent', priority: 1 });
    const parked = await mk({
      title: 'parked',
      questions: [{ id: 'q000001', ask: 'which way?', asked_at: new Date() }],
    } as never);
    await mk({ title: 'parked-kid', parent: parked.id });

    const view = await tasksView();

    // The router, replayed: running work counts as open, so it lands where the router serves it,
    // then each pick is finished in turn. A parent served while its children are held waits on
    // them, as its worker would with `depends`, and is finished when it comes back.
    await db.query("UPDATE $id SET state = 'open'", { id: running.id });
    const served: string[] = [];
    for (let pick = await nextLeaf(db); pick; pick = await nextLeaf(db)) {
      const kids = (await getChildren(db, pick.id)).filter(c => c.state === 'open');
      if (kids.length > 0) {
        await addBlockers(db, pick.id, kids.map(c => c.id));
        continue;
      }
      served.push(pick.title);
      await finish(pick);
    }

    // `running` was entered, so its branch outranks its never-entered sibling `kid-1`.
    expect(served).toEqual(['urgent', 'running', 'kid-1', 'plain-old', 'plain-new', 'kid-2', 'umbrella']);
    // The running task heads its own group (msg:sanpyhqka2a8umzrkhe9); the rest keep the pick order.
    expect(view.find(g => g.label === 'In progress')?.titles).toEqual(['running']);
    expect(view.find(g => g.label === 'Open')?.titles).toEqual(served.filter(t => t !== 'running'));
    // Never picked: parked on a question the user owes, and the open work under it.
    expect(view.find(g => g.label === 'Parked')?.titles).toEqual(['parked']);
    expect(view.find(g => g.label === 'Blocked')?.titles).toEqual(['parked-kid']);
    void plainOld;
  });
});
