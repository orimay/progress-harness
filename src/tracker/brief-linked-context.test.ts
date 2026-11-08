import type { Surreal } from 'surrealdb';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArgvKind } from './argv.ts';
import { insertContext, linkContext } from './db/context.ts';
import { createMemDb } from './db/engine.ts';
import { insertTask } from './db/tasks.ts';
import { shortId } from './display.ts';
import { runStep } from './step.ts';

/** Worker brief (start / work) prints the text of every shared-context row linked to the task. */

const ZERO = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-brief-ctx-'));

async function step(db: Surreal, payload: unknown): Promise<{ code: number; out: string }> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => {
    out.push(a.map(String).join(' '));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, out: out.join('\n') };
}

describe('worker brief shows linked shared-context rows', () => {
  let db: Surreal;
  beforeEach(async () => {
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await db.close();
  });

  async function seed(texts: string[]): Promise<string> {
    const task = await insertTask(
      db,
      { title: 'use the context', summary: 'use the context', verify: 'brief prints the rows', acs: ['one criterion with real scope'] },
      { embedding: ZERO },
    );
    for (const text of texts) {
      const row = await insertContext(db, { text }, { embedding: ZERO });
      await linkContext(db, task.id, row.id);
    }
    return shortId(task.id);
  }

  it('start and work both print each linked row text', async () => {
    const sid = await seed([
      'Alpha rule: builds run under nohup.\nSecond line of alpha body.',
      'Beta rule: never touch the archived tracker.',
    ]);
    const start = await step(db, { page: 'start', task: sid });
    const work = await step(db, { page: 'work', task: sid });
    for (const page of [start.out, work.out]) {
      expect(page).toContain('Alpha rule: builds run under nohup.');
      expect(page).toContain('Second line of alpha body.');
      expect(page).toContain('Beta rule: never touch the archived tracker.');
    }
  });

  it('caps a long row and points at the full text', async () => {
    const tail = 'TAIL-MARKER-NOT-SHOWN';
    const sid = await seed([`Long rule. ${'x'.repeat(3000)} ${tail}`]);
    const { out } = await step(db, { page: 'work', task: sid });
    expect(out).toContain('Long rule.');
    expect(out).not.toContain(tail);
    expect(out).toContain(`{"page":"context","task":"${sid}"}`);
  });

  it('task with no linked rows prints no context block', async () => {
    const sid = await seed([]);
    const { out } = await step(db, { page: 'work', task: sid });
    expect(out).not.toContain('Linked shared context');
  });
});
