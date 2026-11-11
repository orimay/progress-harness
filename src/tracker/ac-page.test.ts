// oxlint-disable typescript/require-await -- see below
// A test double that stands in for an async port is `async` because the PORT is — `spawn`,
// `judge`, `taskState`, `query` all return promises — not because it has anything to await. The
// rule reads the body and cannot see the contract; a forgotten await is still caught by
// `no-floating-promises`, which stays on.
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
 * Durable per-AC verification (`ac_checks` on a task): the `ac` page records and voids checks
 * MID-WORK; `complete` seeds its verified map from that record (so a criterion already verified is
 * not re-verified); reopening a done task for rework clears the record, because the prior done
 * verdict — whose claims those checks ARE — was wrong.
 *
 * Runs in-process exactly like `runtime.test.ts` (same `GUIDE_ENGINE=mem` engine), but drives
 * `runStep` against one shared `createMemDb` handle so multiple steps persist across calls.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);

const ROOT = mkdtempSync(join(tmpdir(), 'harness-ac-page-root-'));

afterEach(async () => {
  vi.restoreAllMocks();
});

async function seedTask(db: Surreal, title = 'verify the AC record'): Promise<TaskRecord> {
  return insertTask(
    db,
    {
      title,
      summary: title,
      acs: ['the first criterion states real scope', 'the second criterion states real scope'],
    },
    { embedding: ZERO_EMBEDDING },
  );
}

async function readTask(db: Surreal, task: TaskRecord): Promise<TaskRecord> {
  const [rows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id: task.id });
  const row = rows?.[0];
  if (!row) throw new Error(`task ${task.id.toString()} vanished`);
  return row;
}

/** Run one step and return its exit code plus every line printed to stdout. */
async function step(db: Surreal, payload: unknown): Promise<{ code: number; out: string[] }> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, out };
}

