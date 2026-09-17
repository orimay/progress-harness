import type { Surreal } from 'surrealdb';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskRecord } from './db/schema.ts';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import {
  acknowledgeQuestion,
  insertTask,
  listAcknowledgedQuestions,
  listAnsweredUnacknowledgedQuestions,
} from './db/tasks.ts';
import { shortId } from './display.ts';
import { runStep } from './step.ts';

/**
 * ACKNOWLEDGING AN ANSWERED QUESTION TAKES IT OFF THE BOARD AND DESTROYS NOTHING.
 *
 * The Progress Harness answered list reads `listAnsweredUnacknowledgedQuestions` and its
 * Acknowledge button routes through `{"page":"question",...,"acknowledge":true}`, so the two
 * halves the requirement names are checkable here rather than only in a screenshot: the item
 * LEAVES the list the board renders, and it is STILL READABLE afterwards
 * (`listAcknowledgedQuestions`, and the page's own no-task read-back route).
 *
 * A component that merely hid a row locally would look identical in a screenshot and come back on
 * the next snapshot push — these assertions are what separates the two.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'guide-ack-question-'));

async function seedTask(db: Surreal, title: string): Promise<TaskRecord> {
  return insertTask(
    db,
    { title, summary: title, verify: 'the row says so' },
    { embedding: ZERO_EMBEDDING },
  );
}

async function readTask(db: Surreal, task: TaskRecord): Promise<TaskRecord> {
  const [rows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id: task.id });
  const row = rows?.[0];
  if (!row) throw new Error(`task ${task.id.toString()} vanished`);
  return row;
}

async function step(db: Surreal, payload: unknown): Promise<{ code: number; out: string[] }> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, out };
}

/** Park a question the way a worker does, and hand back the id everything else addresses. */
async function park(db: Surreal, task: TaskRecord, ask: string): Promise<string> {
  await step(db, {
    page: 'question',
    task: shortId(task.id),
    ask,
    verify: 'the user said which one',
    summary: 'which one',
  });
  const questions = (await readTask(db, task)).questions ?? [];
  const question = questions[questions.length - 1];
  if (!question) throw new Error('question was not parked');
  return question.id;
}

