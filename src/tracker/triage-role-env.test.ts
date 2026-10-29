import type { Surreal } from 'surrealdb';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { insertTask } from './db/tasks.ts';
import { shortId } from './display.ts';
import { runStep } from './step.ts';

/**
 * USER REPORT (msg i0oeepcyyew4ej7pw2ku): a triage worker's bare step '{}' served an orphaned
 * task. The harness spawns triage with HARNESS_WORKER=triage; that env alone must keep bare '{}'
 * in the triage lane, with no "role" in the payload.
 */

const ROOT = mkdtempSync(join(tmpdir(), 'harness-triage-role-'));

async function step(db: Surreal, payload: unknown): Promise<string> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return out.join('\n');
}

describe('triage role from spawn env', () => {
  let db: Surreal;
  const saved = process.env.HARNESS_WORKER;

  beforeEach(async () => {
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    delete process.env.GUIDE_TASK_ID;
    delete process.env.GUIDE_MESSAGE_ID;
    ({ db } = await createMemDb());
  });

  afterEach(async () => {
    await db.close();
    if (saved === undefined) delete process.env.HARNESS_WORKER;
    else process.env.HARNESS_WORKER = saved;
    vi.restoreAllMocks();
  });

  it('bare {} under HARNESS_WORKER=triage serves no task', async () => {
    const task = await insertTask(
      db,
      { title: 'orphan task', summary: 'orphan task', verify: 'v', acs: ['a'] },
      { embedding: new Array<number>(384).fill(0) },
    );
    process.env.HARNESS_WORKER = 'triage';
    const out = await step(db, {});
    expect(out).not.toContain(shortId(task.id));
    expect(out).toContain('Triage clear');
  });

  it('bare {} with no role env still offers the task (baseline)', async () => {
    const task = await insertTask(
      db,
      { title: 'orphan task', summary: 'orphan task', verify: 'v', acs: ['a'] },
      { embedding: new Array<number>(384).fill(0) },
    );
    delete process.env.HARNESS_WORKER;
    const out = await step(db, {});
    expect(out).toContain(shortId(task.id));
  });
});
