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
 * The validate lane weighs the worker's completion receipt — per criterion, what it ran and what
 * came back — so the read-only pages a validator opens must print it. The receipt lives in the
 * dx_notes stamp, which the note list filters out, so each page used to show "Notes: none yet" on
 * a task in `validating` (msg:wbm0sjina9ohiv7occjd).
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-completion-receipt-root-'));

const AC1 = {
  ac: 1,
  checked: 'grep -n "lead" src/report.md',
  result: 'line 4: the lead statement',
  reachedFrom: 'src/extension/index.ts activate → code under test',
  exception: 1,
};
const AC2 = {
  ac: 2,
  checked: 'node -e "process.exit(0)"',
  result: 'exit 0, nothing printed',
  reachedFrom: 'src/extension/index.ts activate → code under test',
};

async function step(db: Surreal, payload: unknown): Promise<{ code: number; out: string }> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, out: out.join('\n') };
}

describe("the worker's completion receipt on a validating task", () => {
  let db: Surreal;
  let sid: string;

  beforeEach(async () => {
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
    const task: TaskRecord = await insertTask(
      db,
      {
        title: 'ship the report',
        summary: 'ship the report',
        verify: 'the report is written and its check exits 0',
        acs: ['the report leads with its finding', 'the check exits 0'],
      },
      { embedding: ZERO_EMBEDDING },
    );
    sid = shortId(task.id);
    expect((await step(db, { page: 'ac', task: sid, acChecks: [AC1] })).code).toBe(0);
    const done = await step(db, {
      page: 'complete',
      files: [],
      task: sid,
      evidence: 'report written, check run',
      check: 'node -e "process.exit(0)"',
      acChecks: [AC2],
    });
    expect(done.code).toBe(0);
    const [rows] = await db.query<[TaskRecord[]]>('SELECT state FROM $id', { id: task.id });
    expect(rows?.[0]?.state).toBe('validating');
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
  });

  it.each([
    ['show', { page: 'show' }],
    ['work', { page: 'work' }],
    ['start', { page: 'start' }],
  ])('prints every checked and result line on the %s page', async (_, page) => {
    const { code, out } = await step(db, { ...page, task: sid });
    expect(code).toBe(0);
    expect(out).toContain("Worker's completion receipt");
    for (const c of [AC1, AC2]) {
      expect(out).toContain(`checked: ${c.checked}`);
      expect(out).toContain(`result: ${c.result}`);
    }
  });
});
