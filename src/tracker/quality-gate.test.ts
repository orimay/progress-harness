import type { Surreal } from 'surrealdb';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskRecord } from './db/schema.ts';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { insertTask, setTaskState } from './db/tasks.ts';
import { shortId } from './display.ts';
import { runStep } from './step.ts';

/**
 * THE START QUALITY GATE asks once per task, not once per run. A task with prior work is gated on
 * its first `start`; a `polished` verdict is recorded on the task, so a re-run of it starts on the
 * first call. Measured 2026-10-18: 44 of 81 runs paid a second `start` for a verdict already given.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-quality-gate-root-'));
const GATE = 'Quality gate: prior work exists. Is this ready to start?';
const ENV_KEYS = ['HARNESS_WORKER', 'GUIDE_PROJECT_ROOT', 'GUIDE_CONTEXT_FILE', 'GUIDE_CONTEXT_HOOK', 'GUIDE_DB_DIR', 'GUIDE_STEP_LOG'];

async function seed(db: Surreal, title: string, parent?: TaskRecord): Promise<TaskRecord> {
  return insertTask(
    db,
    { title, summary: title, verify: `${title} is done`, ...(parent ? { parent: parent.id } : {}) },
    { embedding: ZERO_EMBEDDING },
  );
}

async function stateOf(db: Surreal, task: TaskRecord): Promise<string> {
  const [rows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id: task.id });
  return rows?.[0]?.state ?? 'gone';
}

async function step(db: Surreal, payload: unknown): Promise<{ code: number; text: string }> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, text: out.join('\n') };
}

const note = (sid: string, text: string): unknown => ({ page: 'enrich', task: sid, note: text });

describe('start quality gate', () => {
  let db: Surreal;
  const saved: Record<string, string | undefined> = {};

  beforeEach(async () => {
    for (const k of ENV_KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    process.env.HARNESS_WORKER = 'task';
    ({ db } = await createMemDb());
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it('gates a task with prior notes and no verdict, and leaves it unstarted', async () => {
    const task = await seed(db, 'noted task');
    await step(db, note(shortId(task.id), 'earlier run found the parser'));
    const first = await step(db, { page: 'start', task: shortId(task.id) });
    expect(first.text).toContain(GATE);
    expect(first.text).not.toContain('✓ started');
    expect(await stateOf(db, task)).toBe('open');
  });

  it('gates a task with children only and no verdict', async () => {
    const parent = await seed(db, 'parent task');
    await seed(db, 'a child', parent);
    const first = await step(db, { page: 'start', task: shortId(parent.id) });
    expect(first.text).toContain(GATE);
    expect(await stateOf(db, parent)).toBe('open');
  });

  it('a re-run of a task already judged polished starts in one call, prior notes still shown', async () => {
    const task = await seed(db, 'rerun task');
    const sid = shortId(task.id);
    await step(db, note(sid, 'first note from run one'));
    const polished = await step(db, { page: 'start', task: sid, qualityReview: 'polished' });
    expect(polished.text).toContain('✓ started');
    // The run ends without finishing; more work lands on the task; it comes back to the pool.
    await step(db, note(sid, 'second note from run one'));
    await setTaskState(db, task.id, 'open');
    const rerun = await step(db, { page: 'start', task: sid });
    expect(rerun.text).not.toContain(GATE);
    expect(rerun.text).toContain('✓ started');
    expect(rerun.text).toContain('first note from run one');
    expect(rerun.text).toContain('second note from run one');
    expect(await stateOf(db, task)).toBe('in_progress');
  });

  it('a "review" answer is not a verdict: the next bare start still gates', async () => {
    const task = await seed(db, 'reviewed task');
    const sid = shortId(task.id);
    await step(db, note(sid, 'something to review'));
    const review = await step(db, { page: 'start', task: sid, qualityReview: 'review' });
    expect(review.text).not.toContain('✓ started');
    const again = await step(db, { page: 'start', task: sid });
    expect(again.text).toContain(GATE);
    expect(await stateOf(db, task)).toBe('open');
  });

  it('a polished verdict on one task does not ungate another', async () => {
    const a = await seed(db, 'task a');
    const b = await seed(db, 'task b');
    await step(db, note(shortId(a.id), 'note a'));
    await step(db, note(shortId(b.id), 'note b'));
    await step(db, { page: 'start', task: shortId(a.id), qualityReview: 'polished' });
    await setTaskState(db, a.id, 'open');
    const other = await step(db, { page: 'start', task: shortId(b.id) });
    expect(other.text).toContain(GATE);
  });
});
