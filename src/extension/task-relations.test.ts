import type { Surreal } from 'surrealdb';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TaskRecord } from '../tracker/db/schema.ts';
import { readBoard } from '../tracker/db/board-read.ts';
import { createMemDb } from '../tracker/db/engine.ts';
import { addBlockers, insertTask } from '../tracker/db/tasks.ts';
import { readBoardTask, relationsOf } from './guide.ts';

/**
 * WHAT A TASK IS PART OF, WHAT IS LEFT UNDER IT, AND WHAT IT IS WAITING ON.
 *
 * None of the three reached the board before this: `BoardTask` carried no `parent`, no `children`
 * and no `blockedBy`, so a subtask on the Tasks tab read as free-standing work, a parent showed no
 * sign that two children stood between it and done, and a task held by a `depends` edge looked
 * identical to one nobody had picked up.
 *
 * Run against a REAL tracker rather than hand-built rows, because the interesting half is not the
 * arithmetic — it is which rows `readBoard` happens to have in hand. A parent is usually NOT live
 * (an umbrella above live work sits in `$ancestors`) and a blocker may be finished (it is fetched
 * into `$blockers` whatever its state), so a fold written against a fixture of live rows would
 * pass here and print `part of <bare id>` against the real store.
 */

/** The schema requires an embedding; a test must not load the real model. */
const NO_EMBED = { embedding: Array.from({ length: 384 }, () => 0) };

let db: Surreal;
beforeEach(async () => {
  ({ db } = await createMemDb(`relations_${Date.now()}_${Math.random().toString(36).slice(2)}`));
});
afterEach(async () => {
  await db.close();
});

const mk = (fields: Partial<TaskRecord> & { title: string }): Promise<TaskRecord> =>
  insertTask(db, { summary: fields.title, ...fields } as never, NO_EMBED);

/** The fold as the board runs it: every live row, resolved against every row the read touched. */
async function relations(): Promise<
  Map<string, ReturnType<typeof relationsOf> extends Map<string, infer V> ? V : never>
> {
  const board = await readBoard(db);
  return relationsOf(board.tasks, board.related, board.finishedChildren);
}

describe('what a task is part of', () => {
  it('names the parent, and names it by its one-liner rather than its id', async () => {
    const umbrella = await mk({ title: 'Rework the board layout', state: 'open' });
    const child = await mk({
      title: 'Lane section is unreadable',
      state: 'open',
      parent: umbrella.id,
    });

    const parent = (await relations()).get(child.id.toString())?.parent;
    expect(parent?.summary).toBe('Rework the board layout');
    expect(parent?.id).toBe(umbrella.id.id);
  });

  /** An umbrella whose own work is finished still owns its children, and it is NOT in the live set
   *  the board paints — it comes back in `$ancestors`. Resolving only against the live rows would
   *  print the id and nothing else, on exactly the deep trees where knowing the parent matters. */
  it('names a parent that is not itself on the board', async () => {
    const finished = await mk({ title: 'Redesign the board', state: 'done' });
    const child = await mk({
      title: 'Lane section is unreadable',
      state: 'open',
      parent: finished.id,
    });

    expect((await relations()).get(child.id.toString())?.parent?.summary).toBe(
      'Redesign the board',
    );
  });

  it('says nothing at all about a task that is a root', async () => {
    const root = await mk({ title: 'A task nobody filed under anything', state: 'open' });
    expect((await relations()).get(root.id.toString())?.parent).toBeUndefined();
    expect((await relations()).get(root.id.toString())?.ancestors).toBeUndefined();
  });

  /** USER REPORT, 2026-10-05: the Tasks tab needs every level up to place a row whose parent it
   *  does not show. */
  it('carries the whole parent chain, parent first', async () => {
    const audit = await mk({ title: 'Storybook UI audit', state: 'open' });
    const foundations = await mk({ title: 'FOUNDATIONS', state: 'open', parent: audit.id });
    const fd3 = await mk({ title: 'FD3', state: 'open', parent: foundations.id });
    const reset = await mk({ title: 'Reset --leading-*', state: 'open', parent: fd3.id });

    expect((await relations()).get(reset.id.toString())?.ancestors).toEqual([
      fd3.id.id,
      foundations.id.id,
      audit.id.id,
    ]);
  });
});

