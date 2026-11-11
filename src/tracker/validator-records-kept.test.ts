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
import { MACHINE, reviseRecipe } from './recipes/store.ts';
import { runStep } from './step.ts';

/**
 * USER, 2026-10-14 (note dx66af83): a validator restarted, say on another model, goes on from the
 * criteria an earlier validator run already proved. Those records are the validator's own, apart
 * from the builder's, and a task sent back to a worker loses them.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-validator-records-root-'));
const FIRST = 'node -e "process.exit(0)"';
const SECOND = 'node -e "1"';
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

/** A task built with one criterion left to judgement, so it awaits a validator. */
async function validatingTask(db: Surreal): Promise<{ task: TaskRecord; sid: string }> {
  const task = await insertTask(
    db,
    {
      title: 'two commands',
      summary: 'two commands',
      verify: 'both run',
      acs: ['the first runs', 'the second runs'],
    },
    { embedding: ZERO_EMBEDDING },
  );
  const sid = shortId(task.id);
  const built = await step(db, {
    page: 'complete',
    task: sid,
    request: 'the user asked for this change; ran the product and saw it do exactly that',
    guides: ['lane'],
    files: [],
    evidence: 'built both',
    check: FIRST,
    acChecks: [
      {
        ac: 1,
        checked: FIRST,
        result: 'exit 0, first runs',
        reachedFrom: 'src/extension/index.ts activate → code under test',
        accepted: 'ran it from the product entry point and saw it work',
        acceptedBy: 'run',
      },
      {
        ac: 2,
        checked: LOOKED,
        result: 'second is wired',
        reachedFrom: 'src/extension/index.ts activate → code under test',
        accepted: 'ran it from the product entry point and saw it work',
        acceptedBy: 'run',
        exception: 1,
      },
    ],
  });
  expect(built.code).toBe(0);
  expect((await readTask(db, task)).state).toBe('validating');
  return { task, sid };
}

const recordFirst = (sid: string): unknown => ({
  page: 'ac',
  task: sid,
  acChecks: [
    {
      ac: 1,
      checked: FIRST,
      result: 'validator: exit 0, first runs',
      reachedFrom: 'src/extension/index.ts activate → code under test',
      accepted: 'ran it from the product entry point and saw it work',
      acceptedBy: 'run',
    },
  ],
});

