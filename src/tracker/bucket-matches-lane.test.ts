import type { Surreal } from 'surrealdb';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { boardTaskOf, relationsOf } from '../extension/guide.ts';
import { tasksAtStop } from '../webview/flow-graph.ts';
import { readBoard } from './db/board-read.ts';
import { createMemDb } from './db/engine.ts';
import { insertMessage, listUnprocessedMessages, parkFinding } from './db/messages.ts';
import type { TaskRecord } from './db/schema.ts';
import { appendTaskQuestion, deferTask, insertTask, listTasksAwaitingValidation, nextLeaf } from './db/tasks.ts';

/**
 * USER MESSAGE msg:ighayr2oojd3jzm05h3w: a waiting bucket holds only what its next lane will take,
 * and its count equals that. Each bucket is read off the board; each lane's take is what that lane
 * itself asks the tracker for.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);

describe('flow buckets equal what the next lane takes', () => {
  let db: Surreal;

  beforeEach(async () => {
    ({ db } = await createMemDb());
  });

  afterEach(async () => {
    await db.close();
  });

  const add = (title: string, fields: Partial<TaskRecord> = {}): Promise<TaskRecord> =>
    insertTask(db, { title, summary: title, ...fields }, { embedding: ZERO_EMBEDDING });

  /** Every task the task lane would serve right now: its pick, then its pick past that, and so on. */
  const taskLaneTakes = async (): Promise<number> => {
    const taken = new Set<string>();
    for (;;) {
      const leaf = await nextLeaf(db, t => taken.has(t.id.toString()));
      if (!leaf) return taken.size;
      taken.add(leaf.id.toString());
    }
  };

  const expectBucketsMatch = async (): Promise<void> => {
    const board = await readBoard(db);
    const relations = relationsOf(board.tasks, board.related, board.finishedChildren);
    const rows = board.tasks.map(t => boardTaskOf(t, board, relations));
    const takes = await taskLaneTakes();
    const checks = (await listTasksAwaitingValidation(db)).length;
    // The tracker's tally and the rows the Flow tab's card lists (and counts) both.
    expect(board.counts.open).toBe(takes);
    expect(tasksAtStop(rows, 'open')).toHaveLength(takes);
    expect(board.counts.validating).toBe(checks);
    expect(tasksAtStop(rows, 'validating')).toHaveLength(checks);
    expect(board.unprocessed).toBe((await listUnprocessedMessages(db)).length);
  };

  it('empty tracker: every bucket and every lane is 0', async () => {
    await expectBucketsMatch();
  });

  it('plain ready tasks are all in Ready to work', async () => {
    await add('a');
    await add('b');
    const board = await readBoard(db);
    expect(board.counts.open).toBe(2);
    await expectBucketsMatch();
  });

  it('tasks held by parents, blockers, questions and defers are not in Ready to work', async () => {
    const parent = await add('parent');
    await add('child', { parent: parent.id });
    const running = await add('running', { state: 'in_progress' });
    await add('waits on running', { blocked_by: [running.id] });
    const finished = await add('finished', { state: 'done' });
    await add('waits on finished', { blocked_by: [finished.id] });
    const asked = await add('asked');
    await appendTaskQuestion(db, asked.id, { id: 'qaaaaaa', ask: 'which one?' });
    await add('under asked', { parent: asked.id });
    const paused = await add('paused');
    await deferTask(db, paused.id, { on: 'ci', reason: 'pipeline' });
    await add('under paused', { parent: paused.id });
    const outer = await add('outer');
    const inner = await add('inner', { parent: outer.id });
    await add('blocked by sibling subtree', { parent: outer.id, blocked_by: [inner.id] });
    await expectBucketsMatch();
  });

  it('a validating task the validate lane takes is counted as Being checked, children or not', async () => {
    const checked = await add('checked', { state: 'validating' });
    await add('late child', { parent: checked.id });
    const gate = await add('gate');
    await add('checked behind a blocker', { state: 'validating', blocked_by: [gate.id] });
    await expectBucketsMatch();
  });

  it('messages: a parked finding awaiting approval is not in Messages to triage', async () => {
    await insertMessage(db, 'please do x');
    await insertMessage(db, 'a note', undefined, 'claude');
    await parkFinding(db, 'found a bug', 'bug');
    await expectBucketsMatch();
  });
});
