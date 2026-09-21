import type { Surreal } from 'surrealdb';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskRecord } from './db/schema.ts';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { insertTask } from './db/tasks.ts';
import { shortId } from './display.ts';
import { runStep } from './step.ts';

/**
 * RECORDING AN ANSWER IS NOT A WORK HANDOUT.
 *
 * The dashboard's answer box routes through this very page (`parkAnswer` in extension/index.ts
 * sends `{"page":"answer",...}`), so anything this page prints as a next step is read by whatever
 * is holding the terminal at that moment — and anything it CLAIMS (a state jump into
 * `in_progress`, a work_log line) is painted on the board as somebody working the task. Neither is
 * true: the user typed a sentence. The task goes back to the pool and the lane picks it up on its
 * own signal, or nothing happens at all while spawning is paused.
 *
 * So: the answer lands, the task returns to `open`, and the page routes nowhere — no `start`, no
 * "next in the pool", no matter which lane role the caller declares.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-answer-records-only-'));

async function seedTask(
  db: Surreal,
  title = 'the task the question is about',
): Promise<TaskRecord> {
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

/** Park a question the way a worker does, and hand back the id the answer must address. */
async function park(db: Surreal, task: TaskRecord, ask: string): Promise<string> {
  await step(db, {
    page: 'question',
    task: shortId(task.id),
    ask,
    verify: 'the user said which one',
    summary: 'which one',
  });
  const question = (await readTask(db, task)).questions?.[0];
  if (!question) throw new Error('question was not parked');
  return question.id;
}

/** Everything the page could say that would read as "and now go do work". */
function routesSomewhere(out: string[]): boolean {
  const text = out.join('\n');
  return (
    text.includes('"page":"start"') ||
    text.includes('"page":"work"') ||
    /next in the pool/i.test(text)
  );
}

describe('answering a question only records the answer', () => {
  let db: Surreal;
  const prevRole = process.env.HARNESS_WORKER;

  beforeEach(async () => {
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    delete process.env.HARNESS_WORKER;
    ({ db } = await createMemDb());
  });

  afterEach(async () => {
    await db.close();
    if (prevRole === undefined) delete process.env.HARNESS_WORKER;
    else process.env.HARNESS_WORKER = prevRole;
    vi.restoreAllMocks();
  });

  it('records the answer, returns the task to the pool, and claims nothing', async () => {
    const task = await seedTask(db);
    const questionId = await park(db, task, 'which of the two shapes do you want?');
    expect((await readTask(db, task)).state).toBe('questions');

    const answered = await step(db, {
      page: 'answer',
      task: shortId(task.id),
      question: questionId,
      answer: 'the second one',
    });
    expect(answered.code).toBe(0);

    const row = await readTask(db, task);
    expect(row.questions?.[0].answer).toBe('the second one');
    // `open`, not `in_progress`: the user answering is not a worker starting. An `in_progress` row
    // with no worker behind it is what the board paints as live work nobody is doing.
    expect(row.state).toBe('open');
    expect(row.started_at).toBeUndefined();
    // No work_log line either — the feed folds work_log in, and a line here is activity on a task
    // no lane has touched, which is exactly what reads as another session's work.
    expect(row.work_log ?? []).toHaveLength(0);
    expect(routesSomewhere(answered.out)).toBe(false);
  });

  it('routes nowhere even when the caller declares a lane', async () => {
    process.env.HARNESS_WORKER = 'task';
    const task = await seedTask(db);
    const questionId = await park(db, task, 'which of the two shapes do you want?');

    const answered = await step(db, {
      page: 'answer',
      task: shortId(task.id),
      question: questionId,
      answer: 'the second one',
      role: 'task',
    });
    expect(answered.code).toBe(0);
    expect(routesSomewhere(answered.out)).toBe(false);
    expect((await readTask(db, task)).state).toBe('open');
  });

  it('reopens a feedback task instead of closing it', async () => {
    const task = await seedTask(db);
    await db.query('UPDATE $id SET state = $state', { id: task.id, state: 'feedback' });

    const answered = await step(db, {
      page: 'answer',
      task: shortId(task.id),
      answer: 'no, the login one is still broken',
    });
    expect(answered.code).toBe(0);

    const row = await readTask(db, task);
    expect(row.state).toBe('open');
    expect(row.answer).toBe('no, the login one is still broken');
    expect(routesSomewhere(answered.out)).toBe(false);
  });
});