describe('what is left under a task', () => {
  it('counts the children that are still unfinished', async () => {
    const umbrella = await mk({ title: 'Rework the board layout', state: 'open' });
    for (const [title, state] of [
      ['still open', 'open'],
      ['being worked', 'in_progress'],
      ['already landed', 'done'],
      ['thrown away', 'archived'],
    ] as const) {
      await mk({ title, state, parent: umbrella.id });
    }

    // Two of the four: `done` and `archived` are finished work and stand between nothing and
    // nothing. This is the number the row prints as "2 subtasks left".
    expect((await relations()).get(umbrella.id.toString())?.children).toBe(2);
  });

  /** USER REQUEST, 2026-10-20: the row reads `2/4 subtasks done`, so the board needs the total
   *  too — and the finished children are exactly the rows the live read never fetches. */
  it('counts every direct child for the total, finished ones included', async () => {
    const umbrella = await mk({ title: 'Rework the board layout', state: 'open' });
    for (const [title, state] of [
      ['still open', 'open'],
      ['being validated', 'validating'],
      ['already landed', 'done'],
      ['thrown away', 'archived'],
    ] as const) {
      await mk({ title, state, parent: umbrella.id });
    }

    expect((await relations()).get(umbrella.id.toString())?.subtasksTotal).toBe(4);
  });

  it('counts direct children only, not their own children', async () => {
    const umbrella = await mk({ title: 'Rework the board layout', state: 'open' });
    const middle = await mk({ title: 'Middle', state: 'done', parent: umbrella.id });
    await mk({ title: 'Grandchild, landed', state: 'done', parent: middle.id });
    await mk({ title: 'Grandchild, open', state: 'open', parent: middle.id });

    expect((await relations()).get(umbrella.id.toString())?.subtasksTotal).toBe(1);
  });

  it('keeps the total on a task whose children have all landed', async () => {
    const parent = await mk({ title: 'All landed', state: 'open' });
    await mk({ title: 'one', state: 'done', parent: parent.id });
    await mk({ title: 'two', state: 'archived', parent: parent.id });

    const row = (await relations()).get(parent.id.toString());
    expect(row?.subtasksTotal).toBe(2);
    expect(row?.children).toBeUndefined();
  });

  it('carries no total on a task with no children', async () => {
    const leaf = await mk({ title: 'A leaf', state: 'open' });
    expect((await relations()).get(leaf.id.toString())?.subtasksTotal).toBeUndefined();
  });

  it('gives a task opened by id the same total as the board does', async () => {
    const parent = await mk({ title: 'Opened by link', state: 'done' });
    await mk({ title: 'open', state: 'open', parent: parent.id });
    await mk({ title: 'landed', state: 'done', parent: parent.id });

    const row = await readBoardTask(db, String(parent.id.id));
    expect(row?.children).toBe(1);
    expect(row?.subtasksTotal).toBe(2);
  });

  it('names each unfinished child by its one-liner, so the open card can list and link them', async () => {
    const umbrella = await mk({ title: 'Rework the board layout', state: 'open' });
    const open = await mk({ title: 'still open', state: 'open', parent: umbrella.id });
    await mk({ title: 'already landed', state: 'done', parent: umbrella.id });

    expect((await relations()).get(umbrella.id.toString())?.subtasks).toEqual([
      { id: open.id.id, summary: 'still open' },
    ]);
  });

  it('is absent, not zero, on a task with no unfinished children', async () => {
    const leaf = await mk({ title: 'A task with nothing under it', state: 'open' });
    await mk({ title: 'Its only child, finished', state: 'done', parent: leaf.id });

    expect((await relations()).get(leaf.id.toString())?.children).toBeUndefined();
  });
});

describe('what a task is waiting on', () => {
  it('lists the blockers that are still waits, and drops the ones that landed', async () => {
    const waiting = await mk({ title: 'Migrate the billing webhook', state: 'open' });
    const unfinished = await mk({ title: 'Ship the new envelope', state: 'open' });
    const landed = await mk({ title: 'Agree the envelope shape', state: 'done' });
    await addBlockers(db, waiting.id, [unfinished.id, landed.id]);

    const blockedBy = (await relations()).get(waiting.id.toString())?.blockedBy;
    // A `blocked_by` edge pointing at finished work holds nothing — the tracker's own
    // `openBlockers` rule, not a second opinion of it.
    expect(blockedBy?.map(b => b.summary)).toEqual(['Ship the new envelope']);
  });

  it('says nothing about a task that waits on nothing', async () => {
    const free = await mk({ title: 'A task nobody is holding up', state: 'open' });
    expect((await relations()).get(free.id.toString())?.blockedBy).toBeUndefined();
  });
});

/**
 * EVERY TASK THE `N linked` PILL COUNTS, NAMED. User report, 2026-10-02: a card said `8 linked`
 * and nothing on it listed or opened any of the eight.
 */
describe('what a task is linked to', () => {
  it('names every blocker and related task, finished ones included and marked done', async () => {
    const task = await mk({ title: 'Migrate the billing webhook', state: 'open' });
    const unfinished = await mk({ title: 'Ship the new envelope', state: 'open' });
    const landed = await mk({ title: 'Agree the envelope shape', state: 'done' });
    const relatedDone = await mk({ title: 'Old webhook audit', state: 'archived' });
    await addBlockers(db, task.id, [unfinished.id, landed.id]);
    await db.query('UPDATE $id SET related_to = [$r]', { id: task.id, r: relatedDone.id });

    const board = await readBoard(db);
    const row = board.tasks.find(t => t.id.toString() === task.id.toString());
    const links = relationsOf(board.tasks, board.related, board.finishedChildren).get(task.id.toString())?.links;

    expect(links).toEqual([
      { id: unfinished.id.id, summary: 'Ship the new envelope', kind: 'blocker' },
      { id: landed.id.id, summary: 'Agree the envelope shape', kind: 'blocker', done: true },
      { id: relatedDone.id.id, summary: 'Old webhook audit', kind: 'related', done: true },
    ]);
    // One entry per edge the pill counts.
    expect(links).toHaveLength((row?.blocked_by?.length ?? 0) + (row?.related_to?.length ?? 0));
  });

  it('says nothing about a task linked to nothing', async () => {
    const free = await mk({ title: 'A task with no links', state: 'open' });
    expect((await relations()).get(free.id.toString())?.links).toBeUndefined();
  });
});
