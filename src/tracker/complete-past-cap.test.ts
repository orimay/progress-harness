import type { Surreal } from 'surrealdb';
import { mkdtempSync, writeFileSync } from 'node:fs';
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
 * Past the context cap, `complete` with criteria still open is refused unless the worker's last
 * progress entry says the work is done (`[done]`) — the cap must not turn unfinished work into a
 * finish (task b8obtg89j17ph375b3ad completed with 9 of 10 specs unfixed, 8 minutes past the cap).
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-past-cap-root-'));
const CAP_FILE = join(ROOT, 'context.json');

async function step(db: Surreal, payload: unknown): Promise<{ code: number; out: string }> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, out: out.join('\n') };
}

async function readTask(db: Surreal, task: TaskRecord): Promise<TaskRecord> {
  const [rows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id: task.id });
  return rows![0]!;
}

const complete = (sid: string) => ({
  page: 'complete',
  files: [],
  task: sid,
  evidence: 'fixed every spec',
  check: 'node -e "process.exit(0)"',
  acChecks: [
    {
      ac: 1,
      checked: 'node -e "process.exit(0)"',
      result: 'exit 0, 4 passed',
      reachedFrom: 'src/extension/index.ts activate → code under test',
    },
  ],
});

describe('complete past the context cap', () => {
  let db: Surreal;

  beforeEach(async () => {
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    process.env.GUIDE_CONTEXT_FILE = CAP_FILE;
    writeFileSync(CAP_FILE, JSON.stringify({ tokens: 120_000, soft: 100_000, hard: 160_000 }));
    ({ db } = await createMemDb());
  });

  afterEach(async () => {
    delete process.env.GUIDE_CONTEXT_FILE;
    await db.close();
    vi.restoreAllMocks();
  });

  const seed = (log: string[] = []) =>
    insertTask(
      db,
      {
        title: 'Speed up ten specs',
        summary: 'Speed up ten specs',
        acs: ['each spec is faster'],
        work_log: log,
      },
      { embedding: ZERO_EMBEDDING },
    );

  it('refuses with an open criterion and points to handoff', async () => {
    const task = await seed(['[2026-10-28T22:20:00.000Z] [task] profiled specs 3-10']);
    const { code, out } = await step(db, complete(shortId(task.id)));
    expect(code).toBe(1);
    expect(out).toContain('"page":"handoff"');
    expect((await readTask(db, task)).state).toBe('open');
  });

  it('refuses when the last entry only says the work is not done', async () => {
    const task = await seed(['[2026-10-28T22:20:00.000Z] [task] not done yet, 9 specs left']);
    const { code } = await step(db, complete(shortId(task.id)));
    expect(code).toBe(1);
  });

  it('passes when the last progress entry says the work is done', async () => {
    const task = await seed([
      '[2026-10-28T22:20:00.000Z] [task] [done] all ten specs fixed, suite green',
    ]);
    const { code } = await step(db, complete(shortId(task.id)));
    expect(code).toBe(0);
    expect((await readTask(db, task)).state).not.toBe('open');
  });

  it('passes when no criterion is open', async () => {
    const task = await seed();
    const sid = shortId(task.id);
    await step(db, {
      page: 'ac',
      task: sid,
      acChecks: [
        {
          ac: 1,
          checked: 'node -e "process.exit(0)"',
          result: 'exit 0, 40 passed',
          reachedFrom: 'src/extension/index.ts activate → code under test',
        },
      ],
    });
    const { code } = await step(db, complete(sid));
    expect(code).toBe(0);
  });

  it('passes under the cap', async () => {
    writeFileSync(CAP_FILE, JSON.stringify({ tokens: 50_000, soft: 100_000, hard: 160_000 }));
    const task = await seed();
    const { code } = await step(db, complete(shortId(task.id)));
    expect(code).toBe(0);
  });
});
