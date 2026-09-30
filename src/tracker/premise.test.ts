// oxlint-disable typescript/require-await -- same reason as ac-page.test.ts: the port is async.
import type { Surreal } from 'surrealdb';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { findTaskByShortId, insertTask } from './db/tasks.ts';
import { shortId } from './display.ts';
import { normalizeFiles } from './premise.ts';
import { runStep } from './step.ts';

/**
 * THE PREMISE CHECK: a task remembers the files its triager read, and `start` asks for the problem
 * to be re-checked only when one of them was written after the task was triaged or last confirmed.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-premise-root-'));

async function step(db: Surreal, payload: unknown): Promise<{ code: number; text: string }> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, text: out.join('\n') };
}

/** Write a file under ROOT and date it `offsetMs` from now. */
function file(rel: string, offsetMs: number): void {
  const abs = join(ROOT, rel);
  mkdirSync(join(abs, '..'), { recursive: true });
  writeFileSync(abs, 'x');
  const at = new Date(Date.now() + offsetMs);
  utimesSync(abs, at, at);
}

describe('normalizeFiles', () => {
  it('keeps root-relative paths once and drops what lies outside the root', () => {
    expect(
      normalizeFiles(ROOT, ['src/a.ts', './src/a.ts', join(ROOT, 'src/b.ts'), '../elsewhere.ts', '/etc/hosts', ' ']),
    ).toEqual(['src/a.ts', 'src/b.ts']);
  });
});

describe('start asks for a premise check only when a file the task is about moved', () => {
  let db: Surreal;

  beforeEach(async () => {
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
  });

  async function seed(files: string[]): Promise<string> {
    const task = await insertTask(
      db,
      { title: 'fix the thing', summary: 'fix the thing', verify: 'it is fixed', acs: ['it is fixed'], files },
      { embedding: ZERO_EMBEDDING },
    );
    return shortId(task.id);
  }

  it('stays quiet when every file is older than the triage', async () => {
    file('src/old.ts', -60_000);
    const sid = await seed(['src/old.ts']);
    const { code, text } = await step(db, { page: 'start', task: sid });
    expect(code).toBe(0);
    expect(text).not.toContain('PREMISE CHECK FIRST');
  });

  it('names a file written after triage, and a confirmation stops the asking', async () => {
    file('src/moved.ts', -60_000);
    const sid = await seed(['src/moved.ts']);
    file('src/moved.ts', 60_000);
    const first = await step(db, { page: 'start', task: sid });
    expect(first.text).toContain('PREMISE CHECK FIRST');
    expect(first.text).toContain('src/moved.ts (written');

    // The worker checks and confirms; the file it also read joins the watched list.
    file('src/other.ts', -60_000);
    const confirmed = await step(db, {
      page: 'enrich',
      task: sid,
      premise: 'holds',
      note: 'OBSERVED: the bug still reproduces',
      files: ['src/other.ts'],
    });
    expect(confirmed.code).toBe(0);
    const task = await findTaskByShortId(db, sid);
    expect(task?.files).toEqual(['src/moved.ts', 'src/other.ts']);
    expect(task?.premise_at).toBeGreaterThan(0);

    // Its mtime is still ahead of the clock, so date it back to before the confirmation.
    file('src/moved.ts', -30_000);
    expect((await step(db, { page: 'start', task: sid })).text).not.toContain('PREMISE CHECK FIRST');
  });

  it('reports a deleted file as gone instead of failing', async () => {
    file('src/deleted.ts', -60_000);
    const sid = await seed(['src/deleted.ts']);
    rmSync(join(ROOT, 'src/deleted.ts'));
    const { code, text } = await step(db, { page: 'start', task: sid });
    expect(code).toBe(0);
    expect(text).toContain('src/deleted.ts (gone)');
  });

  it('asks nothing of a task that lists no files', async () => {
    const sid = await seed([]);
    expect((await step(db, { page: 'start', task: sid })).text).not.toContain('PREMISE CHECK FIRST');
  });
});
