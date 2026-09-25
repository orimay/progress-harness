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
 * THE TRACKER HALF OF THE BOARD'S "Work now" (task iwuoll3s2nzzf5hpoofn). The host runs
 * `interrupt` on the task the user picked; what the user was promised is that the router serves
 * that task next and the paused one keeps the log a later worker resumes from.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-take-over-root-'));

async function seedTask(db: Surreal, title: string, state: TaskRecord['state']): Promise<TaskRecord> {
  const task = await insertTask(
    db,
    { title, summary: title, verify: 'the suite is green' },
    { embedding: ZERO_EMBEDDING },
  );
  await db.query('UPDATE $id SET state = $state', { id: task.id, state });
  return task;
}

async function readTask(db: Surreal, task: TaskRecord): Promise<TaskRecord> {
  const [rows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id: task.id });
  const row = rows?.[0];
  if (!row) throw new Error(`task ${task.id.toString()} vanished`);
  return row;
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

describe('a task that takes over from the running one', () => {
  let db: Surreal;

  beforeEach(async () => {
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
  });

  it('is what `next` serves, and the paused task keeps its work log', async () => {
    const running = await seedTask(db, 'the task being worked', 'in_progress');
    await step(db, {
      page: 'progress',
      task: shortId(running.id),
      text: 'found the root cause in the retry loop',
    });
    const urgent = await seedTask(db, 'the more urgent task', 'open');

    const before = await step(db, { page: 'next' });
    expect(before.out).toContain(shortId(running.id));

    const { code } = await step(db, { page: 'interrupt', task: shortId(urgent.id) });
    expect(code).toBe(0);

    const after = await step(db, { page: 'next' });
    expect(after.out).toContain(shortId(urgent.id));
    expect(after.out).not.toContain(shortId(running.id));

    const paused = await readTask(db, running);
    expect(paused.state).toBe('open');
    expect(JSON.stringify(paused)).toContain('found the root cause in the retry loop');
    expect((await readTask(db, urgent)).state).toBe('in_progress');
  });
});
