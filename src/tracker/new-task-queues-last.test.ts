import type { Surreal } from 'surrealdb';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import type { TaskRecord } from './db/schema.ts';
import { findTaskByShortId, foldServeOrder, insertTask, nextLeaf, resumeTask } from './db/tasks.ts';
import { shortId } from './display.ts';
import { runStep } from './step.ts';

/**
 * A new task queues behind existing work. Work held back by a dependency, a defer or a question
 * keeps its place: once released it is served before every task created after it.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-queue-last-root-'));

async function step(db: Surreal, payload: unknown): Promise<{ code: number; out: string }> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, out: out.join('\n') };
}

async function capture(db: Surreal, title: string): Promise<string> {
  const { out } = await step(db, {
    page: 'capture',
    ask: title,
    verify: `${title} is done`,
    summary: title,
    checkDuplicates: false,
    confirm: true,
  });
  const id = /✓ filed (\w+)/.exec(out)?.[1];
  if (!id) throw new Error(`capture printed no receipt:\n${out}`);
  return id;
}

async function next(db: Surreal): Promise<string | undefined> {
  const leaf = await nextLeaf(db);
  return leaf ? shortId(leaf.id) : undefined;
}

describe('a new task queues behind existing work', () => {
  let db: Surreal;
  let savedRoot: string | undefined;

  beforeEach(async () => {
    savedRoot = process.env.GUIDE_PROJECT_ROOT;
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
    if (savedRoot === undefined) delete process.env.GUIDE_PROJECT_ROOT;
    else process.env.GUIDE_PROJECT_ROOT = savedRoot;
  });

  it('serves a blocked task before a newer one once its blocker is lifted', async () => {
    const blocker = await capture(db, 'Blocker');
    const a = await capture(db, 'Task A');
    await step(db, { page: 'depends', task: a, on: [blocker] });
    const b = await capture(db, 'Task B');
    await step(db, { page: 'depends', task: blocker, on: [b] });
    // Blocker waits on B, A waits on Blocker: only B is servable.
    expect(await next(db)).toBe(b);
    await step(db, { page: 'depends', task: a, clear: true });
    expect(await next(db)).toBe(a);
  });

  it('serves a deferred task before a newer one once the deferral ends', async () => {
    const a = await capture(db, 'Task A');
    await step(db, { page: 'start', task: a });
    await step(db, { page: 'defer', task: a, on: 'mcp:jira', reason: 'sign in', next: 'redo' });
    const b = await capture(db, 'Task B');
    expect(await next(db)).toBe(b);
    const row = await findTaskByShortId(db, a);
    await resumeTask(db, row!.id, 'jira is back');
    expect(await next(db)).toBe(a);
  });

  it('serves a question-parked task before a newer one once the question is answered', async () => {
    const a = await capture(db, 'Task A');
    await step(db, {
      page: 'question',
      task: a,
      role: 'task',
      ask: 'Which way?',
      verify: 'User picks a way.',
      summary: 'Pick a way',
    });
    const b = await capture(db, 'Task B');
    expect(await next(db)).toBe(b);
    const question = (await findTaskByShortId(db, a))!.questions![0]!;
    await step(db, { page: 'answer', task: a, question: question.id, answer: 'This way.' });
    expect(await next(db)).toBe(a);
  });

  it('serves an older task moved under a parent before that parent\'s newer children', async () => {
    const parent = await capture(db, 'Parent');
    const older = await capture(db, 'Older');
    // Filed straight under the parent, the way `extend` and `split` file children.
    const parentRow = await findTaskByShortId(db, parent);
    const newer = shortId(
      (await insertTask(db, { title: 'Newer', summary: 'Newer', parent: parentRow!.id }, { embedding: ZERO_EMBEDDING })).id,
    );
    await step(db, { page: 'move', task: older, parent, confirm: true });
    expect(await next(db)).toBe(older);
    const [forest] = await db.query<[TaskRecord[]]>('SELECT * OMIT embedding FROM task');
    expect(foldServeOrder(forest, forest).order.map(id => id.replace(/^task:⟨?|⟩$/g, ''))).toEqual([older, newer, parent]);
  });
});

describe('a running task keeps its place in the serve order', () => {
  let db: Surreal;
  let savedRoot: string | undefined;

  beforeEach(async () => {
    savedRoot = process.env.GUIDE_PROJECT_ROOT;
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
    if (savedRoot === undefined) delete process.env.GUIDE_PROJECT_ROOT;
    else process.env.GUIDE_PROJECT_ROOT = savedRoot;
  });

  it('places a running subtask after its finding and before its parent', async () => {
    const parent = await capture(db, 'Parent');
    const parentRow = await findTaskByShortId(db, parent);
    const running = await insertTask(
      db,
      { title: 'Running', summary: 'Running', parent: parentRow!.id },
      { embedding: ZERO_EMBEDDING },
    );
    const finding = await insertTask(
      db,
      { title: 'Finding', summary: 'Finding', parent: running.id },
      { embedding: ZERO_EMBEDDING },
    );
    const other = await capture(db, 'Other');
    await db.query("UPDATE $id SET state = 'in_progress'", { id: running.id });
    const [forest] = await db.query<[TaskRecord[]]>('SELECT * OMIT embedding FROM task');
    expect(foldServeOrder(forest, forest).order.map(id => id.replace(/^task:⟨?|⟩$/g, ''))).toEqual([
      shortId(finding.id),
      shortId(running.id),
      parent,
      other,
    ]);
  });
});
