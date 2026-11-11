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
import { MACHINE, reviseRecipe } from './recipes/store.ts';
import { runStep } from './step.ts';

/**
 * A completion whose every criterion rests on judgement — or on grepping a file the worker wrote
 * itself — proves nothing, and a validator that says it did not re-run the work may not approve
 * it (msg flxnk7bcrb63stgncy27: `grep -q '## Open leads' progress.md` passed while leads stayed open).
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-judgement-only-root-'));
writeFileSync(join(ROOT, 'leads.md'), 'x\n');
const RUNS = 'node -e "process.exit(0)"';
const READS = 'grep -q "x" leads.md';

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

describe('complete refuses proof that is judgement only', () => {
  let db: Surreal;
  let task: TaskRecord;
  let sid: string;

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
    task = await insertTask(
      db,
      {
        title: 'cut suite time',
        summary: 'cut suite time',
        verify: 'suite faster',
        acs: ['suite is faster', 'no test fails'],
      },
      { embedding: ZERO_EMBEDDING },
    );
    sid = shortId(task.id);
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
  });

  it('refuses when every criterion only reads a file', async () => {
    const r = await step(db, {
      page: 'complete',
      task: sid,
      request: 'the user asked for this change; ran the product and saw it do exactly that',
      guides: ['lane'],
      files: [],
      evidence: 'leads written',
      check: READS,
      acChecks: [
        {
          ac: 1,
          checked: READS,
          result: 'line 1 holds x',
          reachedFrom: 'src/extension/index.ts activate → code under test',
          accepted: 'ran it from the product entry point and saw it work',
          acceptedBy: 'run',
        },
        {
          ac: 2,
          checked: READS,
          result: 'line 1 holds x, so lead listed',
          reachedFrom: 'src/extension/index.ts activate → code under test',
          accepted: 'ran it from the product entry point and saw it work',
          acceptedBy: 'run',
        },
      ],
    });
    expect(r.out).toContain('has no run-based proof');
    expect(await stateOf(db, task.id)).not.toBe('validating');
  });

  it('refuses when no criterion names a command at all', async () => {
    const r = await step(db, {
      page: 'complete',
      task: sid,
      request: 'the user asked for this change; ran the product and saw it do exactly that',
      guides: ['lane'],
      files: [],
      evidence: 'looked',
      check: RUNS,
      acChecks: [
        {
          ac: 1,
          checked: 'read src/a.ts:1-9',
          result: 'line 4 returns early on empty input',
          reachedFrom: 'src/extension/index.ts activate → code under test',
          accepted: 'ran it from the product entry point and saw it work',
          acceptedBy: 'run',
        },
        {
          ac: 2,
          checked: 'looked at it',
          result: 'footer shows new label',
          reachedFrom: 'src/extension/index.ts activate → code under test',
          accepted: 'ran it from the product entry point and saw it work',
          acceptedBy: 'run',
        },
      ],
    });
    expect(r.out).toContain('has no run-based proof');
    expect(await stateOf(db, task.id)).not.toBe('validating');
  });

  it('refuses when one criterion runs the work and another only reads', async () => {
    // Task 3s1sfe52nl5n77chfino: one proven criterion no longer carries the rest.
    const r = await step(db, {
      page: 'complete',
      task: sid,
      request: 'the user asked for this change; ran the product and saw it do exactly that',
      guides: ['lane'],
      files: [],
      evidence: 'ran it',
      check: `${RUNS} && ${READS}`,
      acChecks: [
        {
          ac: 1,
          checked: RUNS,
          result: 'exit 0, suite ran in 80s',
          reachedFrom: 'src/extension/index.ts activate → code under test',
          accepted: 'ran it from the product entry point and saw it work',
          acceptedBy: 'run',
        },
        {
          ac: 2,
          checked: READS,
          result: 'line 1 holds x',
          reachedFrom: 'src/extension/index.ts activate → code under test',
          accepted: 'ran it from the product entry point and saw it work',
          acceptedBy: 'run',
        },
      ],
    });
    expect(r.out).toContain('AC 2 has no run-based proof');
    expect(await stateOf(db, task.id)).not.toBe('validating');
  });

  it('refuses a validator verdict whose every criterion is a read or a judgement', async () => {
    // USER REPORT, 2026-11-01: k7vu1byv went to done on `grep -q` of a log, the run never happened.
    await step(db, {
      page: 'complete',
      task: sid,
      request: 'the user asked for this change; ran the product and saw it do exactly that',
      guides: ['lane'],
      files: [],
      evidence: 'ran it',
      check: RUNS,
      acChecks: [
        {
          ac: 1,
          checked: RUNS,
          result: 'exit 0, suite ran in 80s',
          reachedFrom: 'src/extension/index.ts activate → code under test',
          accepted: 'ran it from the product entry point and saw it work',
          acceptedBy: 'run',
        },
        {
          ac: 2,
          checked: RUNS,
          result: 'exit 0, 0 of 120 tests failed',
          reachedFrom: 'src/extension/index.ts activate → code under test',
          accepted: 'ran it from the product entry point and saw it work',
          acceptedBy: 'run',
        },
      ],
    });
    const r = await step(db, {
      page: 'complete',
      task: sid,
      request: 'the user asked for this change; ran the product and saw it do exactly that',
      guides: ['lane'],
      files: [],
      evidence: 'approve',
      check: READS,
      acChecks: [
        {
          ac: 1,
          checked: READS,
          result: 'line 1 holds x',
          reachedFrom: 'src/extension/index.ts activate → code under test',
          accepted: 'ran it from the product entry point and saw it work',
          acceptedBy: 'run',
        },
        {
          ac: 2,
          checked: 'read leads.md:1',
          result: 'suite green in log',
          reachedFrom: 'src/extension/index.ts activate → code under test',
          accepted: 'ran it from the product entry point and saw it work',
          acceptedBy: 'run',
          judged: 'log says green',
        },
      ],
    });
    expect(r.out).toContain('has no run-based proof');
    expect(await stateOf(db, task.id)).toBe('validating');
  });

  it('refuses a validator verdict that says the work was not re-run', async () => {
    await step(db, {
      page: 'complete',
      task: sid,
      request: 'the user asked for this change; ran the product and saw it do exactly that',
      guides: ['lane'],
      files: [],
      evidence: 'ran it',
      check: RUNS,
      acChecks: [
        {
          ac: 1,
          checked: RUNS,
          result: 'exit 0, suite ran in 80s',
          reachedFrom: 'src/extension/index.ts activate → code under test',
          accepted: 'ran it from the product entry point and saw it work',
          acceptedBy: 'run',
        },
        {
          ac: 2,
          checked: RUNS,
          result: 'exit 0, 0 of 120 tests failed',
          reachedFrom: 'src/extension/index.ts activate → code under test',
          accepted: 'ran it from the product entry point and saw it work',
          acceptedBy: 'run',
        },
      ],
    });
    expect(await stateOf(db, task.id)).toBe('validating');
    const r = await step(db, {
      page: 'complete',
      task: sid,
      request: 'the user asked for this change; ran the product and saw it do exactly that',
      guides: ['lane'],
      files: [],
      evidence: 'approve',
      check: RUNS,
      acChecks: [
        {
          ac: 1,
          checked: RUNS,
          result: 'exit 0, suite 80s; lint not re-run by me',
          reachedFrom: 'src/extension/index.ts activate → code under test',
          accepted: 'ran it from the product entry point and saw it work',
          acceptedBy: 'run',
        },
        {
          ac: 2,
          checked: RUNS,
          result: 'CI gain unmeasured, local 3 runs 80s',
          reachedFrom: 'src/extension/index.ts activate → code under test',
          accepted: 'ran it from the product entry point and saw it work',
          acceptedBy: 'run',
        },
      ],
    });
    expect(r.out).toContain('may not approve');
    expect(await stateOf(db, task.id)).toBe('validating');
  });
});
