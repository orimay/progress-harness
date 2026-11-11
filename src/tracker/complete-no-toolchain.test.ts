import type { Surreal } from 'surrealdb';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskRecord } from './db/schema.ts';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { insertTask } from './db/tasks.ts';
import { shortId } from './display.ts';
import { SEED } from './recipes/seed.ts';
import { MACHINE, reviseRecipe } from './recipes/store.ts';
import { runStep } from './step.ts';

/**
 * A PROJECT WITH NO TOOLCHAIN (msg 0yup6sxm6f4gr8atqbvs): no VCS, no typecheck script, no lint.
 * Nothing may pass because a tool was missing. Each criterion is proven by a command that ran in
 * this `complete`, or it is marked judgement only; either gap, or a floor that could not run,
 * keeps the task off done until a validator answers every criterion.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const CHECK = 'node -e "process.exit(0)"';
const ROOT = mkdtempSync(join(tmpdir(), 'harness-no-toolchain-'));
writeFileSync(join(ROOT, 'thing.txt'), 'the thing\n');

afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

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
  const row = rows?.[0];
  if (!row) throw new Error(`task ${task.id.toString()} vanished`);
  return row;
}

const proven = (ac: number, result: string) => ({
  ac,
  checked: CHECK,
  result,
  reachedFrom: 'src/extension/index.ts activate → code under test',
  accepted: 'ran it from the product entry point and saw it work',
  acceptedBy: 'run',
});

function complete(sid: string, acChecks: unknown[]) {
  return {
    page: 'complete',
    task: sid,
    request: 'the user asked for this change; ran the product and saw it do exactly that',
    guides: ['lane'],
    files: [],
    evidence: 'did the work and ran the check',
    check: CHECK,
    acChecks,
  };
}

describe('completing in a project with no VCS, no typecheck script and no lint', () => {
  let db: Surreal;
  let task: TaskRecord;
  let sid: string;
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
    task = await insertTask(
      db,
      {
        title: 'the task',
        summary: 'the task',
        verify: 'both hold',
        acs: ['the check exits 0', 'the file reads well'],
      },
      { embedding: ZERO_EMBEDDING },
    );
    sid = shortId(task.id);
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
    if (savedRoot === undefined) delete process.env.GUIDE_PROJECT_ROOT;
    else process.env.GUIDE_PROJECT_ROOT = savedRoot;
  });

  it('is a fixture with none of those tools', () => {
    expect(
      spawnSync(SEED.vcs.name, ['rev-parse', `--${SEED.vcs.name}-dir`], { cwd: ROOT }).status,
    ).not.toBe(0);
    expect(existsSync(join(ROOT, 'package.json'))).toBe(false);
  });

  it('keeps a criterion no proof ran for off done, and names it judgement only', async () => {
    const { code, out } = await step(
      db,
      complete(sid, [
        proven(1, 'exit 0, printed nothing'),
        {
          ac: 2,
          checked: 'read thing.txt line 1',
          result: 'reads "the thing"',
          reachedFrom: 'src/extension/index.ts activate → code under test',
          accepted: 'ran it from the product entry point and saw it work',
          acceptedBy: 'run',
          exception: 1,
        },
      ]),
    );
    expect(code).toBe(0);
    const row = await readTask(db, task);
    expect(row.state).toBe('validating');
    expect(out).toContain('Judgement only, no executable proof ran: AC 2.');
    expect(row.dx_notes).toContain(
      'proof: judgement only — is not a command that ran in this check',
    );
    expect(row.dx_notes).toContain('proof: judgement only');
    expect(row.ac_checks?.find(c => c.ac === 1)?.judgement).toBeUndefined();
    expect(row.ac_checks?.find(c => c.ac === 2)?.judgement).toBe(
      'is not a command that ran in this check',
    );
  });

  it('marks a criterion that names a test the check never ran as judgement only', async () => {
    await step(
      db,
      complete(sid, [
        proven(1, 'exit 0, printed nothing'),
        {
          ac: 2,
          checked: 'npm test -- thing.test.ts',
          result: '4 passed, 0 failed',
          reachedFrom: 'src/extension/index.ts activate → code under test',
          accepted: 'ran it from the product entry point and saw it work',
          acceptedBy: 'run',
          exception: 1,
        },
      ]),
    );
    const row = await readTask(db, task);
    expect(row.state).toBe('validating');
    expect(row.ac_checks?.find(c => c.ac === 2)?.judgement).toContain(
      'not a command that ran in this check',
    );
  });

  it('with every criterion proven, still goes to a validator and says which floors did not run', async () => {
    const { out } = await step(
      db,
      complete(sid, [proven(1, 'exit 0, printed nothing'), proven(2, 'exit 0, file is there')]),
    );
    const row = await readTask(db, task);
    expect(row.state).toBe('validating');
    expect(out).toContain(
      'Not checked by machine: no VCS, so uncommitted work was not checked; no `typecheck` script',
    );
    expect(row.dx_notes).toContain('Not checked by machine: no VCS');
    expect(row.ac_checks?.every(c => c.judgement === undefined)).toBe(true);
  });

  describe("the validator's verdict", () => {
    beforeEach(async () => {
      await step(
        db,
        complete(sid, [proven(1, 'exit 0, printed nothing'), proven(2, 'exit 0, file is there')]),
      );
      expect((await readTask(db, task)).state).toBe('validating');
    });

    it('missing a criterion is refused, and the task is not done', async () => {
      const { out } = await step(db, complete(sid, [proven(1, 'exit 0, re-ran it myself')]));
      expect(out).toContain('not yet verified');
      expect((await readTask(db, task)).state).toBe('validating');
    });

    it('with a criterion that states no outcome is refused, and the task is not done', async () => {
      const { out } = await step(
        db,
        complete(sid, [
          proven(1, 'exit 0, re-ran it myself'),
          {
            ac: 2,
            checked: CHECK,
            result: 'ok',
            reachedFrom: 'src/extension/index.ts activate → code under test',
            accepted: 'ran it from the product entry point and saw it work',
            acceptedBy: 'run',
          },
        ]),
      );
      expect(out).toContain('criterion 2');
      expect((await readTask(db, task)).state).toBe('validating');
    });

    it('answering every criterion lands the task done', async () => {
      await step(
        db,
        complete(sid, [
          proven(1, 'exit 0, re-ran it myself'),
          proven(2, 'exit 0, file is there again'),
        ]),
      );
      expect((await readTask(db, task)).state).toBe('done');
    });
  });
});
