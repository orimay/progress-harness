import type { Surreal } from 'surrealdb';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskRecord } from './db/schema.ts';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { answerTask, insertTask } from './db/tasks.ts';
import { shortId } from './display.ts';
import { runStep } from './step.ts';

/**
 * Questions are answered BY ID. Readers see only the unanswered subset, so a position quoted from
 * that list points at a different `questions[]` slot once anything is answered.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-answer-by-id-'));

async function readTask(db: Surreal, task: TaskRecord): Promise<TaskRecord> {
  const [rows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id: task.id });
  const row = rows?.[0];
  if (!row) throw new Error(`task ${task.id.toString()} vanished`);
  return row;
}

async function park(db: Surreal, task: TaskRecord, ask: string): Promise<void> {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  await runStep(
    db,
    JSON.stringify({
      page: 'question',
      task: shortId(task.id),
      ask,
      verify: 'the user said which one',
      summary: ask,
    }),
    ArgvKind.requests,
  );
  vi.restoreAllMocks();
}

describe('answering an embedded question by id', () => {
  let db: Surreal;
  let task: TaskRecord;

  beforeEach(async () => {
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
    task = await insertTask(
      db,
      { title: 'three questions', summary: 'three questions', verify: 'answered' },
      { embedding: ZERO_EMBEDDING },
    );
    await park(db, task, 'first colour?');
    await park(db, task, 'second shape?');
    await park(db, task, 'third size?');
  });

  afterEach(async () => {
    await db.close();
  });

  it('gives every question a distinct non-empty id', async () => {
    const ids = ((await readTask(db, task)).questions ?? []).map(q => q.id);
    expect(ids).toHaveLength(3);
    expect(ids.every(id => typeof id === 'string' && id.length > 0)).toBe(true);
    expect(new Set(ids).size).toBe(3);
  });

  it('answers the third question by id after the middle one was answered', async () => {
    const [, middle, third] = (await readTask(db, task)).questions ?? [];
    await answerTask(db, task.id, 'square', middle.id, { skipMergeDetection: true });
    await answerTask(db, task.id, 'large', third.id, { skipMergeDetection: true });

    const questions = (await readTask(db, task)).questions ?? [];
    expect(questions.map(q => q.answer)).toEqual([undefined, 'square', 'large']);
  });

  it('rejects an unknown id, a missing id, and a second answer to the same id', async () => {
    const [first] = (await readTask(db, task)).questions ?? [];
    const opts = { skipMergeDetection: true };
    await expect(answerTask(db, task.id, 'x', 'nope', opts)).rejects.toThrow(/no question nope/);
    await expect(answerTask(db, task.id, 'x', undefined, opts)).rejects.toThrow(/question id required/);
    await expect(answerTask(db, task.id, 'x', '1', opts)).rejects.toThrow(/no question 1/);
    await answerTask(db, task.id, 'red', first.id, opts);
    await expect(answerTask(db, task.id, 'blue', first.id, opts)).rejects.toThrow(/already answered/);
    expect((await readTask(db, task)).questions?.[0].answer).toBe('red');
  });
});
