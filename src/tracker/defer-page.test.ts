// oxlint-disable typescript/require-await -- same reason as ac-page.test.ts: the port is async.
import type { Surreal } from 'surrealdb';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArgvKind } from './argv.ts';
import { readBoard } from './db/board-read.ts';
import { createMemDb } from './db/engine.ts';
import { getTask, insertTask, listDeferred, nextLeaf, resumeTask, setTaskState } from './db/tasks.ts';
import { shortId } from './display.ts';
import { runStep } from './step.ts';

/**
 * `defer` — a worker waits by leaving: the task goes back to open, is not served until its time
 * passes or its condition is cleared, and the worker returns instead of sleeping.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-defer-root-'));

async function step(db: Surreal, payload: unknown): Promise<{ code: number; out: string }> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, out: out.join('\n') };
}

describe('defer page', () => {
  let db: Surreal;

  beforeEach(async () => {
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
  });

  const seed = async () => {
    const task = await insertTask(db, { title: 'Needs jira', summary: 'Needs jira' }, { embedding: ZERO_EMBEDDING });
    await setTaskState(db, task.id, 'in_progress');
    return task;
  };

  it('puts the task back to open, out of selection until its time, and says to return', async () => {
    const task = await seed();
    const until = new Date(Date.now() + 3_600_000).toISOString();
    const { code, out } = await step(db, { page: 'defer', task: shortId(task.id), until, reason: 'needs jira', next: 'redo' });
    expect(out).toContain('RETURN NOW');
    expect(code).toBe(0);
    const row = await getTask(db, task.id);
    expect(row?.state).toBe('open');
    expect(row?.started_at).toBeUndefined();
    expect(row?.work_log?.at(-1)).toMatch(/\[deferred\] until .+: needs jira\. Next: redo$/);
    expect(await nextLeaf(db)).toBeNull();
    expect(await listDeferred(db)).toHaveLength(1);
  });

  it('serves the task again once its time has passed', async () => {
    const task = await seed();
    const until = new Date(Date.now() - 1_000).toISOString();
    await step(db, { page: 'defer', task: shortId(task.id), until, reason: 'x', next: 'n' });
    expect(shortId((await nextLeaf(db))!.id)).toBe(shortId(task.id));
  });

  /**
   * USER REPORT (msg 295y5cw8kalthwl7tgo8): a task deferred until a time must come back on its
   * own once that time passes, in its original place, with nobody touching it.
   */
  it('serves a task again in its original order once its deferral expires, with no other write', async () => {
    const titles = ['First', 'Second', 'Third'];
    const tasks = [];
    for (const title of titles) tasks.push(await insertTask(db, { title, summary: title }, { embedding: ZERO_EMBEDDING }));
    const until = new Date(Date.now() + 3_600_000).toISOString();
    await step(db, { page: 'defer', task: shortId(tasks[0].id), until, reason: 'x', next: 'n' });
    expect((await nextLeaf(db))?.title).toBe('Second');

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 2 * 3_600_000);
      expect((await nextLeaf(db))?.title).toBe('First');
      expect((await readBoard(db)).serveOrder.order).toEqual(tasks.map(t => t.id.toString()));
    } finally {
      vi.useRealTimers();
    }
  });

  it('holds a task deferred on a condition until it is cleared', async () => {
    const task = await seed();
    await step(db, { page: 'defer', task: shortId(task.id), on: 'mcp:jira', reason: 'sign in', next: 'n' });
    expect(await nextLeaf(db)).toBeNull();
    await resumeTask(db, task.id, 'jira is back');
    expect(shortId((await nextLeaf(db))!.id)).toBe(shortId(task.id));
  });

  it('ends the deferral when the task is started or moved', async () => {
    const task = await seed();
    await step(db, { page: 'defer', task: shortId(task.id), on: 'mcp:jira', reason: 'x', next: 'n' });
    await setTaskState(db, task.id, 'in_progress');
    const row = await getTask(db, task.id);
    expect(row?.deferred_on).toBeUndefined();
    expect(row?.deferred_reason).toBeUndefined();
  });

  it('refuses without a time or condition, a reason or a next step, and writes nothing', async () => {
    const task = await seed();
    expect((await step(db, { page: 'defer', task: shortId(task.id), reason: 'x', next: 'n' })).code).toBe(1);
    expect((await step(db, { page: 'defer', task: shortId(task.id), on: 'mcp:x' })).code).toBe(1);
    expect((await step(db, { page: 'defer', task: shortId(task.id), on: 'mcp:x', reason: 'x' })).code).toBe(1);
    expect((await step(db, { page: 'defer', task: shortId(task.id), until: 'soon', reason: 'x', next: 'n' })).code).toBe(1);
    expect((await getTask(db, task.id))?.state).toBe('in_progress');
  });

  it('clears a deferral on "clear"', async () => {
    const task = await seed();
    await step(db, { page: 'defer', task: shortId(task.id), on: 'mcp:jira', reason: 'x', next: 'n' });
    expect((await step(db, { page: 'defer', task: shortId(task.id), clear: true })).code).toBe(0);
    expect(await listDeferred(db)).toHaveLength(0);
  });

  it.each(['user:staleness-triage', 'ci', 'mcp:'])('refuses condition %s that nothing can clear', async on => {
    const task = await seed();
    const { code, out } = await step(db, { page: 'defer', task: shortId(task.id), on, reason: 'x', next: 'n' });
    expect(code).toBe(1);
    expect(out).toContain('"mcp:<service>"');
    expect(out).toContain('"until"');
    expect(await listDeferred(db)).toHaveLength(0);
  });

  it('show states a deferral above the body, and on the parent names the child holding it', async () => {
    const parent = await insertTask(db, { title: 'Umbrella', summary: 'Umbrella' }, { embedding: ZERO_EMBEDDING });
    const child = await insertTask(
      db,
      { title: 'Needs jira', summary: 'Needs jira', parent: parent.id },
      { embedding: ZERO_EMBEDDING },
    );
    await setTaskState(db, child.id, 'in_progress');
    await step(db, { page: 'defer', task: shortId(child.id), on: 'mcp:jira', reason: 'sign in to jira', next: 'n' });

    const own = (await step(db, { page: 'show', task: shortId(child.id) })).out;
    const ownLine = own.split('\n').findIndex(l => /Deferred.*mcp:jira.*sign in to jira/.test(l));
    expect(ownLine).toBeGreaterThan(-1);
    expect(ownLine).toBeLessThan(own.split('\n').indexOf('Body:'));

    const up = (await step(db, { page: 'show', task: shortId(parent.id) })).out;
    const upLine = up.split('\n').findIndex(l => l.includes(shortId(child.id)) && /mcp:jira.*sign in to jira/.test(l));
    expect(upLine).toBeGreaterThan(-1);
    expect(upLine).toBeLessThan(up.split('\n').indexOf('Body:'));
  });
});
