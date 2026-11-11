import type { Surreal } from 'surrealdb';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskRecord } from './db/schema.ts';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { insertTask, listTasksAwaitingValidation } from './db/tasks.ts';
import { shortId } from './display.ts';
import { MACHINE, reviseRecipe } from './recipes/store.ts';
import { runStep } from './step.ts';

/**
 * The `validating` state — the gap between "a worker says it is finished" and "it counts as
 * finished". What these pin down is the thing the state exists for: a task whose builder has
 * completed it is NOT done, it is selectable by the validator alone, and only a SECOND completion
 * (the validator's own, independent one) lands it.
 *
 * The state has to survive a restart with no queue file and no handoff, which is the whole reason
 * it lives on the row rather than in the extension's storage — so `listTasksAwaitingValidation` is
 * tested as what it is: the validate lane's entire backlog.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-validating-root-'));

async function seedTask(db: Surreal, title = 'ship the validating state'): Promise<TaskRecord> {
  return insertTask(
    db,
    { title, summary: title, verify: 'the state is written and read back' },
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

/** A completion the gate accepts: evidence, an executed check, and the one criterion verified. */
const complete = (sid: string, evidence: string): unknown => ({
  page: 'complete',
  task: sid,
  evidence,
  request: 'the user asked for this change; ran the product and saw it do exactly that',
  guides: ['lane'],
  files: [],
  check: 'node -e "process.exit(0)"',
  acChecks: [
    {
      ac: 1,
      checked: 'node -e "process.exit(0)"',
      result: 'exit 0, the state round-tripped through the row',
      reachedFrom: 'src/extension/index.ts activate → code under test',
      accepted: 'ran it from the product entry point and saw it work',
      acceptedBy: 'run',
    },
  ],
});

describe('the validating state', () => {
  let db: Surreal;

  beforeEach(async () => {
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
    await reviseRecipe(db, {
      op: 'guide:lane',
      scope: MACHINE,
      body: {
        paths: ['src'],
        carveOut: false,
        steps:
          'Start: fresh temp project. Drive: run the lane like the user does, from the command palette. Outcome: one change lands, board shows it. Pass: exactly one change. Fail: none or many. Traps: stale daemon. Fallback: walk stories through code, check edge tests.',
      },
      expect: 0,
      reason: 'test guide',
      source: 'user',
    });
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
  });

  it('lands a completed task in validating, NOT done — and says so on the receipt', async () => {
    const task = await seedTask(db);
    const sid = shortId(task.id);
    const done = await step(db, complete(sid, 'built it and ran the check'));
    expect(done.code).toBe(0);
    expect((await readTask(db, task)).state).toBe('validating');
    // The receipt is the only thing a finishing worker reads; if it says "done" the worker reports
    // the task finished and the validator's verdict arrives after everyone stopped listening.
    expect(done.out.some(l => l.includes('AWAITING VALIDATION'))).toBe(true);
  });

  it('is what the validate lane selects on — the backlog is a query, not a handoff', async () => {
    const task = await seedTask(db);
    expect(await listTasksAwaitingValidation(db)).toEqual([]);
    await step(db, complete(shortId(task.id), 'built it and ran the check'));
    const waiting = await listTasksAwaitingValidation(db);
    expect(waiting.map(t => String(t.id))).toEqual([String(task.id)]);
  });

  it('is landed by the SECOND completion, and keeps both claims side by side', async () => {
    const task = await seedTask(db);
    const sid = shortId(task.id);
    await step(db, complete(sid, 'built it and ran the check'));
    const validated = await step(db, complete(sid, 're-ran the check against the real artifact'));
    expect(validated.code).toBe(0);

    const stored = await readTask(db, task);
    expect(stored.state).toBe('done');
    expect(await listTasksAwaitingValidation(db)).toEqual([]);
    // Two stamps, distinguishable: an independent re-check is a different claim from the builder's.
    expect(stored.dx_notes ?? '').toContain('Verified: built it and ran the check');
    expect(stored.dx_notes ?? '').toContain(
      'Validated (independent re-check): re-ran the check against the real artifact',
    );
  });

  it('opens READ-ONLY on the start page — the validator looks, it does not claim', async () => {
    const task = await seedTask(db);
    const sid = shortId(task.id);
    await step(db, complete(sid, 'built it and ran the check'));

    const opened = await step(db, { page: 'start', task: sid });
    expect(opened.code).toBe(0);
    // Claiming it would un-finish a task nobody is working AND make the Tasks tab show the
    // validator's row as the one in progress while the task lane works a different task.
    expect((await readTask(db, task)).state).toBe('validating');
    expect(opened.out.some(l => l.includes('[validating]'))).toBe(true);
  });

  it('does not block the task lane: a validating task is not the one in-progress task', async () => {
    const validating = await seedTask(db, 'the task under validation');
    const next = await seedTask(db, 'the task the lane moved on to');
    await step(db, complete(shortId(validating.id), 'built it and ran the check'));

    // The whole reason the two lanes were split: while one task is validated another is worked.
    const started = await step(db, { page: 'start', task: shortId(next.id) });
    expect(started.code).toBe(0);
    expect((await readTask(db, next)).state).toBe('in_progress');
    expect((await readTask(db, validating)).state).toBe('validating');
  });
});
