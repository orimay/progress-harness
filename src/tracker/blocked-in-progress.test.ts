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
 * An in-progress task whose declared `depends` waits are still open is not work: the router served
 * 5y177wy0vk6un9dl8dh1 six times in two minutes on 2026-10-01 while it waited on 7 open tasks, and
 * every run could only re-read `depends` and hand off again (task 5lp3ikckdlws2582960l).
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-blocked-in-progress-root-'));

async function seedTask(db: Surreal, title: string, state: TaskRecord['state']): Promise<TaskRecord> {
  const task = await insertTask(
    db,
    { title, summary: title, verify: 'the suite is green' },
    { embedding: ZERO_EMBEDDING },
  );
  await db.query('UPDATE $id SET state = $state', { id: task.id, state });
  return task;
}

async function step(db: Surreal, payload: unknown): Promise<{ code: number; out: string }> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, out: out.join('\n') };
}

/** A dependency lands. Written to the store: the `state` page refuses `done` to an agent. */
async function finish(db: Surreal, task: TaskRecord): Promise<void> {
  await db.query("UPDATE $id SET state = 'done'", { id: task.id });
}

/** The `STEP {...}` line a page opens with — the call the router hands the worker. */
function stepLineOf(out: string): string {
  return out.split('\n').find(line => line.startsWith('STEP ')) ?? '';
}

describe('an in-progress task waiting on open dependencies', () => {
  let db: Surreal;
  let waiting: TaskRecord;
  let blockers: TaskRecord[];

  beforeEach(async () => {
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
    waiting = await seedTask(db, 'claimed, then made to wait', 'in_progress');
    blockers = [
      await seedTask(db, 'first dependency', 'open'),
      await seedTask(db, 'second dependency', 'open'),
    ];
    const { code } = await step(db, {
      page: 'depends',
      task: shortId(waiting.id),
      on: blockers.map(b => shortId(b.id)),
    });
    expect(code).toBe(0);
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
  });

  it('is not what `next` serves', async () => {
    const { out } = await step(db, { page: 'next' });
    expect(out).not.toContain(shortId(waiting.id));
  });

  it('is not resumed by the task lane router', async () => {
    const { out } = await step(db, { role: 'task' });
    expect(stepLineOf(out)).not.toContain(shortId(waiting.id));
  });

  it('is served again once every wait is done', async () => {
    await finish(db, blockers[0]);
    // One wait left: still not work.
    expect((await step(db, { page: 'next' })).out).not.toContain(shortId(waiting.id));
    expect(stepLineOf((await step(db, { role: 'task' })).out)).not.toContain(shortId(waiting.id));

    await finish(db, blockers[1]);
    expect((await step(db, { page: 'next' })).out).toContain(shortId(waiting.id));
    expect(stepLineOf((await step(db, { role: 'task' })).out)).toContain(shortId(waiting.id));
  });
});
