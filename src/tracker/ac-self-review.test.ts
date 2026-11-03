// oxlint-disable typescript/require-await -- same reason as ac-page.test.ts: the port is async.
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

/** A worker reviews each criterion before `complete`, and an unmet one becomes a subtask. */

const ROOT = mkdtempSync(join(tmpdir(), 'harness-ac-self-review-'));

async function step(db: Surreal, payload: unknown): Promise<{ code: number; text: string }> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, text: out.join('\n') };
}

const SELF_REVIEW = /review each criterion/i;

describe('AC self-review before complete', () => {
  let db: Surreal;
  const savedWorker = process.env.HARNESS_WORKER;

  beforeEach(async () => {
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
  });

  afterEach(async () => {
    await db.close();
    if (savedWorker === undefined) delete process.env.HARNESS_WORKER;
    else process.env.HARNESS_WORKER = savedWorker;
    vi.restoreAllMocks();
  });

  it('complete help tells the worker to review each criterion and names extend/split for an unmet one', async () => {
    const { code, text } = await step(db, { help: 'complete' });
    expect(code).toBe(0);
    expect(text).toMatch(SELF_REVIEW);
    expect(text).toContain('{"page":"extend"');
    expect(text).toContain('{"page":"split"');
    expect(text).toMatch(/ONE subtask for all unmet/);
  });

  it('the worker start page lists the criteria and carries the self-review line', async () => {
    process.env.HARNESS_WORKER = 'task';
    const task = await insertTask(
      db,
      { title: 'Probe', summary: 'Probe task', verify: 'probe done', acs: ['first probe criterion'] },
      { embedding: new Array<number>(384).fill(0) },
    );
    const { code, text } = await step(db, { page: 'start', task: shortId(task.id) });
    expect(code).toBe(0);
    expect(text).toContain('first probe criterion');
    expect(text).toMatch(SELF_REVIEW);
    expect(text).toContain('{"page":"extend"');
    expect(text).toMatch(/ONE subtask for all unmet/);
  });

  it('the start page without criteria stays free of the self-review line', async () => {
    process.env.HARNESS_WORKER = 'task';
    const task = await insertTask(
      db,
      { title: 'Bare', summary: 'Bare task', verify: 'bare done' },
      { embedding: new Array<number>(384).fill(0) },
    );
    const { text } = await step(db, { page: 'start', task: shortId(task.id) });
    expect(text).not.toMatch(SELF_REVIEW);
  });
});
