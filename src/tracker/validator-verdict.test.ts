import type { Surreal } from 'surrealdb';
import { mkdtempSync, readFileSync } from 'node:fs';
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
 * A VALIDATOR'S VERDICT. Measured 2026-10-03 (msg 6iav0l36): 4 of 5 validator completions were
 * refused for fields the validate brief never named, and one validator passed a task over a test
 * failure it called "a flake". The brief now carries the completion shape; sent as written, it is
 * accepted. A verdict that calls a failure a flake is refused until a [finding] gives the reason.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-validator-verdict-root-'));
const harness = readFileSync(join(import.meta.dirname, '..', 'extension', 'harness.ts'), 'utf8');
/** The completion template the validate brief hands its worker, exactly as written there. */
const BRIEF_SHAPE =
  /'  (\{"page":"complete","task":"<id>","evidence":[^']*\})'/.exec(harness)?.[1] ?? '';

async function readTask(db: Surreal, task: TaskRecord): Promise<TaskRecord> {
  const [rows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id: task.id });
  const row = rows?.[0];
  if (!row) throw new Error(`task ${task.id.toString()} vanished`);
  return row;
}

async function step(db: Surreal, payload: unknown): Promise<{ code: number; out: string[] }> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, out };
}

const complete = (sid: string, evidence: string, result = 'exit 0, 12 passed'): unknown => ({
  page: 'complete',
  task: sid,
  evidence,
  request: 'the user asked for this change; ran the product and saw it do exactly that',
  guides: ['lane'],
  files: [],
  check: 'node -e "process.exit(0)"',
  acChecks: [
    {
      ac: 1,
      checked: 'node -e "process.exit(0)"',
      result,
      reachedFrom: 'src/extension/index.ts activate → code under test',
      accepted: 'ran it from the product entry point and saw it work',
      acceptedBy: 'run',
    },
  ],
});

/** A task its worker has completed: it sits in `validating`, waiting on the validator's verdict. */
async function validatingTask(db: Surreal): Promise<{ task: TaskRecord; sid: string }> {
  const task = await insertTask(
    db,
    { title: 'ship the thing', summary: 'ship the thing', verify: 'the thing ships' },
    { embedding: ZERO_EMBEDDING },
  );
  const sid = shortId(task.id);
  expect((await step(db, complete(sid, 'built it and ran the check'))).code).toBe(0);
  expect((await readTask(db, task)).state).toBe('validating');
  return { task, sid };
}

