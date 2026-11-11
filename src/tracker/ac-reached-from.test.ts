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
 * Wired, not modelled: every per-criterion proof names where the RUNNING product reaches the new
 * code ("reachedFrom"), or why the criterion is not about what the product does ("noEntryPoint").
 * Nine tasks closed on an in-memory model only their own unit tests called; this makes that claim
 * impossible to file without saying so.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const RUNS = 'node -e "process.exit(0)"';
/** A project root of its own, so uncommitted files in the real repo cannot trip the commit gate. */
const ROOT = mkdtempSync(join(tmpdir(), 'harness-ac-reached-from-root-'));

async function step(db: Surreal, payload: unknown): Promise<{ code: number; out: string }> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, out: out.join('\n') };
}

async function stateOf(db: Surreal, id: TaskRecord['id']): Promise<string | undefined> {
  const [rows] = await db.query<[TaskRecord[]]>('SELECT state FROM $id', { id });
  return rows?.[0]?.state;
}

describe('each criterion names where the product reaches it', () => {
  let db: Surreal;
  let task: TaskRecord;
  let sid: string;
  let savedRoot: string | undefined;

  beforeEach(async () => {
    savedRoot = process.env.GUIDE_PROJECT_ROOT;
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
    task = await insertTask(
      db,
      {
        title: 'weave lane lands changes',
        summary: 'weave lane lands changes',
        verify: 'lands',
        acs: ['weave lane lands one change at a time'],
      },
      { embedding: ZERO_EMBEDDING },
    );
    sid = shortId(task.id);
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
    if (savedRoot === undefined) delete process.env.GUIDE_PROJECT_ROOT;
    else process.env.GUIDE_PROJECT_ROOT = savedRoot;
  });

  const complete = (entry: Record<string, unknown>) =>
    step(db, {
      page: 'complete',
      files: [],
      task: sid,
      evidence: 'ran it',
      check: RUNS,
      acChecks: [{ ac: 1, checked: RUNS, result: 'exit 0, landed one', ...entry }],
    });

  it('refuses a proof that says nothing about the product entry point', async () => {
    const r = await complete({});
    expect(r.out).toContain('"reachedFrom"');
    expect(r.code).not.toBe(0);
    expect(await stateOf(db, task.id)).toBe('open');
  });

  it('refuses a reachedFrom that points only at test files', async () => {
    const r = await complete({
      reachedFrom: 'src/engine/lane-pool.test.ts calls weave() directly',
    });
    expect(r.out).toContain('only tests');
    expect(await stateOf(db, task.id)).toBe('open');
  });

  it('refuses a vacuous reachedFrom', async () => {
    const r = await complete({ reachedFrom: 'the product' });
    expect(r.out).toContain('"reachedFrom"');
    expect(await stateOf(db, task.id)).toBe('open');
  });

  it('refuses a reachedFrom that names no file', async () => {
    const r = await complete({ reachedFrom: 'createTaskSupervisor -> spawnInLane -> runLanes' });
    expect(r.out).toContain('names nothing that can be opened');
    expect(await stateOf(db, task.id)).toBe('open');
  });

  it('accepts a product entry point with its call path', async () => {
    const r = await complete({
      reachedFrom:
        'src/extension/task-supervisor.ts:904 runLanes → weave() on every validated lane',
    });
    expect(r.out).not.toContain('"reachedFrom"');
    expect(await stateOf(db, task.id)).toBe('validating');
  });

  it('accepts noEntryPoint with a reason for a criterion that is not product behaviour', async () => {
    const r = await complete({
      noEntryPoint: 'criterion is about the wording of a doc, nothing runs it',
    });
    expect(await stateOf(db, task.id)).toBe('validating');
    expect(r.out).not.toContain('"reachedFrom"');
  });

  it('the ac page refuses a mid-work record without it too', async () => {
    const r = await step(db, {
      page: 'ac',
      task: sid,
      acChecks: [{ ac: 1, checked: RUNS, result: 'exit 0, landed one' }],
    });
    expect(r.out).toContain('NOT recorded');
    expect(r.out).toContain('"reachedFrom"');
  });

  it('a mid-work record keeps reachedFrom so complete accepts it later', async () => {
    await step(db, {
      page: 'ac',
      task: sid,
      acChecks: [
        {
          ac: 1,
          checked: RUNS,
          result: 'exit 0, landed one',
          reachedFrom: 'src/extension/task-supervisor.ts:904 runLanes → weave()',
        },
      ],
    });
    await step(db, { page: 'complete', files: [], task: sid, evidence: 'ran it', check: RUNS });
    expect(await stateOf(db, task.id)).toBe('validating');
  });
});
