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
 * `"role":"validate"` — the validate lane saying which lane it is.
 *
 * The enum knew `task` and `triage` only, so every call the validate lane labelled was refused
 * before it reached a page. The one call that lane actually makes is the escalation: when its
 * supervisor stops a run it cannot rule on, the host parks a question on the task in the lane's
 * name, and the task leaves the pool until the user answers. Refused, the escalation wrote
 * nothing, the task stayed selectable, and the lane re-served it within seconds — thirteen runs
 * on task 4ji75w35a9xqwdolhwao on 2026-09-21, ten of them ending in `guide-cli exited 1`.
 *
 * The refusal that MUST survive is the other one: parking on a task somebody is working evicts its
 * holder, so only `"role":"task"` may do it — a validate caller is still turned away there.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-validate-park-'));

async function step(db: Surreal, payload: unknown): Promise<{ code: number; out: string[] }> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, out };
}

async function seed(db: Surreal): Promise<string> {
  const task = await insertTask(
    db,
    { title: 'ship the validate lane', summary: 'ship the validate lane', verify: 'it parks' },
    { embedding: ZERO_EMBEDDING },
  );
  return shortId(task.id);
}

/** The escalation the host sends verbatim (`onSupervisorStop`), down to the `task:` prefix. */
const park = (sid: string, role: string): unknown => ({
  page: 'question',
  task: `task:${sid}`,
  ask: 'The worker was stopped by the supervisor. Retry as it stands, or change it first?',
  summary: 'retry the task, or change it first?',
  verify: 'the user has said what happens to this task',
  role,
});

describe('a question parked in the validate lane’s name', () => {
  let db: Surreal;

  beforeEach(async () => {
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
  });

  it('lands on the task the lane was validating', async () => {
    const sid = await seed(db);
    await step(db, {
      page: 'complete',
      task: sid,
      evidence: 'built it and ran the check',
      check: 'node -e "process.exit(0)"',
      acChecks: [{ ac: 1, checked: 'node -e "process.exit(0)"', result: 'exit 0' }],
    });
    const parked = await step(db, park(sid, 'validate'));
    expect(parked.code).toBe(0);
    expect(parked.out.some(l => l.includes('parked on'))).toBe(true);
  });

  it('is still refused on a task another worker is holding', async () => {
    const sid = await seed(db);
    await step(db, { page: 'start', task: sid, role: 'task' });
    const parked = await step(db, park(sid, 'validate'));
    expect(parked.code).toBe(1);
    expect(parked.out.join('\n')).toContain('in-progress');
  });
});