describe('acknowledging an answered question', () => {
  let db: Surreal;
  // Restored in afterEach: `bun test` runs every file in ONE process, so a left-behind
  // GUIDE_PROJECT_ROOT reaches the next file — it is what made db/tasks.test.ts's
  // "neither options nor GUIDE_PROJECT_ROOT supply one" case read this file's temp dir.
  let priorProjectRoot: string | undefined;

  beforeEach(async () => {
    priorProjectRoot = process.env.GUIDE_PROJECT_ROOT;
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
    if (priorProjectRoot === undefined) delete process.env.GUIDE_PROJECT_ROOT;
    else process.env.GUIDE_PROJECT_ROOT = priorProjectRoot;
  });

  it('carries answered and settled questions, and never the still-open ones', async () => {
    const answeredTask = await seedTask(db, 'the task with an answered question');
    const answeredId = await park(db, answeredTask, 'which of the two shapes do you want?');
    await step(db, {
      page: 'answer',
      task: shortId(answeredTask.id),
      question: answeredId,
      answer: 'the second one',
    });

    const settledTask = await seedTask(db, 'the task with a settled question');
    const settledId = await park(db, settledTask, 'does the store already have the field?');
    await step(db, {
      page: 'question',
      task: shortId(settledTask.id),
      question: settledId,
      settled: 'it does, since the migration',
      evidence: 'db/schema.ts defines it',
    });

    const openTask = await seedTask(db, 'the task still waiting on the user');
    const openId = await park(db, openTask, 'which colour?');

    const { page, total } = await listAnsweredUnacknowledgedQuestions(db);
    const ids = page.map(entry => entry.question.id);
    expect(ids).toContain(answeredId);
    expect(ids).toContain(settledId);
    // The queue and the feed are different lists: an unanswered question belongs on the one the
    // user WORKS, never on the one they READ.
    expect(ids).not.toContain(openId);
    expect(total).toBe(2);
  });

  it('takes the item off the board and keeps every word of it readable', async () => {
    const task = await seedTask(db, 'the task with an answered question');
    const questionId = await park(db, task, 'which of the two shapes do you want?');
    await step(db, {
      page: 'answer',
      task: shortId(task.id),
      question: questionId,
      answer: 'the second one',
    });

    const acknowledged = await step(db, {
      page: 'question',
      task: shortId(task.id),
      question: questionId,
      acknowledge: true,
    });
    expect(acknowledged.code).toBe(0);

    // LEFT THE VIEW: the board's own read no longer carries it.
    const after = await listAnsweredUnacknowledgedQuestions(db);
    expect(after.page.map(entry => entry.question.id)).not.toContain(questionId);
    expect(after.total).toBe(0);

    // STILL RETRIEVABLE: the row is intact, ask and answer included, and the read-back route
    // prints it. This is the assertion that separates "dismissed" from "destroyed".
    const acked = await listAcknowledgedQuestions(db);
    expect(acked).toHaveLength(1);
    expect(acked[0].question.id).toBe(questionId);
    expect(acked[0].question.ask).toBe('which of the two shapes do you want?');
    expect(acked[0].question.answer).toBe('the second one');
    expect(acked[0].question.acknowledged_at).toBeDefined();

    const readBack = await step(db, { page: 'question', acknowledge: true });
    expect(readBack.code).toBe(0);
    expect(readBack.out.join('\n')).toContain('which of the two shapes do you want?');
    expect(readBack.out.join('\n')).toContain('the second one');

    // And the question is still on its task, unchanged as a decision.
    const row = await readTask(db, task);
    expect(row.questions?.[0].answer).toBe('the second one');
  });

  it('refuses a question that is still open, and a second acknowledgement', async () => {
    const task = await seedTask(db, 'the task still waiting on the user');
    const questionId = await park(db, task, 'which colour?');

    const tooEarly = await step(db, {
      page: 'question',
      task: shortId(task.id),
      question: questionId,
      acknowledge: true,
    });
    expect(tooEarly.code).not.toBe(0);
    expect(tooEarly.out.join('\n')).toContain('nothing to have read');
    expect((await readTask(db, task)).questions?.[0].acknowledged_at).toBeUndefined();

    await step(db, {
      page: 'answer',
      task: shortId(task.id),
      question: questionId,
      answer: 'blue',
    });
    const first = await step(db, {
      page: 'question',
      task: shortId(task.id),
      question: questionId,
      acknowledge: true,
    });
    expect(first.code).toBe(0);

    const again = await step(db, {
      page: 'question',
      task: shortId(task.id),
      question: questionId,
      acknowledge: true,
    });
    expect(again.code).not.toBe(0);
    expect(again.out.join('\n')).toContain('already acknowledged');
  });

  it('does not change whether a question holds its task', async () => {
    const task = await seedTask(db, 'the task with two questions');
    const first = await park(db, task, 'which of the two shapes do you want?');
    const second = await park(db, task, 'and which colour?');
    await step(db, { page: 'answer', task: shortId(task.id), question: first, answer: 'round' });

    await acknowledgeQuestion(db, task.id, first);

    // Acknowledging is a READING gesture. The second question is still unanswered, so the task is
    // still parked on it — an acknowledgement that freed a task would be a silent state change.
    const row = await readTask(db, task);
    expect(row.state).toBe('questions');
    expect(row.questions?.find(q => q.id === second)?.answer).toBeUndefined();
  });

  it('pages the board read newest-first and reports how many it held back', async () => {
    const task = await seedTask(db, 'the task with a backlog of answered questions');
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const id = await park(db, task, `decision number ${i}?`);
      await step(db, { page: 'answer', task: shortId(task.id), question: id, answer: `yes ${i}` });
      ids.push(id);
    }

    const { page, total } = await listAnsweredUnacknowledgedQuestions(db, 2);
    expect(total).toBe(5);
    expect(page).toHaveLength(2);
    // Newest first: the last two answered are the ones the user sees. Without this cap the first
    // render of a real tracker is hundreds of rows resolved long before the field existed.
    expect(page.map(entry => entry.question.id)).toEqual([ids[4], ids[3]]);
  });
});
