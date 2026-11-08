import type { Surreal } from 'surrealdb';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { insertTask } from './db/tasks.ts';
import { shortId } from './display.ts';
import { runStep } from './step.ts';

/**
 * Criteria rewritten to fewer entries after a run recorded proofs: the stored proofs for criteria
 * that no longer exist must not block the next completion with "index out of range".
 */
const ROOT = mkdtempSync(join(tmpdir(), 'harness-stale-proofs-root-'));

async function step(db: Surreal, payload: unknown): Promise<string> {
  const out: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void out.push(a.map(String).join(' ')));
  await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  vi.restoreAllMocks();
  return out.join('\n');
}

describe('complete after criteria shrank', () => {
  let db: Surreal;
  afterEach(async () => db.close());

  it('ignores stored proofs for criteria that no longer exist', async () => {
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
    const task = await insertTask(db, { title: 't', summary: 't', verify: 'v', acs: ['only one'] }, { embedding: new Array<number>(384).fill(0) });
    const sid = shortId(task.id);
    await step(db, { page: 'start', task: sid });
    const old = [1, 2, 3].map(ac => ({ ac, checked: 'node -e "process.exit(0)"', result: 'exit 0' }));
    await db.query('UPDATE $id SET ac_checks = $old', { id: task.id, old });
    const out = await step(db, {
      page: 'complete',
      task: sid,
      evidence: 'done',
      check: 'node -e "process.exit(0)"',
      acChecks: [{ ac: 1, checked: 'node -e "process.exit(0)"', result: 'exit 0' }],
    });
    expect(out).not.toContain('out of range');
  });

  it('still refuses an out-of-range index the caller sends', async () => {
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
    const task = await insertTask(db, { title: 't', summary: 't', verify: 'v', acs: ['only one'] }, { embedding: new Array<number>(384).fill(0) });
    const sid = shortId(task.id);
    await step(db, { page: 'start', task: sid });
    const out = await step(db, {
      page: 'complete',
      task: sid,
      evidence: 'done',
      check: 'node -e "process.exit(0)"',
      acChecks: [{ ac: 2, checked: 'node -e "process.exit(0)"', result: 'exit 0' }],
    });
    expect(out).toContain('out of range');
  });
});
