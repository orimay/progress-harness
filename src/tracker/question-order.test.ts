import { DateTime, type Surreal } from 'surrealdb';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMemDb } from './db/engine.ts';
import { insertTask, listOpenQuestions, updateTaskFields } from './db/tasks.ts';

/**
 * The Questions tab renders `listOpenQuestions` in order, so this ordering IS the board's
 * stability guarantee: oldest first, meaning a newly parked question APPENDS at the bottom and
 * every card the user was reading keeps its position (msg:5j6vzhymuju46bk6m0l4).
 *
 * The same-second case is the one that regresses silently: `asked_at` is a SurrealDB `DateTime`,
 * and comparing those with `<` coerces to a TRIMMED-millisecond ISO string, where '…00.47Z'
 * (470ms, earlier) sorts AFTER '…00.474Z' (474ms, later) — `Z` (0x5A) > `4` (0x34). Fixtures
 * minutes apart pass under both the broken and the correct comparison, so the pin below puts the
 * two questions 4ms apart inside one second, with array order OPPOSING chronology so the index
 * tiebreak cannot fake a pass either.
 */

/** Fixed zero vector on the schema's 384 dimensions — keeps these cases off the real embedder. */
const NO_EMBED = { embedding: Array.from({ length: 384 }, () => 0) };

let db: Surreal;

beforeEach(async () => {
  ({ db } = await createMemDb(`harness-question-order_${Date.now()}`));
});

afterEach(async () => {
  await db.close();
});

describe('listOpenQuestions — oldest first, so a new question appends at the bottom', () => {
  it('orders two questions parked within the same second by real milliseconds (the .47Z vs .474Z trap)', async () => {
    const task = await insertTask(db, { title: 'ordering task', summary: 'order' }, NO_EMBED);
    // Array order deliberately OPPOSES chronology: the later (474ms) question sits at index 0.
    // Both the broken string compare ('.47Z' > '.474Z') and the index tiebreak would keep it
    // first; only a real millisecond compare puts the 470ms question ahead.
    await updateTaskFields(
      db,
      task.id,
      {
        questions: [
          {
            id: 'qlater1',
            ask: 'parked second',
            asked_at: new DateTime(new Date('2026-09-10T12:00:00.474Z')),
          },
          {
            id: 'qfirst1',
            ask: 'parked first',
            asked_at: new DateTime(new Date('2026-09-10T12:00:00.470Z')),
          },
        ],
      },
      NO_EMBED,
    );

    const open = await listOpenQuestions(db);
    expect(open.map(q => q.question.id)).toEqual(['qfirst1', 'qlater1']);
  });

  it('appends a newly parked question at the BOTTOM without moving existing entries', async () => {
    const task = await insertTask(db, { title: 'append task', summary: 'append' }, NO_EMBED);
    const existing = [
      { id: 'qold001', ask: 'oldest', asked_at: new DateTime(new Date('2026-09-10T11:00:00Z')) },
      { id: 'qold002', ask: 'middle', asked_at: new DateTime(new Date('2026-09-10T11:30:00Z')) },
    ];
    await updateTaskFields(db, task.id, { questions: existing }, NO_EMBED);
    const before = (await listOpenQuestions(db)).map(q => q.question.id);
    expect(before).toEqual(['qold001', 'qold002']);

    // Park a new question — on a DIFFERENT task, as arrivals usually are.
    const other = await insertTask(db, { title: 'other task', summary: 'other' }, NO_EMBED);
    await updateTaskFields(
      db,
      other.id,
      {
        questions: [
          {
            id: 'qnew001',
            ask: 'newest',
            asked_at: new DateTime(new Date('2026-09-10T12:00:00Z')),
          },
        ],
      },
      NO_EMBED,
    );

    const after = (await listOpenQuestions(db)).map(q => q.question.id);
    expect(after).toEqual([...before, 'qnew001']);
  });
});
