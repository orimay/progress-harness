import type { Surreal } from 'surrealdb';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskRecord } from './db/schema.ts';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { insertTask, nextLeaf } from './db/tasks.ts';
import { shortId } from './display.ts';
import { runStep } from './step.ts';

/**
 * Pausing a task (the board's Pause sends `state → feedback`) holds its whole subtree: the router
 * serves none of its children or grandchildren. Resuming it serves them again, except one the
 * user paused on its own.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-pause-subtree-'));
let db: Surreal;

async function step(payload: unknown): Promise<number> {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  vi.restoreAllMocks();
  return code;
}

const seed = (title: string, fields: Partial<TaskRecord> = {}): Promise<TaskRecord> =>
  insertTask(db, { title, summary: title, verify: 'it exists', ...fields }, { embedding: ZERO_EMBEDDING });

/** Every task the router serves, in turn, marking each done as it goes. */
async function served(): Promise<string[]> {
  const out: string[] = [];
  for (let leaf = await nextLeaf(db); leaf; leaf = await nextLeaf(db)) {
    out.push(leaf.title);
    await db.query('UPDATE $id SET state = "done"', { id: leaf.id });
  }
  return out;
}

beforeEach(async () => {
  process.env.GUIDE_PROJECT_ROOT = ROOT;
  ({ db } = await createMemDb());
});
afterEach(async () => {
  await db.close();
});

describe('pause holds the whole subtree', () => {
  it('serves no descendant of a paused parent', async () => {
    const p = await seed('parent');
    const c = await seed('child', { parent: p.id });
    await seed('grandchild', { parent: c.id });
    await seed('child two', { parent: p.id });
    await seed('outside');

    expect(await step({ page: 'state', task: shortId(p.id), to: 'feedback' })).toBe(0);
    expect(await served()).toEqual(['outside']);
  });

  it('resuming the parent serves them again, except a child paused on its own', async () => {
    const p = await seed('parent');
    const c = await seed('child', { parent: p.id });
    await seed('grandchild', { parent: c.id });
    const c2 = await seed('child two', { parent: p.id });

    expect(await step({ page: 'state', task: shortId(c2.id), to: 'feedback' })).toBe(0);
    expect(await step({ page: 'state', task: shortId(p.id), to: 'feedback' })).toBe(0);
    expect(await nextLeaf(db)).toBeNull();

    expect(await step({ page: 'state', task: shortId(p.id), to: 'open' })).toBe(0);
    const titles = await served();
    expect(titles).toContain('grandchild');
    expect(titles).toContain('child');
    expect(titles).not.toContain('child two');
    expect(titles).not.toContain('parent');
  });
});