describe("a validator's own criterion records", () => {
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

  it('are kept apart from the builder records and seed the next validator run', async () => {
    const { task, sid } = await validatingTask(db);
    const builderChecks = (await readTask(db, task)).ac_checks;
    expect((await step(db, recordFirst(sid))).code).toBe(0);
    const recorded = await readTask(db, task);
    expect(recorded.validated_acs).toEqual([
      {
        ac: 1,
        checked: FIRST,
        result: 'validator: exit 0, first runs',
        reachedFrom: 'src/extension/index.ts activate → code under test',
        accepted: 'ran it from the product entry point and saw it work',
        acceptedBy: 'run',
      },
    ]);
    expect(recorded.ac_checks).toEqual(builderChecks);

    // A restarted validator reads the record, then answers only what is left.
    const opened = await step(db, { page: 'start', task: sid });
    expect(opened.out).toContain('Validator records so far');
    expect(opened.out).toContain('validator: exit 0, first runs');
    const passed = await step(db, {
      page: 'complete',
      task: sid,
      request: 'the user asked for this change; ran the product and saw it do exactly that',
      guides: ['lane'],
      files: [],
      evidence: 're-ran both',
      check: `${FIRST} && ${SECOND}`,
      acChecks: [
        {
          ac: 2,
          checked: SECOND,
          result: 'exit 0, second runs',
          reachedFrom: 'src/extension/index.ts activate → code under test',
          accepted: 'ran it from the product entry point and saw it work',
          acceptedBy: 'run',
        },
      ],
    });
    expect(passed.code).toBe(0);
    expect((await readTask(db, task)).state).toBe('done');
  });

  it("are chained into the verdict's check when it leaves their command out", async () => {
    const { task, sid } = await validatingTask(db);
    await step(db, recordFirst(sid));
    const passed = await step(db, {
      page: 'complete',
      task: sid,
      request: 'the user asked for this change; ran the product and saw it do exactly that',
      guides: ['lane'],
      files: [],
      evidence: 're-ran the second',
      check: SECOND,
      acChecks: [
        {
          ac: 2,
          checked: SECOND,
          result: 'exit 0, second runs',
          reachedFrom: 'src/extension/index.ts activate → code under test',
          accepted: 'ran it from the product entry point and saw it work',
          acceptedBy: 'run',
        },
      ],
    });
    expect(passed.code).toBe(0);
    expect(passed.out).toContain(`ran: ${SECOND} && ${FIRST}`);
    expect((await readTask(db, task)).state).toBe('done');
  });

  it('are cleared when a reject sends the task back to a worker', async () => {
    const { task, sid } = await validatingTask(db);
    await step(db, recordFirst(sid));
    const rejected = await step(db, {
      page: 'reject',
      task: sid,
      acGaps: [{ ac: 2, gap: 'the second command is not wired' }],
      reason: 'second criterion unmet',
    });
    expect(rejected.code).toBe(0);
    const back = await readTask(db, task);
    expect(back.state).toBe('open');
    expect(back.validated_acs).toBeUndefined();
  });

  it('are cleared when a done task is reopened', async () => {
    const { task, sid } = await validatingTask(db);
    await step(db, recordFirst(sid));
    await step(db, {
      page: 'complete',
      task: sid,
      request: 'the user asked for this change; ran the product and saw it do exactly that',
      guides: ['lane'],
      files: [],
      evidence: 're-ran both',
      check: `${FIRST} && ${SECOND}`,
      acChecks: [
        {
          ac: 2,
          checked: SECOND,
          result: 'exit 0, second runs',
          reachedFrom: 'src/extension/index.ts activate → code under test',
          accepted: 'ran it from the product entry point and saw it work',
          acceptedBy: 'run',
        },
      ],
    });
    expect((await readTask(db, task)).validated_acs).toHaveLength(1);
    await db.query('UPDATE $id SET state = "open"', { id: task.id });
    expect((await readTask(db, task)).validated_acs).toBeUndefined();
  });

  it('survive a confirm question, which hands the task back to the validator', async () => {
    const { task, sid } = await validatingTask(db);
    await step(db, recordFirst(sid));
    await step(db, {
      page: 'question',
      task: sid,
      confirmAcs: [2],
      unclear: 'which wiring counts',
      ask: 'Second looks wired — confirm?',
      verify: 'user confirms',
      summary: 'Confirm second',
    });
    const qid = (await readTask(db, task)).questions?.[0]?.id;
    await step(db, { page: 'answer', task: sid, question: qid, answer: 'yes' });
    const back = await readTask(db, task);
    expect(back.state).toBe('validating');
    expect(back.validated_acs).toHaveLength(1);
  });

  // USER, 2026-10-15 (note dxc87820): a validator reports its progress so another validator can
  // pick up — its entries must stand apart from the worker's in the one work log.
  it("mark the validator's progress entries apart from the worker's", async () => {
    const { task, sid } = await validatingTask(db);
    await step(db, { page: 'progress', task: sid, text: '[finding] first re-ran, exit 0' });
    const log = (await readTask(db, task)).work_log ?? [];
    expect(log.at(-1)).toMatch(/^\[[^\]]+\] \[validator\] \[finding\] first re-ran, exit 0$/);
    expect(log.filter(e => e.includes('[validator]'))).toHaveLength(1);
  });

  // USER, 2026-10-20: the progress log did not say which lane a line came from. The harness names
  // the lane in `HARNESS_WORKER`; the line carries it.
  it('mark a progress entry with the lane named in HARNESS_WORKER', async () => {
    const saved = process.env.HARNESS_WORKER;
    try {
      const task = await insertTask(
        db,
        { title: 'lane', summary: 'lane', verify: 'v' },
        { embedding: ZERO_EMBEDDING },
      );
      const sid = shortId(task.id);
      process.env.HARNESS_WORKER = 'task';
      await step(db, { page: 'progress', task: sid, text: 'built it' });
      process.env.HARNESS_WORKER = 'triage';
      await step(db, { page: 'progress', task: sid, text: 'filed it' });
      process.env.HARNESS_WORKER = 'nonsense';
      await step(db, { page: 'progress', task: sid, text: 'odd lane' });
      delete process.env.HARNESS_WORKER;
      await step(db, { page: 'progress', task: sid, text: 'no lane' });
      const log = ((await readTask(db, task)).work_log ?? []).map(e =>
        e.replace(/^\[[^\]]+\] /, ''),
      );
      expect(log).toEqual(['[task] built it', '[triage] filed it', 'odd lane', 'no lane']);
    } finally {
      if (saved === undefined) delete process.env.HARNESS_WORKER;
      else process.env.HARNESS_WORKER = saved;
    }
  });
});
