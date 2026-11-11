import type { Surreal } from 'surrealdb';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskRecord } from './db/schema.ts';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { insertTask, recordAcGaps } from './db/tasks.ts';
import { shortId } from './display.ts';
import { MACHINE, reviseRecipe } from './recipes/store.ts';
import { runStep } from './step.ts';

/**
 * `reject` — the VALIDATE lane's send-back verdict, and the inverse of `complete`.
 *
 * USER RULING, 2026-09-17, verbatim: "if validator finds that some ACs are not complete, it MUST
 * add this to task as context and make task open, so that worker could fix what's left. moving it
 * to question is only valid if user input is genuinely needed to accomplish the task." What these
 * pin is the whole point: the gaps land ON the task keyed to the criterion they are against, the
 * task returns to the pool, and NOTHING is asked of the user. The `question` page stays for the one
 * thing it is for — a decision a human actually has to make.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-reject-root-'));

const CRITERIA = [
  'the effect clause is emitted',
  'write-log.test.ts covers the triage extract/link flow',
  'the harness tracker carries the same change',
];

async function seedTask(
  db: Surreal,
  state: TaskRecord['state'] = 'validating',
): Promise<TaskRecord> {
  const task = await insertTask(
    db,
    {
      title: 'a task awaiting validation',
      summary: 'the worker says it is done',
      verify: 'the suite is green in both trees',
      acs: CRITERIA,
    },
    { embedding: ZERO_EMBEDDING },
  );
  await db.query('UPDATE $id SET state = $state', { id: task.id, state });
  return task;
}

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

describe('reject sends a task back to a worker with the unmet criteria recorded', () => {
  let db: Surreal;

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
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
  });

  it('records each gap against its criterion and reopens the task', async () => {
    const task = await seedTask(db);
    const sid = shortId(task.id);

    const sent = await step(db, {
      page: 'reject',
      task: sid,
      acGaps: [
        { ac: 2, gap: 'no test for the triage extract/link flow' },
        { ac: 2, gap: 'no verdict recorded for whether the tests encode the bug' },
        { ac: 3, gap: 'the harness tracker step.ts has no effect field' },
      ],
      reason: 'second pass',
    });

    expect(sent.code).toBe(0);
    expect(sent.out).toContain('→ open — 3 unmet criteria recorded on it.');
    expect(sent.out).toContain('     ✗ no test for the triage extract/link flow');
    expect(sent.out).toContain('Nothing was asked of user.');

    const stored = await readTask(db, task);
    expect(stored.state).toBe('open');
    expect(stored.ac_gaps?.map(g => g.ac)).toEqual([2, 2, 3]);
    // The timeline half, beside the per-criterion half.
    expect((stored.work_log ?? []).join('\n')).toContain(
      '[validation] sent back — 3 unmet criteria',
    );
    expect((stored.work_log ?? []).join('\n')).toContain('second pass');
    // The ruling's point: no question was parked on a human.
    expect(stored.questions ?? []).toHaveLength(0);
  });

  /**
   * Where the habit is LEARNED. The read-only open receipt is the first thing a validator reads on
   * the task it was spawned for; it used to end "…or park a question naming the gap".
   */
  it('the validator is told about reject the moment it opens the task, not about a question', async () => {
    const task = await seedTask(db);
    const sid = shortId(task.id);

    const opened = await step(db, { page: 'start', task: sid });

    expect(opened.code).toBe(0);
    expect(opened.out).toContain(`{"page":"reject","task":"${sid}"`);
    expect(opened.out).toContain('Question is only for decision USER has to make.');
    expect(opened.out).not.toContain('park a question naming the gap');
  });

  it('says "criterion", not "criteriona", for a single gap', async () => {
    const task = await seedTask(db);
    const sent = await step(db, {
      page: 'reject',
      task: shortId(task.id),
      acGaps: [{ ac: 1, gap: 'the clause is not emitted' }],
    });
    expect(sent.out).toContain('1 unmet criterion recorded on it.');
    expect(sent.out).not.toContain('criteriona');
  });

  it('a second send-back appends — an earlier pass finding is not erased', async () => {
    const task = await seedTask(db);
    const sid = shortId(task.id);
    await step(db, { page: 'reject', task: sid, acGaps: [{ ac: 1, gap: 'first pass gap' }] });
    await step(db, { page: 'reject', task: sid, acGaps: [{ ac: 3, gap: 'second pass gap' }] });

    expect((await readTask(db, task)).ac_gaps?.map(g => g.gap)).toEqual([
      'first pass gap',
      'second pass gap',
    ]);
  });

  it('the next worker reads the gaps under their criteria on its dispatch brief', async () => {
    const task = await seedTask(db);
    const sid = shortId(task.id);
    await step(db, {
      page: 'reject',
      task: sid,
      acGaps: [{ ac: 2, gap: 'no test for the triage flow' }],
    });

    const brief = await step(db, { page: 'start', task: sid });
    expect(brief.code).toBe(0);
    expect(brief.out).toContain('2. write-log.test.ts covers the triage extract/link flow');
    expect(brief.out).toContain('✗ STILL MISSING (validation): no test for the triage flow');
  });

  it('refuses a task a worker is holding, and points at its log instead', async () => {
    const task = await seedTask(db, 'in_progress');
    const sid = shortId(task.id);

    const refused = await step(db, { page: 'reject', task: sid, acGaps: [{ ac: 1, gap: 'nope' }] });

    expect(refused.code).toBe(1);
    expect(refused.out).toContain('is in progress');
    expect(refused.out).toContain(`{"page":"progress","task":"${sid}"`);
    expect((await readTask(db, task)).ac_gaps ?? []).toHaveLength(0);
  });

  it('refuses a finished task and names the reopen it would need first', async () => {
    const task = await seedTask(db, 'done');
    const sid = shortId(task.id);

    const refused = await step(db, { page: 'reject', task: sid, acGaps: [{ ac: 1, gap: 'nope' }] });

    expect(refused.code).toBe(1);
    expect(refused.out).toContain('is "done"');
    expect(refused.out).toContain(`{"page":"state","task":"${sid}","to":"open"}`);
    expect((await readTask(db, task)).state).toBe('done');
  });

  it('refuses an out-of-range "ac" naming ALL the bad ones at once, with the criteria board', async () => {
    const task = await seedTask(db);

    const refused = await step(db, {
      page: 'reject',
      task: shortId(task.id),
      acGaps: [
        { ac: 0, gap: 'x' },
        { ac: 9, gap: 'y' },
        { ac: 2, gap: 'fine' },
      ],
    });

    expect(refused.code).toBe(1);
    expect(refused.out).toContain('(1-3)');
    expect(refused.out).toContain('0, 9');
    expect(refused.out).toContain('Criteria (3):');
    // Nothing partial landed, and the task did not move.
    const stored = await readTask(db, task);
    expect(stored.ac_gaps ?? []).toHaveLength(0);
    expect(stored.state).toBe('validating');
  });

  it('refuses an empty payload and an entry with no "gap" — the words ARE the deliverable', async () => {
    const task = await seedTask(db);
    const sid = shortId(task.id);

    const empty = await step(db, { page: 'reject', task: sid, acGaps: [] });
    expect(empty.code).toBe(1);
    expect(empty.out).toContain('"acGaps" is what this page records');

    const blank = await step(db, { page: 'reject', task: sid, acGaps: [{ ac: 1, gap: '  ' }] });
    expect(blank.code).toBe(1);
    expect(blank.out).toContain('every entry needs "gap"');
  });

  /**
   * HARNESS-SPECIFIC. Here a first completion lands the task in `validating` and only the
   * validator's second one reaches `done` — so the gaps must SURVIVE the validating landing (the
   * validator is about to read them to decide) and be cleared only when the task is really done.
   */
  it('gaps survive the validating landing and are cleared when the task is really done', async () => {
    const task = await seedTask(db, 'in_progress');
    const sid = shortId(task.id);
    await recordAcGaps(db, task.id, [{ ac: 1, gap: 'still missing' }]);

    const complete = (evidence: string): unknown => ({
      page: 'complete',
      task: sid,
      evidence,
      request: 'the user asked for this change; ran the product and saw it do exactly that',
      guides: ['lane'],
      files: [],
      check: 'node -e "process.exit(0)"',
      // One distinct observation per criterion: the completion gate refuses a result text reused
      // across two of them (bulk attestation), which is exactly what it is there for.
      acChecks: CRITERIA.map((criterion, i) => ({
        ac: i + 1,
        checked: `node -e "process.exit(0)" # ${criterion}`,
        result: `exit 0 — ${criterion} holds, checked on its own`,
        reachedFrom: 'src/extension/index.ts activate → code under test',
        accepted: 'ran it from the product entry point and saw it work',
        acceptedBy: 'run',
      })),
    });

    await step(db, complete('built it and ran the check'));
    const awaiting = await readTask(db, task);
    expect(awaiting.state).toBe('validating');
    expect(awaiting.ac_gaps ?? []).toHaveLength(1);

    await step(db, complete('re-ran the check against the real artifact'));
    const landed = await readTask(db, task);
    expect(landed.state).toBe('done');
    expect(landed.ac_gaps ?? []).toHaveLength(0);
  });
});
