// oxlint-disable typescript/require-await -- same reason as ac-page.test.ts: the port is async.
import type { Surreal } from 'surrealdb';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { getTask, insertTask } from './db/tasks.ts';
import { shortId } from './display.ts';
import { PROGRESS_SAME_TURN, runStep } from './step.ts';

/**
 * `progress` keeps the harness's own events out of a task's work log: a board switch echoed into
 * it tells whoever resumes the task nothing (user, 2026-10-02).
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-progress-routine-root-'));

async function step(db: Surreal, payload: unknown): Promise<{ code: number; out: string }> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, out: out.join('\n') };
}

describe('progress page and routine events', () => {
  let db: Surreal;
  let savedRoot: string | undefined;

  beforeEach(async () => {
    savedRoot = process.env.GUIDE_PROJECT_ROOT;
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
    if (savedRoot === undefined) delete process.env.GUIDE_PROJECT_ROOT;
    else process.env.GUIDE_PROJECT_ROOT = savedRoot;
  });

  const seed = () =>
    insertTask(db, { title: 'A task in progress', summary: 'A task in progress' }, { embedding: ZERO_EMBEDDING });

  it.each([
    'board switched to /tmp/b from /tmp/a (unrelated) — opened; /tmp/a keeps running',
    'SWITCH to /tmp/b: first frame after 40 ms',
    'folder tab activated: /tmp/b',
  ])('does not log %s', async text => {
    const task = await seed();
    const { code, out } = await step(db, { page: 'progress', task: shortId(task.id), text });
    expect(code).toBe(1);
    expect(out).toContain('not logged');
    expect((await getTask(db, task.id))?.work_log ?? []).toHaveLength(0);
  });

  it('logs work done that mentions a board switch', async () => {
    const task = await seed();
    const text = 'fixed the board switched to <path> line in `index.ts`';
    const { code, out } = await step(db, { page: 'progress', task: shortId(task.id), text });
    expect(code).toBe(0);
    expect(out.trimEnd().split('\n').at(-1)).toBe(PROGRESS_SAME_TURN);
    expect((await getTask(db, task.id))?.work_log?.at(-1)).toMatch(/\] fixed the board switched/);
  });
});
