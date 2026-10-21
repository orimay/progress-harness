import type { Surreal } from 'surrealdb';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskRecord } from './db/schema.ts';
import { ArgvKind } from './argv.ts';
import { CLI, type Caller } from './cli-env.ts';
import { createMemDb } from './db/engine.ts';
import { insertTask, listDeferred } from './db/tasks.ts';
import { shortId } from './display.ts';
import { runStep } from './step.ts';

/**
 * WHO IS CALLING is decided by the process, never by the payload.
 *
 * USER RULING, 2026-09-28: "nobody may pretend to be the user, ever. The possibility must not
 * exist at all." `fromUser` used to be a plain payload flag: the supervisor set it to force its
 * handoff through to a running worker, which labelled every handoff "THE USER added context" and
 * a worker obeyed a wrong one as the user's order (djlehjju7wyvhe0whb3i). Any worker could set it
 * too. The caller is now `CLI.caller`, set by the extension host's in-process runtime; a worker's
 * CLI process runs with the default, `agent`, and has no field to change it.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-caller-root-'));

async function seedTask(db: Surreal): Promise<TaskRecord> {
  const task = await insertTask(
    db,
    { title: 'a task a worker holds', summary: 'held task', verify: 'the suite is green' },
    { embedding: ZERO_EMBEDDING },
  );
  await db.query("UPDATE $id SET state = 'in_progress'", { id: task.id });
  return task;
}

async function readTask(db: Surreal, task: TaskRecord): Promise<TaskRecord> {
  const [rows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id: task.id });
  const row = rows?.[0];
  if (!row) throw new Error(`task ${task.id.toString()} vanished`);
  return row;
}

async function step(
  db: Surreal,
  caller: Caller,
  payload: unknown,
): Promise<{ code: number; out: string }> {
  const out: string[] = [];
  const spy = (...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  };
  const log = vi.spyOn(console, 'log').mockImplementation(spy);
  const error = vi.spyOn(console, 'error').mockImplementation(spy);
  const prev = CLI.caller;
  CLI.caller = caller;
  try {
    const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
    return { code, out: out.join('\n') };
  } finally {
    CLI.caller = prev;
    log.mockRestore();
    error.mockRestore();
  }
}

describe('the caller is the process, not a payload field', () => {
  let db: Surreal;

  beforeEach(async () => {
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
  });

  it('defaults to agent, so a CLI process nobody configured is never the user', () => {
    expect(CLI.caller).toBe('agent');
  });

  it('refuses an agent that claims fromUser, and writes nothing', async () => {
    const task = await seedTask(db);
    const res = await step(db, 'agent', {
      page: 'enrich',
      task: shortId(task.id),
      note: 'do it my way',
      fromUser: true,
    });
    expect(res.code).not.toBe(0);
    expect(res.out).toContain('fromUser');
    const row = await readTask(db, task);
    expect(row.dx_notes ?? '').not.toContain('do it my way');
    expect(row.change_notice ?? '').toBe('');
  });

  it('refuses the supervisor that claims fromUser too', async () => {
    const task = await seedTask(db);
    const res = await step(db, 'supervisor', {
      page: 'enrich',
      task: shortId(task.id),
      note: 'the bug is one line',
      fromUser: true,
    });
    expect(res.code).not.toBe(0);
    expect((await readTask(db, task)).dx_notes ?? '').not.toContain('the bug is one line');
  });

  it('labels the user as the user', async () => {
    const task = await seedTask(db);
    const res = await step(db, 'user', {
      page: 'enrich',
      task: shortId(task.id),
      note: 'the API was deprecated this morning',
    });
    expect(res.code).toBe(0);
    const row = await readTask(db, task);
    expect(row.change_notice).toContain('USER');
    expect(row.pending_review).toBe(true);
  });

  it('labels the supervisor as the supervisor, and still reaches the running worker', async () => {
    const task = await seedTask(db);
    const res = await step(db, 'supervisor', {
      page: 'enrich',
      task: shortId(task.id),
      note: 'stop editing until the question is answered',
    });
    expect(res.code).toBe(0);
    const row = await readTask(db, task);
    expect(row.change_notice).toContain('SUPERVISOR');
    expect(row.change_notice).not.toContain('THE USER');
    expect(row.pending_review).toBe(true);
  });

  it('keeps an agent from closing a task as the user', async () => {
    const task = await seedTask(db);
    const res = await step(db, 'agent', {
      page: 'state',
      task: shortId(task.id),
      to: 'done',
      fromUser: true,
    });
    expect(res.code).not.toBe(0);
    expect((await readTask(db, task)).state).toBe('in_progress');
  });

  // USER REPORT (msg h49ztnjpqvpr2mmuglrs): the dashboard's Wake button died on "the defer page
  // does not accept fromUser" — the flag the process stamps on a user call was then refused by a
  // page that never lists it.
  it('lets the user wake a deferred task', async () => {
    const task = await seedTask(db);
    const sid = shortId(task.id);
    await step(db, 'agent', { page: 'defer', task: sid, on: 'mcp:jira', reason: 'x', next: 'n' });
    expect(await listDeferred(db)).toHaveLength(1);
    const res = await step(db, 'user', { page: 'defer', task: sid, clear: true, reason: 'woken by the user' });
    expect(res.out).not.toContain('fromUser');
    expect(res.code).toBe(0);
    expect(await listDeferred(db)).toHaveLength(0);
  });

  it('lets the user defer a task', async () => {
    const task = await seedTask(db);
    const until = new Date(Date.now() + 3_600_000).toISOString();
    const res = await step(db, 'user', { page: 'defer', task: shortId(task.id), until, reason: 'later', next: 'redo' });
    expect(res.code).toBe(0);
    expect(await listDeferred(db)).toHaveLength(1);
  });

  it('still refuses an agent that sends fromUser to defer, and defers nothing', async () => {
    const task = await seedTask(db);
    const until = new Date(Date.now() + 3_600_000).toISOString();
    const res = await step(db, 'agent', {
      page: 'defer',
      task: shortId(task.id),
      until,
      reason: 'later',
      next: 'redo',
      fromUser: true,
    });
    expect(res.code).not.toBe(0);
    expect(await listDeferred(db)).toHaveLength(0);
  });
});

// The harness logs a background command's output to the task it serves (agent-runtime.ts
// `onBackground`). That line is the harness's, and it must not take the worker's mail.
describe('a progress line the host writes', () => {
  let db: Surreal;

  beforeEach(async () => {
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
  });

  it('is marked as the harness in the work log', async () => {
    const task = await seedTask(db);
    const res = await step(db, 'host', { page: 'progress', task: shortId(task.id), text: 'suite at 42%' });
    expect(res.code).toBe(0);
    const row = await readTask(db, task);
    expect(row.work_log?.at(-1)).toMatch(/^\[[^\]]+\] \[harness\] suite at 42%$/);
  });

  it('leaves the change notice for the worker that holds the task', async () => {
    const task = await seedTask(db);
    await step(db, 'supervisor', { page: 'enrich', task: shortId(task.id), note: 'run the e2e suite too' });
    const host = await step(db, 'host', { page: 'progress', task: shortId(task.id), text: 'suite at 42%' });
    expect(host.out).not.toContain('CHANGED WHILE YOU WORKED IT');
    const worker = await step(db, 'agent', { page: 'progress', task: shortId(task.id), text: 'fixed the probe' });
    expect(worker.out).toContain('CHANGED WHILE YOU WORKED IT');
    expect(worker.out).toContain('run the e2e suite too');
  });
});
