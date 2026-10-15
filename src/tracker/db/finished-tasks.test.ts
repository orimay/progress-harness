import type { Surreal } from 'surrealdb';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TaskRecord } from './schema.ts';
import { createMemDb } from './engine.ts';
import { FINISHED_PAGE, readFinishedTasks } from './finished-tasks.ts';
import { insertMessage } from './messages.ts';
import { insertTask } from './tasks.ts';

const NO_EMBED = { embedding: Array.from({ length: 384 }, () => 0) };

let db: Surreal;
beforeEach(async () => {
  ({ db } = await createMemDb(`finished_${Date.now()}_${Math.random().toString(36).slice(2)}`));
});
afterEach(async () => {
  await db.close();
});

const mk = (fields: Partial<TaskRecord> & { title: string }): Promise<TaskRecord> =>
  insertTask(db, { summary: fields.title, ...fields } as never, NO_EMBED);

describe('readFinishedTasks', () => {
  it('reads every done task, and no archived or live one, with its origin', async () => {
    const message = await insertMessage(db, 'please do this');
    const userParent = await mk({ title: 'user-parent', state: 'open' });
    const child = await mk({ title: 'child', state: 'done', parent: userParent.id });
    // Filing a child reopens a done parent, and `insertTask` drops `messages`: both set directly.
    await db.query("UPDATE $id SET state = 'done', messages = [$message]", {
      id: userParent.id,
      message: message.id,
    });
    const byClaude = await mk({ title: 'by-claude', state: 'done' });
    await mk({ title: 'gone', state: 'archived' });
    await mk({ title: 'live', state: 'open' });

    const { tasks, origins } = await readFinishedTasks(db);
    expect(tasks.map(t => t.title).sort()).toEqual(['by-claude', 'child', 'user-parent']);
    expect(origins.get(userParent.id.toString())).toBe('user');
    expect(origins.get(child.id.toString())).toBe('user');
    expect(origins.get(byClaude.id.toString())).toBe('claude');
    expect(tasks.find(t => t.title === 'child')?.parent?.toString()).toBe(userParent.id.toString());
    expect(tasks.find(t => t.title === 'child')?.created_at?.toString()).toBe(child.created_at.toString());
  });

  it('gives a done child of a LIVE user task the user origin', async () => {
    const message = await insertMessage(db, 'split this');
    const parent = await mk({ title: 'parent', state: 'open' });
    await db.query('UPDATE $id SET messages = [$message]', { id: parent.id, message: message.id });
    const child = await mk({ title: 'child', state: 'done', parent: parent.id });

    const { origins } = await readFinishedTasks(db);
    expect(origins.get(child.id.toString())).toBe('user');
  });

  it('gives a done finding under a user task the claude origin', async () => {
    const message = await insertMessage(db, 'audit this');
    const parent = await mk({ title: 'parent', state: 'open' });
    await db.query('UPDATE $id SET messages = [$message]', { id: parent.id, message: message.id });
    const finding = await mk({ title: 'found', state: 'done', parent: parent.id, finding: true });

    const { origins } = await readFinishedTasks(db);
    expect(origins.get(finding.id.toString())).toBe('claude');
  });

  it('adds archived tasks only when asked', async () => {
    await mk({ title: 'done', state: 'done' });
    await mk({ title: 'gone', state: 'archived' });
    expect((await readFinishedTasks(db)).tasks.map(t => t.title)).toEqual(['done']);
    const both = await readFinishedTasks(db, { archived: true });
    expect(both.tasks.map(t => `${t.title}:${t.state}`).sort()).toEqual(['done:done', 'gone:archived']);
  });

  it('reads an empty tracker as no done tasks', async () => {
    expect((await readFinishedTasks(db)).tasks).toEqual([]);
  });

  it('pages 500 done tasks: first block, total, then the next block with no overlap', async () => {
    // One shared `completed_at`: only the `id` tiebreak keeps the pages apart.
    await db.query(
      "LET $at = time::now(); FOR $i IN 0..500 { CREATE task SET title = 'done-' + <string>$i, summary = 'done', state = 'done', completed_at = $at, embedding = $embedding }",
      NO_EMBED,
    );
    const first = await readFinishedTasks(db);
    expect(first.total).toBe(500);
    expect(first.tasks.length).toBe(FINISHED_PAGE);
    const second = await readFinishedTasks(db, { offset: first.tasks.length });
    expect(second.total).toBe(500);
    expect(second.tasks.length).toBe(FINISHED_PAGE);
    const firstIds = new Set(first.tasks.map(t => t.id.toString()));
    expect(second.tasks.filter(t => firstIds.has(t.id.toString()))).toEqual([]);
    const third = await readFinishedTasks(db, { offset: 2 * FINISHED_PAGE });
    expect(third.tasks.length).toBe(500 - 2 * FINISHED_PAGE);
  });
});
