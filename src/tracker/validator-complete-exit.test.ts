import type { Surreal } from 'surrealdb';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { insertTask } from './db/tasks.ts';
import { shortId } from './display.ts';
import { MACHINE, reviseRecipe } from './recipes/store.ts';
import { runStep } from './step.ts';

/** Audit 2026-10-25: ~45 passing validator verdicts came back as `Exit code 1`. */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const CHECK = 'node -e "process.exit(0)"';
const ROOT = mkdtempSync(join(tmpdir(), 'harness-validator-exit-'));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

async function step(db: Surreal, payload: unknown): Promise<{ code: number; out: string }> {
  const out: string[] = [];
  const log = vi
    .spyOn(console, 'log')
    .mockImplementation((...a: unknown[]) => void out.push(a.map(String).join(' ')));
  const err = vi
    .spyOn(console, 'error')
    .mockImplementation((...a: unknown[]) => void out.push(a.map(String).join(' ')));
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  err.mockRestore();
  return { code, out: out.join('\n') };
}

const proven = (ac: number) => ({
  ac,
  checked: CHECK,
  result: `exit 0 for criterion ${ac}`,
  reachedFrom: 'src/extension/index.ts activate → code under test',
  accepted: 'ran it from the product entry point and saw it work',
  acceptedBy: 'run',
});

describe('a validator verdict', () => {
  let db: Surreal;
  let sid: string;
  const saved = { root: process.env.GUIDE_PROJECT_ROOT, worker: process.env.HARNESS_WORKER };

  beforeEach(async () => {
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    delete process.env.HARNESS_WORKER;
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
    const task = await insertTask(
      db,
      {
        title: 't',
        summary: 't',
        verify: 'both hold',
        acs: ['the check exits 0', 'the check still exits 0'],
      },
      { embedding: ZERO_EMBEDDING },
    );
    sid = shortId(task.id);
    const first = await step(db, {
      page: 'complete',
      task: sid,
      request: 'the user asked for this change; ran the product and saw it do exactly that',
      guides: ['lane'],
      files: [],
      evidence: 'did it',
      check: CHECK,
      acChecks: [proven(1), proven(2)],
    });
    expect(first.code, first.out).toBe(0);
    process.env.HARNESS_WORKER = 'validate';
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
    for (const [k, v] of [
      ['GUIDE_PROJECT_ROOT', saved.root],
      ['HARNESS_WORKER', saved.worker],
    ] as const)
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
  });

  it('that passes exits 0', async () => {
    const { code, out } = await step(db, {
      page: 'complete',
      task: sid,
      request: 'the user asked for this change; ran the product and saw it do exactly that',
      guides: ['lane'],
      files: [],
      evidence: 're-ran',
      check: CHECK,
      acChecks: [proven(1), proven(2)],
    });
    expect(out).toContain('task is DONE');
    expect(code).toBe(0);
  });

  it('that is refused still exits non-zero', async () => {
    const { code, out } = await step(db, {
      page: 'complete',
      task: sid,
      request: 'the user asked for this change; ran the product and saw it do exactly that',
      guides: ['lane'],
      files: [],
      evidence: 're-ran',
      check: CHECK,
      acChecks: [proven(1)],
    });
    expect(out).not.toContain('task is DONE');
    expect(code).not.toBe(0);
  });
});

describe('a criterion the worker could only judge', () => {
  let db: Surreal;
  let sid: string;
  let taskId: unknown;
  const saved = { root: process.env.GUIDE_PROJECT_ROOT, worker: process.env.HARNESS_WORKER };

  beforeEach(async () => {
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    delete process.env.HARNESS_WORKER;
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
    const task = await insertTask(
      db,
      {
        title: 't',
        summary: 't',
        verify: 'both hold',
        acs: ['the check exits 0', 'the label reads well'],
      },
      { embedding: ZERO_EMBEDDING },
    );
    sid = shortId(task.id);
    taskId = task.id;
    const judged = {
      ac: 2,
      checked: 'looked at the label on screen',
      result: 'reads "Save"',
      reachedFrom: 'src/extension/index.ts activate → code under test',
      accepted: 'ran it from the product entry point and saw it work',
      acceptedBy: 'run',
      exception: 1,
    };
    const first = await step(db, {
      page: 'complete',
      task: sid,
      request: 'the user asked for this change; ran the product and saw it do exactly that',
      guides: ['lane'],
      files: [],
      evidence: 'did it',
      check: CHECK,
      acChecks: [proven(1), judged],
    });
    expect(first.code, first.out).toBe(0);
    process.env.HARNESS_WORKER = 'validate';
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
    for (const [k, v] of [
      ['GUIDE_PROJECT_ROOT', saved.root],
      ['HARNESS_WORKER', saved.worker],
    ] as const)
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
  });

  it('is named to the validator with its confirmAcs question before any complete', async () => {
    const { out } = await step(db, { page: 'start', task: sid });
    expect(out).toContain('Worker proved AC 2 by judgement only');
    expect(out).toContain(`{"page":"question","task":"${sid}","confirmAcs":[2]`);
    expect(out).not.toMatch(/AC 1(, \d)? by judgement only/);
  });

  it('once the user confirms, the first complete is accepted and the line is gone', async () => {
    const asked = await step(db, {
      page: 'question',
      task: sid,
      confirmAcs: [2],
      unclear: 'which label wording counts',
      ask: 'AC 2: label reads "Save" on screen — confirm?',
      verify: 'user confirms',
      summary: 'confirm label wording',
    });
    expect(asked.code, asked.out).toBe(0);
    const [rows] = await db.query<[{ questions: { id: string }[] }[]]>(
      'SELECT questions FROM $id',
      { id: taskId },
    );
    const qid = rows[0]!.questions[0]!.id;
    delete process.env.HARNESS_WORKER;
    const answered = await step(db, {
      page: 'answer',
      task: sid,
      question: qid,
      answer: 'yes, it reads Save',
    });
    expect(answered.code, answered.out).toBe(0);
    process.env.HARNESS_WORKER = 'validate';
    expect((await step(db, { page: 'start', task: sid })).out).not.toContain('by judgement only');
    const verdict = await step(db, {
      page: 'complete',
      task: sid,
      request: 'the user asked for this change; ran the product and saw it do exactly that',
      guides: ['lane'],
      files: [],
      evidence: 're-ran',
      check: CHECK,
      acChecks: [
        proven(1),
        {
          ac: 2,
          checked: 'user confirmed the label on screen',
          result: 'user answered: it reads Save',
          reachedFrom: 'src/extension/index.ts activate → code under test',
          accepted: 'ran it from the product entry point and saw it work',
          acceptedBy: 'run',
        },
      ],
    });
    expect(verdict.out).toContain('task is DONE');
    expect(verdict.code).toBe(0);
  });
});
