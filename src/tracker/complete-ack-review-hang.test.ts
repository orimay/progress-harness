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

const ZERO_EMBEDDING = new Array<number>(384).fill(0);

async function step(db: Surreal, payload: unknown): Promise<{ code: number; out: string[] }> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  try {
    const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
    return { code, out };
  } finally {
    log.mockRestore();
  }
}

describe('complete carrying acknowledgeReview and acChecks', () => {
  let db: Surreal;
  let prior: string | undefined;
  let root: string;
  beforeEach(async () => {
    prior = process.env.GUIDE_PROJECT_ROOT;
    root = mkdtempSync(join(tmpdir(), 'guide-ack-hang-'));
    process.env.GUIDE_PROJECT_ROOT = root;
    db = await createMemDb();
  });
  afterEach(async () => {
    await db.close();
    if (prior === undefined) delete process.env.GUIDE_PROJECT_ROOT;
    else process.env.GUIDE_PROJECT_ROOT = prior;
  });

  it('answers instead of hanging', async () => {
    const task = await insertTask(
      db,
      { title: 'spacing', summary: 'spacing', verify: 'it matches', acs: ['Spacing matches'] } as never,
      { embedding: ZERO_EMBEDDING },
    );
    const sid = shortId(task.id);
    await step(db, { page: 'start', task: sid });
    const payload = {
      page: 'complete',
      task: sid,
      acknowledgeReview: true,
      evidence: 'Measured **all** screens.\n- one\n- two',
      check: `cd ${root} && true </dev/null`,
      acChecks: [{ ac: 1, checked: `cd ${root} && true </dev/null`, result: '2 files, 48 tests passed', reachedFrom: 'apps/pwa → Events page' }],
    };
    const first = await step(db, payload);
    const second = await step(db, payload);
    expect([first.code, second.code].every(c => typeof c === 'number')).toBe(true);
  }, 30_000);
});
