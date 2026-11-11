import type { Surreal } from 'surrealdb';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskRecord } from './db/schema.ts';
import { ArgvKind } from './argv.ts';
import { CLI } from './cli-env.ts';
import { createMemDb } from './db/engine.ts';
import { insertTask } from './db/tasks.ts';
import { shortId } from './display.ts';
import { runStep } from './step.ts';

/**
 * `complete` refuses while the user's latest word on the task asks something and no question was
 * parked after it. Measured on 9ptvq77m19ax5z6vxd5g: closed while the follow-ups in answer
 * `qd3cb4h` had only Answers-tab notes, which the user may never connect back to the task.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-complete-user-follow-up-'));
const CHECK = 'node -e "process.exit(0)"';

async function step(db: Surreal, payload: unknown): Promise<{ code: number; out: string }> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, out: out.join('\n') };
}

async function readTask(db: Surreal, task: TaskRecord): Promise<TaskRecord> {
  const [rows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id: task.id });
  const row = rows?.[0];
  if (!row) throw new Error(`task ${task.id.toString()} vanished`);
  return row;
}

/** Park a question and answer it with the user's words. */
async function askAndAnswer(db: Surreal, task: TaskRecord, answer: string): Promise<void> {
  const sid = shortId(task.id);
  const before = (await readTask(db, task)).questions?.length ?? 0;
  await step(db, {
    page: 'question',
    task: sid,
    ask: 'which one?',
    verify: 'they said',
    summary: 'which one',
  });
  const question = (await readTask(db, task)).questions?.[before];
  if (!question) throw new Error('question was not parked');
  await step(db, { page: 'answer', task: sid, question: question.id, answer });
}

async function userNote(db: Surreal, task: TaskRecord, note: string): Promise<void> {
  CLI.caller = 'user';
  try {
    await step(db, { page: 'enrich', task: shortId(task.id), note, fromUser: true });
  } finally {
    CLI.caller = 'agent';
  }
}

function complete(db: Surreal, task: TaskRecord) {
  return step(db, {
    page: 'complete',
    files: [],
    task: shortId(task.id),
    evidence: 'the check ran',
    check: CHECK,
    acChecks: [
      {
        ac: 1,
        checked: CHECK,
        result: 'exit 0, printed nothing',
        reachedFrom: 'src/extension/index.ts activate → code under test',
      },
    ],
  });
}

describe('complete with a user follow-up', () => {
  let db: Surreal;
  let task: TaskRecord;
  let savedRoot: string | undefined;

  beforeEach(async () => {
    savedRoot = process.env.GUIDE_PROJECT_ROOT;
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
    task = await insertTask(
      db,
      {
        title: 'the task',
        summary: 'the task',
        verify: 'its check exits 0',
        acs: ['the check exits 0'],
      },
      { embedding: ZERO_EMBEDDING },
    );
  });

  afterEach(async () => {
    await db.close();
    if (savedRoot === undefined) delete process.env.GUIDE_PROJECT_ROOT;
    else process.env.GUIDE_PROJECT_ROOT = savedRoot;
    vi.restoreAllMocks();
  });

  it('is refused while the latest answer asks something, naming it', async () => {
    await askAndAnswer(db, task, 'Option A. And what about the tags?');
    const { code, out } = await complete(db, task);
    expect(code).not.toBe(0);
    expect(out).toContain('open user follow-up');
    expect(out).toContain('And what about the tags?');
    expect(['validating', 'done']).not.toContain((await readTask(db, task)).state);
  });

  it('is refused while the latest USER note asks something, naming it', async () => {
    await userNote(db, task, 'Should this also cover the board?');
    const { code, out } = await complete(db, task);
    expect(code).not.toBe(0);
    expect(out).toContain('USER note');
    expect(out).toContain('Should this also cover the board?');
    expect(['validating', 'done']).not.toContain((await readTask(db, task)).state);
  });

  it('goes through once a question was parked after the follow-up and answered', async () => {
    await userNote(db, task, 'Should this also cover the board?');
    await askAndAnswer(db, task, 'Yes, cover it.');
    const { code } = await complete(db, task);
    expect(code).toBe(0);
    expect((await readTask(db, task)).state).toBe('validating');
  });

  it('goes through when the latest answer asks nothing', async () => {
    await askAndAnswer(db, task, 'Option A.');
    const { code } = await complete(db, task);
    expect(code).toBe(0);
    expect((await readTask(db, task)).state).toBe('validating');
  });
});
