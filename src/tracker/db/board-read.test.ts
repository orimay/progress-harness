import type { Surreal } from 'surrealdb';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMemDb } from './engine.ts';
import { readBoard } from './board-read.ts';
import {
  countTriagingMessages,
  countUnprocessedMessages,
  insertMessage,
  markMessageTriageStarted,
} from './messages.ts';
import { answerNote, insertNote, listAnsweredUnacknowledgedNotes } from './notes.ts';
import {
  activeTask,
  addBlockers,
  counts,
  insertTask,
  listActiveTasks,
  listAnsweredUnacknowledgedQuestions,
  listOpenQuestions,
  nextLeaf,
  prioritizeTask,
} from './tasks.ts';
import type { TaskRecord } from './schema.ts';

/** The schema requires both; tests must not load the real embedding model. */
const NO_EMBED = { embedding: Array.from({ length: 384 }, () => 0) };

let db: Surreal;
beforeEach(async () => {
  ({ db } = await createMemDb(`board_${Date.now()}_${Math.random().toString(36).slice(2)}`));
});
afterEach(async () => {
  await db.close();
});

const mk = (fields: Partial<TaskRecord> & { title: string }): Promise<TaskRecord> =>
  insertTask(db, { summary: fields.title, ...fields } as never, NO_EMBED);

/**
 * A tracker with one of everything the board derives from: a tree whose middle is ARCHIVED (the
 * case the ancestor walk has to stop at), a done node holding live children, a priority mark on a
 * finished row, a blocker pointing OUT of the live set, an open question, a resolved one, notes
 * and messages.
 */
async function seed(): Promise<void> {
  const root = await mk({ title: 'root', state: 'open' });
  const mid = await mk({ title: 'mid', state: 'archived', parent: root.id });
  await mk({ title: 'under-archived', state: 'open', parent: mid.id });
  const doneNode = await mk({ title: 'done-node', state: 'done', parent: root.id });
  const leafA = await mk({ title: 'leaf-a', state: 'open', parent: doneNode.id });
  await mk({ title: 'leaf-b', state: 'open', parent: doneNode.id });
  const finished = await mk({ title: 'marked-done', state: 'done', parent: root.id });
  await prioritizeTask(db, finished.id);

  const blocker = await mk({ title: 'blocker', state: 'done' });
  const blocked = await mk({ title: 'blocked', state: 'open' });
  await addBlockers(db, blocked.id, [blocker.id]);

  await mk({ title: 'running', state: 'in_progress' });
  await mk({
    title: 'asked',
    state: 'open',
    questions: [{ id: 'q000001', ask: 'which way?', asked_at: new Date() }],
  } as never);
  await mk({
    title: 'answered',
    state: 'open',
    questions: [{ id: 'q000002', ask: 'settled?', answer: 'yes', answered_at: new Date() }],
  } as never);
  void leafA;

  const note = await insertNote(db, { ask: 'a note' });
  await answerNote(db, note.id, 'an answer');
  await insertNote(db, { ask: 'still pending' });

  await insertMessage(db, 'first unprocessed message');
  const second = await insertMessage(db, 'second unprocessed message');
  await markMessageTriageStarted(db, second.id);
}

const ids = (rows: { id: { toString(): string } }[]) => rows.map(r => r.id.toString());

describe('readBoard', () => {
  it('answers exactly what the individual readers answer, in one transaction', async () => {
    await seed();
    const board = await readBoard(db);

    expect(board.counts).toEqual(await counts(db));
    expect(board.unprocessed).toBe(await countUnprocessedMessages(db));
    expect(board.triaging).toBe(await countTriagingMessages(db));
    expect(ids(board.tasks)).toEqual(ids(await listActiveTasks(db)));
    expect(ids(board.notes)).toEqual(ids(await listAnsweredUnacknowledgedNotes(db)));
    expect(board.resume?.id.toString()).toBe((await activeTask(db))?.id.toString());
    expect(board.next?.id.toString()).toBe((await nextLeaf(db))?.id.toString());

    const open = await listOpenQuestions(db);
    expect(board.questions.map(q => q.question.id)).toEqual(open.map(q => q.question.id));
    const answered = await listAnsweredUnacknowledgedQuestions(db, 20);
    expect(board.answered.total).toBe(answered.total);
    expect(board.answered.page.map(q => q.question.id)).toEqual(
      answered.page.map(q => q.question.id),
    );
  });

  it('serves an empty tracker without inventing anything', async () => {
    const board = await readBoard(db);
    expect(board.counts).toEqual(await counts(db));
    expect(board.tasks).toEqual([]);
    expect(board.next).toBeNull();
    expect(board.resume).toBeNull();
    expect(board.unprocessed).toBe(0);
  });

  it('keeps the next pick when the tree above a live task is archived', async () => {
    // The ancestor walk has to STOP at the archived row: `under-archived` is a root as far as
    // selection is concerned, exactly as it was when the caller read the whole table and filtered.
    await seed();
    const board = await readBoard(db);
    expect(board.next?.id.toString()).toBe((await nextLeaf(db))?.id.toString());
    expect(board.next).not.toBeNull();
  });

  it('caps the answered list and reports how many are behind it', async () => {
    for (let i = 0; i < 4; i++) {
      await mk({
        title: `q${i}`,
        state: 'open',
        questions: [{ id: `q00000${i}`, ask: 'x', answer: 'y', answered_at: new Date() }],
      } as never);
    }
    const board = await readBoard(db, 2);
    expect(board.answered.page).toHaveLength(2);
    expect(board.answered.total).toBe(4);
  });

  /**
   * USER REPORT, 2026-09-18: "again, no 30 tasks" — the board read 0 of everything against a
   * tracker holding 32 unfinished tasks, and stayed that way until the window was reloaded. One
   * transaction answering without its row sets used to fold into a healthy-looking empty board.
   * A tracker that was not read must LOOK unread, so the board can say so.
   */
  it('refuses to paint a board the query did not actually answer', async () => {
    await seed();
    const full = await readBoard(db);
    expect(full.tasks.length).toBeGreaterThan(0);

    for (const missing of ['live', 'tally', 'blockers', 'unprocessed']) {
      const truthful = db.query.bind(db);
      const partial = {
        query: async (text: string) => {
          const results = (await truthful(text)) as unknown[];
          return results.map(r =>
            r !== null && typeof r === 'object' && 'tally' in r
              ? { ...(r as object), [missing]: undefined }
              : r,
          );
        },
      } as unknown as Surreal;
      await expect(readBoard(partial)).rejects.toThrow(missing);
    }
  });

  it('still reads a tracker that is genuinely empty as empty', async () => {
    // The one thing an empty array may mean: nothing is there. The guard must not turn that into
    // an error, or a fresh project would boot into a banner.
    const board = await readBoard(db);
    expect(board.tasks).toEqual([]);
    expect(board.counts.open).toBe(0);
  });
});
