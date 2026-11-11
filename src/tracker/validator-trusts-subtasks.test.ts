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
 * msg axaw7buj: a parent criterion carried by a subtask its OWN validator passed is trusted on that
 * validation — the parent's validator re-checks only what no validated subtask carries, and sees
 * which criterion came from which subtask. A subtask nobody validated carries nothing for it.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-validator-trusts-subtasks-root-'));
const CHECK = 'node -e "process.exit(0)"';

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

const complete = (sid: string, evidence: string, extra: Record<string, unknown>): unknown => ({
  page: 'complete',
  task: sid,
  evidence,
  request: 'the user asked for this change; ran the product and saw it do exactly that',
  guides: ['lane'],
  files: [],
  check: CHECK,
  ...extra,
});

/** A parent with two criteria and one subtask: validated by its own validator, or builder-only. */
async function parentWithSubtask(
  db: Surreal,
  childValidated: boolean,
): Promise<{ parent: TaskRecord; sid: string; kid: string }> {
  const parent = await insertTask(
    db,
    {
      title: 'ship both parts',
      summary: 'ship both parts',
      verify: 'both parts ship',
      acs: ['the child part works', 'the parent glue works'],
    },
    { embedding: ZERO_EMBEDDING },
  );
  const child = await insertTask(
    db,
    {
      title: 'ship the child part',
      summary: 'ship the child part',
      verify: 'child part works',
      parent: parent.id,
    },
    { embedding: ZERO_EMBEDDING },
  );
  const kid = shortId(child.id);
  const childAc = {
    acChecks: [
      {
        ac: 1,
        checked: CHECK,
        result: 'exit 0, child part runs',
        reachedFrom: 'src/extension/index.ts activate → code under test',
        accepted: 'ran it from the product entry point and saw it work',
        acceptedBy: 'run',
      },
    ],
  };
  expect((await step(db, complete(kid, 'built the child part', childAc))).code).toBe(0);
  if (childValidated)
    expect((await step(db, complete(kid, 're-ran the child check', childAc))).code).toBe(0);
  else await db.query("UPDATE $id SET state = 'done'", { id: child.id });
  expect((await readTask(db, child)).state).toBe('done');
  const sid = shortId(parent.id);
  const built = await step(
    db,
    complete(sid, 'glued the parts', {
      acChecks: [
        {
          ac: 2,
          checked: CHECK,
          result: 'exit 0, glue runs',
          reachedFrom: 'src/extension/index.ts activate → code under test',
          accepted: 'ran it from the product entry point and saw it work',
          acceptedBy: 'run',
        },
      ],
      acCoverage: [{ ac: 1, subtask: kid }],
    }),
  );
  expect(built.code).toBe(0);
  expect((await readTask(db, parent)).state).toBe('validating');
  return { parent, sid, kid };
}

const ownGlueOnly = {
  acChecks: [
    {
      ac: 2,
      checked: CHECK,
      result: 'exit 0, glue re-ran',
      reachedFrom: 'src/extension/index.ts activate → code under test',
      accepted: 'ran it from the product entry point and saw it work',
      acceptedBy: 'run',
    },
  ],
};

describe("a parent's validator and its subtasks", () => {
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

  it('sees a criterion taken from a validated subtask, and needs no entry for it', async () => {
    const { parent, sid, kid } = await parentWithSubtask(db, true);
    const opened = await step(db, { page: 'start', task: sid });
    expect(opened.out).toContain(
      `AC 1 "the child part works" ← subtask ${kid} (validated): Validated (independent re-check): re-ran the child check`,
    );
    const verdict = await step(db, complete(sid, 're-ran the glue check', ownGlueOnly));
    expect(verdict.code).toBe(0);
    const done = await readTask(db, parent);
    expect(done.state).toBe('done');
    expect(done.ac_checks?.find(c => c.ac === 1)?.subtask).toBe(kid);
  });

  it('still needs its own entry when the covering subtask was never validated', async () => {
    const { parent, sid, kid } = await parentWithSubtask(db, false);
    const opened = await step(db, { page: 'start', task: sid });
    expect(opened.out).toContain(`← subtask ${kid} — NOT validated on its own`);
    await step(db, complete(sid, 're-ran the glue check', ownGlueOnly));
    expect((await readTask(db, parent)).state).toBe('validating');
    const claimed = await step(
      db,
      complete(sid, 're-ran the glue check', {
        ...ownGlueOnly,
        acCoverage: [{ ac: 1, subtask: kid }],
      }),
    );
    expect(claimed.out).toContain(`names subtask ${kid}, which no validator passed`);
    expect((await readTask(db, parent)).state).toBe('validating');
  });

  it('still needs its own entry for a criterion no subtask covers', async () => {
    const { parent, sid } = await parentWithSubtask(db, true);
    await step(db, complete(sid, 're-ran nothing for the glue', { acChecks: [] }));
    expect((await readTask(db, parent)).state).toBe('validating');
  });
});
