import type { Surreal } from 'surrealdb';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TaskRecord } from './schema.ts';
import { createMemDb } from './engine.ts';
import { shortId } from './schema.ts';
import { appendWorkLog, insertTask, readWorkLogHistory } from './tasks.ts';

/**
 * THE QUERY BEHIND THE ACTIVITY DIALOG'S WALK INTO THE PAST, against a real database.
 *
 * Everything else about the history is pure and proven in `extension/activity-history.test.ts`.
 * What only a database can answer is whether the statement is valid SurrealQL and whether it reads
 * the rows the board's own queries deliberately DO NOT: `listActiveTasks` stops at live work, and
 * the past is mostly `done` and `archived`.
 */
const NO_EMBED = { embedding: Array.from({ length: 384 }, () => 0) };

let db: Surreal;
beforeEach(async () => {
  ({ db } = await createMemDb(`wlh_${Date.now()}_${Math.random().toString(36).slice(2)}`));
});
afterEach(async () => {
  await db.close();
});

const mk = (fields: Partial<TaskRecord> & { title: string }): Promise<TaskRecord> =>
  insertTask(db, { summary: fields.title, ...fields } as never, NO_EMBED);

describe('reading every task’s work log', () => {
  it('reads FINISHED and ARCHIVED tasks, which is where the past actually is', async () => {
    const done = await mk({ title: 'shipped last week', state: 'done' });
    const archived = await mk({ title: 'thrown away', state: 'archived' });
    await appendWorkLog(db, done.id, '[2026-09-10T08:00:00.000Z] built it');
    await appendWorkLog(db, archived.id, '[2026-09-11T08:00:00.000Z] abandoned it');

    const rows = await readWorkLogHistory(db, 100);
    expect(rows.map(r => r.taskId).sort()).toEqual([shortId(archived.id), shortId(done.id)].sort());
    expect(rows.flatMap(r => r.entries)).toHaveLength(2);
  });

  it('leaves out every task that has logged nothing', async () => {
    await mk({ title: 'never started', state: 'open' });
    const worked = await mk({ title: 'worked', state: 'open' });
    await appendWorkLog(db, worked.id, '[2026-09-12T08:00:00.000Z] a line');

    const rows = await readWorkLogHistory(db, 100);
    expect(rows).toEqual([{ taskId: shortId(worked.id), entries: ['[2026-09-12T08:00:00.000Z] a line'] }]);
  });

  it('keeps one task’s entries in the order they were appended', async () => {
    const task = await mk({ title: 'a long one', state: 'in_progress' });
    await appendWorkLog(db, task.id, '[2026-09-12T08:00:00.000Z] first');
    await appendWorkLog(db, task.id, '[2026-09-13T08:00:00.000Z] second');

    // The history fold reads an unstamped line as "no earlier than the line above it", which is
    // only true if the array is append-ordered.
    expect((await readWorkLogHistory(db, 100))[0].entries).toEqual([
      '[2026-09-12T08:00:00.000Z] first',
      '[2026-09-13T08:00:00.000Z] second',
    ]);
  });

  it('keeps the most recently touched tasks when the limit bites', async () => {
    const older = await mk({ title: 'older', state: 'done' });
    await appendWorkLog(db, older.id, '[2026-09-01T08:00:00.000Z] older');
    const newer = await mk({ title: 'newer', state: 'done' });
    await appendWorkLog(db, newer.id, '[2026-09-02T08:00:00.000Z] newer');

    // A limit that throws away an arbitrary half of the tracker would make the dialog's "that is
    // the whole log" a lie about a random subset rather than about a horizon.
    expect(await readWorkLogHistory(db, 1)).toEqual([
      { taskId: shortId(newer.id), entries: ['[2026-09-02T08:00:00.000Z] newer'] },
    ]);
  });
});
