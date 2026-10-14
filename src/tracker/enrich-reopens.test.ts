import type { Surreal } from 'surrealdb';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskRecord } from './db/schema.ts';
import { ArgvKind } from './argv.ts';
import { CLI } from './cli-env.ts';
import { createMemDb } from './db/engine.ts';
import { appendTaskQuestion, deferTask, insertTask, nextLeaf, setTaskState } from './db/tasks.ts';
import { shortId } from './display.ts';
import { runStep } from './step.ts';

/**
 * USER RULING (msg zt3zxe5iilinn6qrul6l): "if I add context to task, it must go to open."
 *
 * Driven through the real `enrich` page, the way the dashboard's add-context box sends it.
 */

const ROOT = mkdtempSync(join(tmpdir(), 'harness-enrich-reopens-'));

describe('enrich from the user reopens the task', () => {
  let db: Surreal;
  let savedRoot: string | undefined;

  beforeEach(async () => {
    savedRoot = process.env.GUIDE_PROJECT_ROOT;
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
    if (savedRoot === undefined) delete process.env.GUIDE_PROJECT_ROOT;
    else process.env.GUIDE_PROJECT_ROOT = savedRoot;
  });

  async function task(fields: Partial<TaskRecord> = {}): Promise<TaskRecord> {
    return insertTask(
      db,
      { title: 'a task', summary: 'the task under the note', verify: 'the suite is green', ...fields },
      { embedding: new Array<number>(384).fill(0) },
    );
  }

  async function enrich(t: TaskRecord, caller: 'agent' | 'user'): Promise<TaskRecord> {
    CLI.caller = caller;
    const code = await runStep(
      db,
      JSON.stringify({
        page: 'enrich',
        task: shortId(t.id),
        note: 'look at the second log too',
        ...(caller === 'user' ? { fromUser: true } : {}),
      }),
      ArgvKind.requests,
    ).finally(() => {
      CLI.caller = 'agent';
    });
    expect(code).toBe(0);
    const [rows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id: t.id });
    return rows[0];
  }

  it('moves a done task to open', async () => {
    const t = await task();
    await setTaskState(db, t.id, 'done');
    expect((await enrich(t, 'user')).state).toBe('open');
  });

  it('moves a question-held task to open, its question settled by the note', async () => {
    const t = await task();
    await appendTaskQuestion(db, t.id, { id: 'qaaaaaa', ask: 'which one?' });
    const [held] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id: t.id });
    expect(held[0].state).toBe('questions');
    const after = await enrich(held[0], 'user');
    expect(after.state).toBe('open');
    expect(after.questions?.[0]?.answer).toBeUndefined();
    expect(after.questions?.[0]?.settled_by).toMatch(/^note \[/);
  });

  it('leaves an in-progress task with its worker', async () => {
    const t = await task();
    await setTaskState(db, t.id, 'in_progress');
    expect((await enrich(t, 'user')).state).toBe('in_progress');
  });

  it("does not reopen on an agent's note", async () => {
    const t = await task();
    await setTaskState(db, t.id, 'done');
    expect((await enrich(t, 'agent')).state).toBe('done');
  });

  it('wakes a deferred task: its deferral is gone and the router serves it', async () => {
    const t = await task();
    await deferTask(db, t.id, { until: new Date(Date.now() + 86_400_000), reason: 'waits a day' });
    expect(await nextLeaf(db)).toBeNull();
    const after = await enrich(t, 'user');
    expect(after.state).toBe('open');
    expect(after.deferred_until).toBeUndefined();
    expect((await nextLeaf(db))?.id.toString()).toBe(t.id.toString());
  });

  it('wakes a deferred ancestor when the note lands on a task under it', async () => {
    const parent = await task();
    const child = await task({ parent: parent.id });
    await deferTask(db, parent.id, { on: 'ci', reason: 'pipeline running' });
    expect(await nextLeaf(db)).toBeNull();
    await enrich(child, 'user');
    const [rows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id: parent.id });
    expect(rows[0].deferred_on).toBeUndefined();
    expect((await nextLeaf(db))?.id.toString()).toBe(child.id.toString());
  });

  it("leaves a deferral in place on an agent's note", async () => {
    const t = await task();
    await deferTask(db, t.id, { on: 'ci', reason: 'pipeline running' });
    expect((await enrich(t, 'agent')).deferred_on).toBe('ci');
  });
});
