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
import { runStep } from './step.ts';

/**
 * `handoff` — a worker whose context grew too large logs its last steps and ends its session; the
 * harness starts the successor fresh, briefed with the whole log. This pins the tracker half: the
 * last steps land in the log BEFORE the session ends, and every earlier entry is still readable in
 * full, past the tail the work page shows.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-handoff-root-'));

async function step(db: Surreal, payload: unknown): Promise<{ code: number; out: string }> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, out: out.join('\n') };
}

describe('handoff page', () => {
  let db: Surreal;

  beforeEach(async () => {
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
  });

  const seed = () =>
    insertTask(
      db,
      {
        title: 'A task deep in progress',
        summary: 'A task deep in progress',
        work_log: Array.from(
          { length: 12 },
          (_, i) => `[2026-09-25T00:00:${String(i).padStart(2, '0')}.000Z] [finding] finding ${i + 1}`,
        ),
      },
      { embedding: ZERO_EMBEDDING },
    );

  it('appends the last steps to the work log as a [handoff] entry and says to return', async () => {
    const task = await seed();
    const { code, out } = await step(db, {
      page: 'handoff',
      task: shortId(task.id),
      text: 'wired X; next: test Y',
    });
    expect(code).toBe(0);
    expect(out).toContain('RETURN NOW');
    const log = (await getTask(db, task.id))?.work_log ?? [];
    expect(log).toHaveLength(13);
    expect(log.at(-1)).toMatch(/^\[[^\]]+\] \[handoff\] wired X; next: test Y$/);
  });

  it('writes nothing without the last steps', async () => {
    const task = await seed();
    const { code, out } = await step(db, { page: 'handoff', task: shortId(task.id) });
    expect(code).toBe(0);
    expect(out).toContain('Add "text"');
    expect((await getTask(db, task.id))?.work_log).toHaveLength(12);
  });

  it('leaves every entry readable for the successor, oldest first', async () => {
    const task = await seed();
    const sid = shortId(task.id);
    await step(db, { page: 'handoff', task: sid, text: 'next: test Y' });
    const { out } = await step(db, { page: 'progress', task: sid });
    const full = out.slice(out.indexOf('Work log so far'));
    expect(full).toContain('Work log so far (13 entries)');
    expect(full.indexOf('finding 1\n')).toBeLessThan(full.indexOf('[handoff] next: test Y'));
    for (let i = 1; i <= 12; i++) expect(full).toContain(`finding ${i}`);
  });

  it('refuses a handoff that repeats the previous one, and says to finish or file what is left', async () => {
    const task = await seed();
    const sid = shortId(task.id);
    await step(db, { page: 'handoff', task: sid, text: 'wired X. Next: Storydeck build, tests, commit' });
    await step(db, { page: 'progress', task: sid, text: 'read files again' });
    const { out } = await step(db, {
      page: 'handoff',
      task: sid,
      text: 'read code again. next: run Storydeck build, then tests, commit',
    });
    expect(out).toContain('repeats previous handoff');
    expect(out).toContain('"page":"extend"');
    const log = (await getTask(db, task.id))?.work_log ?? [];
    expect(log).toHaveLength(14);
    expect(log.filter(e => e.includes('[handoff]'))).toHaveLength(1);
  });

  it('hands off again when the next step moved on', async () => {
    const task = await seed();
    const sid = shortId(task.id);
    await step(db, { page: 'handoff', task: sid, text: 'next: wire the parser into step.ts' });
    const { out } = await step(db, { page: 'handoff', task: sid, text: 'parser wired. next: Storydeck build, tests, commit' });
    expect(out).toContain('RETURN NOW');
    expect((await getTask(db, task.id))?.work_log?.filter(e => e.includes('[handoff]'))).toHaveLength(2);
  });

  it('carries the files and line ranges already read into the entry the successor is briefed with', async () => {
    const task = await seed();
    const sid = shortId(task.id);
    await step(db, {
      page: 'handoff',
      task: sid,
      text: 'next: test Y',
      files: ['src/tracker/step.ts:10160-10230', ' src/tracker/context-cap.ts '],
    });
    expect((await getTask(db, task.id))?.work_log?.at(-1)).toMatch(
      /\[handoff\] next: test Y — already read: src\/tracker\/step\.ts:10160-10230, src\/tracker\/context-cap\.ts$/,
    );
    const { out } = await step(db, { page: 'work', task: sid });
    expect(out).toContain('already read: src/tracker/step.ts:10160-10230, src/tracker/context-cap.ts');
  });
});
