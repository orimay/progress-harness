import type { Surreal } from 'surrealdb';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskRecord } from './db/schema.ts';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { insertTask } from './db/tasks.ts';
import { shortId } from './display.ts';
import { runStep } from './step.ts';
import { parseUserEffect, touchesHarnessTree } from './user-effect.ts';

/**
 * A harness-tree change the user never heard about (msg:gc629c5xqb5niniwpz02): the work landed in
 * source, the task went done, and nothing ever told the user to reload the window. Completion now
 * refuses such a task until it says what the user will see, or that nothing user-visible changed.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-user-effect-'));

afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

async function seedTask(db: Surreal, verify: string): Promise<TaskRecord> {
  const title = 'show the new column on the board';
  return insertTask(
    db,
    { title, summary: title, verify, acs: ['the command exits zero'] },
    { embedding: ZERO_EMBEDDING },
  );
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

const complete = (sid: string, extra: Record<string, unknown> = {}): unknown => ({
  page: 'complete',
  task: sid,
  evidence: 'the board renders the column after the rebuild',
  check: 'node -e "process.exit(0)"',
  acChecks: [{ ac: 1, checked: 'node -e "process.exit(0)"', result: 'exit 0, the column is rendered' }],
  ...extra,
});

async function rowOf(db: Surreal, task: TaskRecord): Promise<TaskRecord | undefined> {
  const [rows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id: task.id });
  return rows?.[0];
}

describe('parseUserEffect', () => {
  it('reads both forms', () => {
    expect(parseUserEffect('reload: the board shows a Cost column')).toEqual({
      kind: 'reload',
      text: 'the board shows a Cost column',
    });
    expect(parseUserEffect('none: test-only change')).toEqual({
      kind: 'none',
      text: 'test-only change',
    });
  });

  it('refuses a bare keyword or any other shape', () => {
    expect(parseUserEffect('reload:')).toBeNull();
    expect(parseUserEffect('none')).toBeNull();
    expect(parseUserEffect('done, all good')).toBeNull();
  });
});

describe('touchesHarnessTree', () => {
  it('matches any mention of the harness tree', () => {
    expect(touchesHarnessTree(['cd vscode-ext/progress-harness && scripts/vp-test'])).toBe(true);
    expect(touchesHarnessTree(['apps/pwa/src/foo.ts', undefined])).toBe(false);
  });
});

describe('complete on harness-tree work', () => {
  let db: Surreal;

  beforeEach(async () => {
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
  });

  it('refuses without "userEffect" and leaves the task in progress', async () => {
    const task = await seedTask(db, 'vscode-ext/progress-harness/src/webview renders the column');
    const sid = shortId(task.id);
    await step(db, { page: 'start', task: sid });
    const { code, out } = await step(db, complete(sid));
    expect(code).toBe(1);
    expect(out).toContain('"userEffect"');
    expect((await rowOf(db, task))?.state).toBe('in_progress');
  });

  it('stamps a reload ask into the verification record', async () => {
    const task = await seedTask(db, 'vscode-ext/progress-harness/src/webview renders the column');
    const sid = shortId(task.id);
    await step(db, { page: 'start', task: sid });
    const { out } = await step(
      db,
      complete(sid, { userEffect: 'reload: the board shows a Cost column' }),
    );
    expect(out).toContain('Reload Window');
    const notes = (await rowOf(db, task))?.dx_notes ?? '';
    expect(notes).toContain('User effect: RELOAD WINDOW — the board shows a Cost column');
  });

  it('accepts an explicit no-user-effect declaration', async () => {
    const task = await seedTask(db, 'vscode-ext/progress-harness/src/tracker test only');
    const sid = shortId(task.id);
    await step(db, { page: 'start', task: sid });
    await step(db, complete(sid, { userEffect: 'none: a test was renamed' }));
    const notes = (await rowOf(db, task))?.dx_notes ?? '';
    expect(notes).toContain('User effect: none expected — a test was renamed');
  });

  it('asks nothing of work outside the harness tree', async () => {
    const task = await seedTask(db, 'apps/pwa renders the column');
    const sid = shortId(task.id);
    await step(db, { page: 'start', task: sid });
    await step(db, complete(sid));
    expect((await rowOf(db, task))?.state).not.toBe('in_progress');
  });
});
