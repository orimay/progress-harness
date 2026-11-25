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
import { SEED } from './recipes/seed.ts';
import { MACHINE, reviseRecipe } from './recipes/store.ts';
import { runStep } from './step.ts';

/**
 * msg 1iiri14g: a validator's verdict moves a task to done only when each criterion it answers is
 * proven by a command in its check. One no command can prove goes to the user as a confirm
 * question; their answer hands the task back to the validator, and only then may it pass.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-validator-foreign-log-root-'));
const CHECK = 'node -e "process.exit(0)"';
const LOOKED = 'read src/webview/components/TaskRow.vue lines 10-20';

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
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, out: out.join('\n') };
}

const verdict = (sid: string): unknown => ({
  page: 'complete',
  task: sid,
  request: 'the user asked for this change; ran the product and saw it do exactly that',
  guides: ['lane'],
  files: [],
  evidence: 're-ran the command, looked at the label',
  check: CHECK,
  acChecks: [
    {
      ac: 1,
      checked: CHECK,
      result: 'exit 0, command runs',
      reachedFrom: 'src/extension/index.ts activate → code under test',
      accepted: 'ran it from the product entry point and saw it work',
      acceptedBy: 'run',
    },
    {
      ac: 2,
      checked: LOOKED,
      result: 'label reads "judgement only"',
      reachedFrom: 'src/extension/index.ts activate → code under test',
      accepted: 'ran it from the product entry point and saw it work',
      acceptedBy: 'run',
    },
  ],
});

/** A task with one criterion a command proves and one only a look can, built and awaiting a validator. */
async function validatingTask(db: Surreal): Promise<{ task: TaskRecord; sid: string }> {
  const task = await insertTask(
    db,
    {
      title: 'label judged criteria',
      summary: 'label judged criteria',
      verify: 'label shows',
      acs: ['the command runs', 'the label reads right'],
    },
    { embedding: ZERO_EMBEDDING },
  );
  const sid = shortId(task.id);
  const v = verdict(sid) as { acChecks: object[] };
  // The builder declares the look as exception 1: no command can exist for it.
  const built = await step(db, {
    ...v,
    acChecks: [v.acChecks[0], { ...v.acChecks[1], exception: 1 }],
    request: 'the user asked for this change; ran the product and saw it do exactly that',
    guides: ['lane'],
    files: [],
    evidence: 'built the label',
  });
  expect(built.code).toBe(0);
  expect((await readTask(db, task)).state).toBe('validating');
  return { task, sid };
}

const WORKER_LOG = join(mkdtempSync(join(tmpdir(), 'harness-worker-run-')), 'checks.log');
writeFileSync(WORKER_LOG, '201 passed\n');
const READ_WORKER_LOG = `grep -q '201 passed' ${WORKER_LOG}`;

function readVerdict(sid: string, check: string, checked: string): unknown {
  const v = verdict(sid) as { acChecks: object[] };
  return {
    ...v,
    check: `${CHECK} && ${check}`,
    acChecks: [v.acChecks[0], { ...v.acChecks[1], checked, result: 'exit 0, grep found the line "201 passed" in the log', exception: 2 }],
  };
}

describe('a validator verdict resting on a run log', () => {
  let db: Surreal;
  let savedRoot: string | undefined;

  beforeEach(async () => {
    savedRoot = process.env.GUIDE_PROJECT_ROOT;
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
    if (savedRoot === undefined) delete process.env.GUIDE_PROJECT_ROOT;
    else process.env.GUIDE_PROJECT_ROOT = savedRoot;
  });

  it('is refused when the log is one the worker left behind', async () => {
    const { task, sid } = await validatingTask(db);
    const refused = await step(db, readVerdict(sid, READ_WORKER_LOG, READ_WORKER_LOG));
    expect(refused.out).toContain(`AC 2 reads ${WORKER_LOG}`);
    expect((await readTask(db, task)).state).toBe('validating');
  });

  it("passes when the validator's own check re-runs and writes the log it reads", async () => {
    const { task, sid } = await validatingTask(db);
    const own = join(mkdtempSync(join(tmpdir(), 'harness-validator-run-')), 'checks.log');
    const rerun = `node -e "console.log('201 passed')" > ${own} 2>&1 && grep -q '201 passed' ${own}`;
    const passed = await step(db, readVerdict(sid, rerun, rerun));
    expect(passed.out).not.toContain('a log this check did not write');
    expect(passed.code).toBe(0);
    expect((await readTask(db, task)).state).toBe('done');
  });
});
