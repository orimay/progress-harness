// oxlint-disable typescript/require-await -- same reason as ac-page.test.ts: the port is async.
import type { Surreal } from 'surrealdb';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { insertTask } from './db/tasks.ts';
import { shortId } from './display.ts';
import { runStep } from './step.ts';

/**
 * Task `gmvecqteeluizidlt3ip`: start pages printed done-when and criteria twice — in ASK and
 * again in an indented task block — 7.3% of start-page chars in the 2026-10-25 audit.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-start-criteria-once-'));
const AC = 'CRITERION-ONE-MARKER holds';
const VERIFY = 'DONE-WHEN-MARKER holds';

async function step(db: Surreal, payload: unknown): Promise<{ code: number; out: string }> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, out: out.join('\n') };
}

const count = (out: string, s: string): number => out.split(s).length - 1;

describe('start page prints the task contract once', () => {
  let db: Surreal;
  // These pages are what a lane worker reads; outside one (`HARNESS_WORKER` unset) the start page
  // adds a subagent brief that repeats the contract on purpose. Pin it, never trust the shell.
  const prevRole = process.env.HARNESS_WORKER;

  beforeEach(async () => {
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    process.env.HARNESS_WORKER = 'task';
    ({ db } = await createMemDb());
  });

  afterEach(async () => {
    if (prevRole === undefined) delete process.env.HARNESS_WORKER;
    else process.env.HARNESS_WORKER = prevRole;
    await db.close();
    vi.restoreAllMocks();
  });

  async function seed(notes?: string): Promise<string> {
    const task = await insertTask(
      db,
      { title: 'Contract task', summary: 'Contract task', verify: VERIFY, acs: [AC] },
      { embedding: ZERO_EMBEDDING },
    );
    if (notes) await db.query('UPDATE $id SET dx_notes = $n', { id: task.id, n: notes });
    return shortId(task.id);
  }

  it.each([
    ['plain start', undefined, {}],
    ['task lane', undefined, { role: 'task' }],
    ['prior work (quality gate)', '[progress] did a thing', {}],
    ['prior work, task lane', '[progress] did a thing', { role: 'task' }],
  ])('%s', async (_name, notes, extra) => {
    const sid = await seed(notes);
    const { out } = await step(db, { page: 'start', task: sid, ...extra });

    expect(count(out, AC)).toBe(1);
    expect(count(out, VERIFY)).toBe(1);
  });

  it('validate lane on a task awaiting validation', async () => {
    const sid = await seed('[progress] did a thing');
    await db.query('UPDATE $id SET state = "validating"', { id: `task:${sid}` }).catch(() => undefined);
    const { out } = await step(db, { page: 'start', task: sid, role: 'validate' });

    expect(count(out, AC)).toBe(1);
    expect(count(out, VERIFY)).toBe(1);
  });
});
