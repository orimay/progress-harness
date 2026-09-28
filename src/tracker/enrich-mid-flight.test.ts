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
 * CONTEXT ADDED TO A TASK MID-FLIGHT.
 *
 * USER, 2026-09-17, verbatim: "we must be able to add context to a task mid-flight. first, it's
 * easy for the tasks that are not yet started. but for those that are, it must be added as
 * additional context sent to agent for this task (if it already loaded task with its context)."
 *
 * The easy half needs nothing new — an un-started task reads its `dx_notes` when it is dispatched.
 * The hard half is `notifyRunningAgent`, which stays SILENT for a caller that names no lane,
 * because an unlabelled caller is read as the worker holding the task and a self-write is never
 * news (its docblock records the misfire that default fixed). The user is not a lane and never
 * will be, so `fromUser` is the flag that says "this write is not the holder's" — and these pin
 * that it is the ONLY thing separating a note the running worker is told about from one it is not.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-enrich-root-'));

async function seedTask(db: Surreal, state: TaskRecord['state']): Promise<TaskRecord> {
  const task = await insertTask(
    db,
    {
      title: 'a task somebody may be working',
      summary: 'the task under the note',
      verify: 'the suite is green',
    },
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
  // A `fromUser` payload is the host's, sent as the user; anything else is a worker's.
  const fromUser = (payload as { fromUser?: boolean }).fromUser === true;
  CLI.caller = fromUser ? 'user' : 'agent';
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests).finally(() => {
    CLI.caller = 'agent';
  });
  log.mockRestore();
  return { code, out: out.join('\n') };
}

describe('the user adds context to a task that is being worked right now', () => {
  let db: Surreal;

  beforeEach(async () => {
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
  });

  it('notifies the running worker and gates its completion behind a reconcile', async () => {
    const task = await seedTask(db, 'in_progress');
    const { code } = await step(db, {
      page: 'enrich',
      task: shortId(task.id),
      note: 'the API we are calling was deprecated this morning',
      fromUser: true,
    });
    expect(code).toBe(0);
    const row = await readTask(db, task);
    expect(row.dx_notes).toContain('deprecated this morning');
    // The one-shot push AND the sticky gate — the worker has already loaded this task, so being
    // told once is not enough if it never re-reads a page before `complete`.
    expect(row.change_notice).toContain('deprecated this morning');
    expect(row.change_notice).toContain('THE USER');
    expect(row.pending_review).toBe(true);
  });

  it('stays silent for an unlabelled caller — that is the holder writing its own note', async () => {
    const task = await seedTask(db, 'in_progress');
    await step(db, {
      page: 'enrich',
      task: shortId(task.id),
      note: 'found the root cause in the retry loop',
    });
    const row = await readTask(db, task);
    expect(row.dx_notes).toContain('retry loop');
    expect(row.change_notice ?? '').toBe('');
    expect(row.pending_review).not.toBe(true);
  });

  it('records the note with no notice at all when nobody is working the task', async () => {
    const task = await seedTask(db, 'open');
    await step(db, {
      page: 'enrich',
      task: shortId(task.id),
      note: 'prefer the streaming endpoint',
      fromUser: true,
    });
    const row = await readTask(db, task);
    // The easy half: it is on the task, waiting for whoever picks it up. Nothing to interrupt.
    expect(row.dx_notes).toContain('streaming endpoint');
    expect(row.change_notice ?? '').toBe('');
    expect(row.pending_review).not.toBe(true);
  });

  it('puts the note in the brief the next worker is dispatched with', async () => {
    const task = await seedTask(db, 'open');
    await step(db, {
      page: 'enrich',
      task: shortId(task.id),
      note: 'prefer the streaming endpoint',
      fromUser: true,
    });
    const { out } = await step(db, { page: 'start', task: shortId(task.id) });
    expect(out).toContain('prefer the streaming endpoint');
  });

  // No push hook runs under the VS Code harness, so the step pages are the only channel — and
  // `progress` is the one a worker calls after every chunk. Until it printed the notice, a worker
  // heard about context added by another lane only when `complete` refused it at the finish line.
  it('reaches the worker on its next progress call, once, with the reconcile it owes', async () => {
    const task = await seedTask(db, 'in_progress');
    const sid = shortId(task.id);
    await step(db, {
      page: 'enrich',
      task: sid,
      role: 'triage',
      note: 'the API we are calling was deprecated this morning',
    });
    const first = await step(db, { page: 'progress', task: sid, text: 'wired the client' });
    expect(first.out).toContain('CHANGED WHILE YOU WORKED IT');
    expect(first.out).toContain('deprecated this morning');
    expect(first.out).toContain('[decision]');
    expect(first.out).toContain('"page":"revise"');
    const second = await step(db, { page: 'progress', task: sid, text: 'swapped the endpoint' });
    expect(second.out).not.toContain('deprecated this morning');
    expect(second.out).toContain('PENDING REVIEW');
  });

  it('leaves the notice for the worker when the triage lane logs progress on the task', async () => {
    const task = await seedTask(db, 'in_progress');
    const sid = shortId(task.id);
    await step(db, { page: 'enrich', task: sid, role: 'triage', note: 'prefer streaming' });
    const triage = await step(db, { page: 'progress', task: sid, role: 'triage', text: 'noted' });
    expect(triage.out).not.toContain('prefer streaming');
    expect((await readTask(db, task)).change_notice).toContain('prefer streaming');
  });

  it('is refused by the schema as a non-boolean, before anything is written', async () => {
    const task = await seedTask(db, 'in_progress');
    const { code } = await step(db, {
      page: 'enrich',
      task: shortId(task.id),
      note: 'a note',
      fromUser: 'yes',
    });
    expect(code).not.toBe(0);
    expect((await readTask(db, task)).dx_notes ?? '').not.toContain('a note');
  });
});