describe("a validator's verdict", () => {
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

  it('sent in the shape the validate brief gives, is accepted and lands the task done', async () => {
    expect(BRIEF_SHAPE).not.toBe('');
    const { task, sid } = await validatingTask(db);
    const filled = BRIEF_SHAPE.replace('<id>', sid)
      .replace('<what you verified>', 're-ran the check against the real artifact')
      .replace('<cmd>', 'node -e \\"process.exit(0)\\"')
      .replace('<cmd run / file+lines read>', 'node -e \\"process.exit(0)\\"')
      .replace('<what it showed>', 'exit 0, nothing printed')
      .replace(
        '<asked → what delivery does for it>',
        'the user asked for this change; ran the product and saw it do exactly that',
      )
      .replace('<did from user seat → saw>', 'ran it from the product entry point and saw it work')
      .replace(
        '<openable start → path to the new work>',
        'src/extension/index.ts activate → code under test',
      )
      .replace('<product>', 'lane');
    const verdict = await step(db, JSON.parse(filled));
    expect(verdict.code).toBe(0);
    expect((await readTask(db, task)).state).toBe('done');
  });

  it('calling a failure a flake, with no reason logged, is refused and the task stays validating', async () => {
    const { task, sid } = await validatingTask(db);
    const verdict = await step(
      db,
      complete(sid, 'one test failed once, could not reproduce — a flake', 'exit 0 on re-run'),
    );
    expect(verdict.code).not.toBe(0);
    expect(verdict.out.join('\n')).toContain(
      'calls a failure a flake, and no reason for that is recorded',
    );
    expect((await readTask(db, task)).state).toBe('validating');
  });

  it('a flake named only in a per-criterion result is refused too', async () => {
    const { task, sid } = await validatingTask(db);
    const verdict = await step(db, complete(sid, 're-ran it', 'exit 0; earlier failure was flaky'));
    expect(verdict.code).not.toBe(0);
    expect((await readTask(db, task)).state).toBe('validating');
  });

  it('calling it a flake after a [finding] gives the reason, is accepted', async () => {
    const { task, sid } = await validatingTask(db);
    const logged = await step(db, {
      page: 'progress',
      task: sid,
      text: '[finding] flake: watch.test.ts — fails on the parent commit too, 2 of 5 re-runs',
    });
    expect(logged.code).toBe(0);
    const verdict = await step(
      db,
      complete(sid, 'one test failed once — a flake, reason logged', 'exit 0 on re-run'),
    );
    expect(verdict.code).toBe(0);
    expect((await readTask(db, task)).state).toBe('done');
  });

  describe('a flake task', () => {
    const flakeTask = (db: Surreal, tags: string[] = []): Promise<TaskRecord> =>
      tags.length
        ? insertTask(
            db,
            { title: 'watch test fails sometimes', summary: 'watch test fails sometimes', tags },
            { embedding: ZERO_EMBEDDING },
          )
        : insertTask(
            db,
            { title: 'fix a flaky test', summary: 'fix a flaky test', verify: 'it no longer flakes' },
            { embedding: ZERO_EMBEDDING },
          );
    const capture = (sid: string): unknown => ({
      page: 'progress',
      task: sid,
      text: '[finding] flake failure: watch.test.ts expected 3 to be 2',
    });

    it('one green run is refused', async () => {
      const task = await flakeTask(db);
      await step(db, capture(shortId(task.id)));
      const done = await step(db, complete(shortId(task.id), 'the flaky test is fixed', 'exit 0, 12 passed in one run'));
      expect(done.code).not.toBe(0);
      expect(done.out.join('\n')).toContain('clean runs');
      expect((await readTask(db, task)).state).not.toBe('validating');
    });

    it('with no captured failure is refused', async () => {
      const task = await flakeTask(db);
      const done = await step(db, complete(shortId(task.id), 'fixed', '10/10 runs passed'));
      expect(done.code).not.toBe(0);
      expect(done.out.join('\n')).toContain('flake failure:');
    });

    it('9 of 10 runs is refused', async () => {
      const task = await flakeTask(db);
      await step(db, capture(shortId(task.id)));
      const done = await step(db, complete(shortId(task.id), 'fixed', '9/10 runs passed'));
      expect(done.code).not.toBe(0);
    });

    it('tagged flake but not worded so is gated too', async () => {
      const task = await flakeTask(db, ['flake']);
      const done = await step(db, complete(shortId(task.id), 'fixed', 'exit 0, 12 passed in one run'));
      expect(done.code).not.toBe(0);
      expect(done.out.join('\n')).toContain('flake failure:');
    });

    it('with captured failure and 10 clean runs passes builder then validator', async () => {
      const task = await flakeTask(db);
      const sid = shortId(task.id);
      await step(db, capture(sid));
      expect((await step(db, complete(sid, 'fixed', '10/10 runs passed'))).code).toBe(0);
      expect((await readTask(db, task)).state).toBe('validating');
      expect((await step(db, complete(sid, 're-ran', '10 clean runs, exit 0'))).code).toBe(0);
      expect((await readTask(db, task)).state).toBe('done');
    });

    it('validator with one green run is refused', async () => {
      const task = await flakeTask(db);
      const sid = shortId(task.id);
      await step(db, capture(sid));
      expect((await step(db, complete(sid, 'fixed', '10/10 runs passed'))).code).toBe(0);
      expect((await step(db, complete(sid, 're-ran', 'exit 0, 12 passed in one run'))).code).not.toBe(0);
      expect((await readTask(db, task)).state).toBe('validating');
    });
  });

  describe("after the builder recorded every criterion with the 'ac' page", () => {
    async function recordedThenCompleted(): Promise<{ task: TaskRecord; sid: string }> {
      const task = await insertTask(
        db,
        {
          title: 'ship two things',
          summary: 'ship two things',
          verify: 'both ship',
          acs: ['first thing ships', 'second thing ships'],
        },
        { embedding: ZERO_EMBEDDING },
      );
      const sid = shortId(task.id);
      const recorded = await step(db, {
        page: 'ac',
        task: sid,
        acChecks: [
          {
            ac: 1,
            checked: 'grep first src/a.ts',
            result: 'one hit on line 3',
            reachedFrom: 'src/extension/index.ts activate → code under test',
            accepted: 'ran it from the product entry point and saw it work',
            acceptedBy: 'run',
            exception: 1,
          },
          {
            ac: 2,
            checked: 'node -e "process.exit(0)"',
            result: 'exit 0, second thing builds',
            reachedFrom: 'src/extension/index.ts activate → code under test',
            accepted: 'ran it from the product entry point and saw it work',
            acceptedBy: 'run',
          },
        ],
      });
      expect(recorded.code).toBe(0);
      const built = await step(db, {
        page: 'complete',
        task: sid,
        request: 'the user asked for this change; ran the product and saw it do exactly that',
        guides: ['lane'],
        files: [],
        evidence: 'built both',
        check: 'node -e "process.exit(0)"',
      });
      expect(built.code).toBe(0);
      expect((await readTask(db, task)).state).toBe('validating');
      return { task, sid };
    }

    it('a validator completing with evidence and check only is refused, task not done', async () => {
      const { task, sid } = await recordedThenCompleted();
      const verdict = await step(db, {
        page: 'complete',
        task: sid,
        request: 'the user asked for this change; ran the product and saw it do exactly that',
        guides: ['lane'],
        files: [],
        evidence: 're-ran the check',
        check: 'node -e "process.exit(0)"',
      });
      expect(verdict.code).not.toBe(0);
      expect(verdict.out.join('\n')).toContain('2 criteria not yet verified');
      expect((await readTask(db, task)).state).toBe('validating');
    });

    it('a validator with one acChecks entry per criterion lands the task done', async () => {
      const { task, sid } = await recordedThenCompleted();
      const verdict = await step(db, {
        page: 'complete',
        task: sid,
        request: 'the user asked for this change; ran the product and saw it do exactly that',
        guides: ['lane'],
        files: [],
        evidence: 're-ran both checks',
        check: 'node -e "process.exit(0)"',
        acChecks: [
          {
            ac: 1,
            checked: 'node -e "process.exit(0)"',
            result: 'exit 0, first thing runs',
            reachedFrom: 'src/extension/index.ts activate → code under test',
            accepted: 'ran it from the product entry point and saw it work',
            acceptedBy: 'run',
          },
          {
            ac: 2,
            checked: 'node -e "process.exit(0)"',
            result: 'exit 0, second thing runs',
            reachedFrom: 'src/extension/index.ts activate → code under test',
            accepted: 'ran it from the product entry point and saw it work',
            acceptedBy: 'run',
          },
        ],
      });
      expect(verdict.code).toBe(0);
      expect((await readTask(db, task)).state).toBe('done');
    });

    it("a reject clears the builder's check on the rejected criterion only", async () => {
      const { task, sid } = await recordedThenCompleted();
      const rejected = await step(db, {
        page: 'reject',
        task: sid,
        acGaps: [{ ac: 1, gap: 'src/a.ts has no test for the first thing' }],
        reason: 'first thing untested',
      });
      expect(rejected.code).toBe(0);
      expect((await readTask(db, task)).ac_checks?.map(c => c.ac)).toEqual([2]);
      const again = await step(db, {
        page: 'complete',
        task: sid,
        request: 'the user asked for this change; ran the product and saw it do exactly that',
        guides: ['lane'],
        files: [],
        evidence: 'built both again',
        check: 'node -e "process.exit(0)"',
      });
      expect(again.code).not.toBe(0);
      expect(again.out.join('\n')).toContain('1 criterion not yet verified');
      expect((await readTask(db, task)).state).toBe('open');
    });
  });
});