describe('the ac page (durable per-AC verification)', () => {
  let db: Surreal;

  beforeEach(async () => {
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
  });

  afterEach(async () => {
    await db.close();
  });

  it('records a per-AC check on the task and voids it with unverify', async () => {
    const task = await seedTask(db);
    const sid = shortId(task.id);

    const record = await step(db, {
      page: 'ac',
      task: sid,
      acChecks: [
        {
          ac: 1,
          checked: 'grep "verify the AC record" src/main.ts',
          result: 'one hit on line 42',
          reachedFrom: 'src/extension/index.ts activate → code under test',
          exception: 1,
        },
      ],
    });
    expect(record.code).toBe(0);
    expect((await readTask(db, task)).ac_checks).toEqual([
      {
        ac: 1,
        checked: 'grep "verify the AC record" src/main.ts',
        result: 'one hit on line 42',
        reachedFrom: 'src/extension/index.ts activate → code under test',
        exception: 1,
      },
    ]);

    const bad = await step(db, {
      page: 'ac',
      task: sid,
      acChecks: [
        {
          ac: 2,
          checked: 'x',
          result: 'y',
          reachedFrom: 'src/extension/index.ts activate → code under test',
        },
      ],
    });
    expect(bad.code).toBe(1);
    expect(bad.out.some(l => l.includes('was NOT recorded'))).toBe(true);
    expect((await readTask(db, task)).ac_checks).toHaveLength(1);

    const voided = await step(db, {
      page: 'ac',
      task: sid,
      acChecks: [{ ac: 1, unverify: true }],
    });
    expect(voided.code).toBe(0);
    expect((await readTask(db, task)).ac_checks ?? []).toHaveLength(0);
  });

  it('seeds complete from persisted ac_checks — no re-verification needed for a recorded criterion', async () => {
    const task = await seedTask(db);
    const sid = shortId(task.id);
    const recorded = await step(db, {
      page: 'ac',
      task: sid,
      acChecks: [
        {
          ac: 1,
          checked: 'grep "lead" src/report.md',
          result: 'lead statement found',
          reachedFrom: 'src/extension/index.ts activate → code under test',
          exception: 1,
        },
      ],
    });
    expect(recorded.code).toBe(0);

    const done = await step(db, {
      page: 'complete',
      files: [],
      task: sid,
      evidence: 'verified against the report',
      check: 'node -e "process.exit(0)"',
      acChecks: [
        {
          ac: 2,
          checked: 'node -e "process.exit(0)"',
          result: 'exit 0, one test passed',
          reachedFrom: 'src/extension/index.ts activate → code under test',
        },
      ],
    });
    expect(done.code).toBe(0);

    const stored = await readTask(db, task);
    // `validating`, not `done`: one `complete` is the BUILDER's claim, and it takes a second one
    // from the validate lane to finish the task. What this test is about — the persisted checks —
    // is unchanged by which of the two states the row is in.
    expect(stored.state).toBe('validating');
    // The completion's own record: the seeded criterion kept and marked judgement only (a read),
    // the new one added — a branch of the check that ran, so a proof.
    expect(stored.ac_checks).toEqual([
      {
        ac: 1,
        checked: 'grep "lead" src/report.md',
        result: 'lead statement found',
        reachedFrom: 'src/extension/index.ts activate → code under test',
        judgement: 'checked by command that only reads text, not one that runs the work',
        exception: 1,
      },
      {
        ac: 2,
        checked: 'node -e "process.exit(0)"',
        result: 'exit 0, one test passed',
        reachedFrom: 'src/extension/index.ts activate → code under test',
      },
    ]);
    expect(stored.dx_notes ?? '').toContain('Criteria proofs (2), not yet validated:');
    expect(stored.dx_notes ?? '').toContain('checked: grep "lead" src/report.md');
    expect(stored.dx_notes ?? '').toContain('checked: node -e "process.exit(0)"');
  });

  it('a persisted check alone does not complete the OTHER criterion — it must still be verified', async () => {
    const task = await seedTask(db);
    const sid = shortId(task.id);
    await step(db, {
      page: 'ac',
      task: sid,
      acChecks: [
        {
          ac: 1,
          checked: 'grep "lead" src/report.md',
          result: 'lead statement found',
          reachedFrom: 'src/extension/index.ts activate → code under test',
          exception: 1,
        },
      ],
    });

    const refused = await step(db, {
      page: 'complete',
      files: [],
      task: sid,
      evidence: 'verified against the report',
      check: 'node -e "process.exit(0)"',
    });
    expect(refused.code).toBe(1);
    expect(refused.out.some(l => l.includes('criterion 2'))).toBe(true);
    expect((await readTask(db, task)).state).toBe('open');
  });

  it('reopening a finished task clears its ac_checks', async () => {
    const task = await seedTask(db);
    const sid = shortId(task.id);
    await step(db, {
      page: 'ac',
      task: sid,
      acChecks: [
        {
          ac: 1,
          checked: 'grep "lead" src/report.md',
          result: 'lead statement found',
          reachedFrom: 'src/extension/index.ts activate → code under test',
          exception: 1,
        },
      ],
    });
    await step(db, {
      page: 'complete',
      files: [],
      task: sid,
      evidence: 'verified against the report',
      check: 'node -e "process.exit(0)"',
      acChecks: [
        {
          ac: 2,
          checked: 'node -e "process.exit(0)"',
          result: 'exit 0, one test passed',
          reachedFrom: 'src/extension/index.ts activate → code under test',
        },
      ],
    });
    expect((await readTask(db, task)).state).toBe('validating');

    const reopened = await step(db, { page: 'state', task: sid, to: 'open' });
    expect(reopened.code).toBe(0);

    const stored = await readTask(db, task);
    expect(stored.state).toBe('open');
    expect(stored.ac_checks ?? []).toHaveLength(0);
    expect(stored.dx_notes ?? '').toContain('Reopened for rework');
  });

  it('the work page shows the durable per-AC tally and hides it once cleared', async () => {
    const task = await seedTask(db);
    const sid = shortId(task.id);
    await step(db, {
      page: 'ac',
      task: sid,
      acChecks: [
        {
          ac: 1,
          checked: 'grep "lead" src/report.md',
          result: 'lead statement found',
          reachedFrom: 'src/extension/index.ts activate → code under test',
          exception: 1,
        },
      ],
    });

    const withTally = await step(db, { page: 'work', task: sid });
    expect(withTally.out.some(l => l.includes('Per-AC progress: 1/2 with a proof'))).toBe(true);
    expect(withTally.out.some(l => l.includes('still open: 2'))).toBe(true);

    await step(db, { page: 'ac', task: sid, acChecks: [{ ac: 1, unverify: true }] });
    const withoutTally = await step(db, { page: 'work', task: sid });
    expect(withoutTally.out.some(l => l.includes('Per-AC progress'))).toBe(false);
  });
});
