import type { Surreal } from 'surrealdb';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskRecord } from './db/schema.ts';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { addBlockers, insertTask, nextLeaf } from './db/tasks.ts';
import { shortId } from './display.ts';
import { runStep } from './step.ts';

/**
 * A CHILD MAY NEVER WAIT ON ITS OWN PARENT (`5ym19beqhjrnqkitlnj8`).
 *
 * On the live tracker eight children each had `blocked_by: [their own parent]`. The router
 * serves children BEFORE their parent and prunes any task with a non-empty `blocked_by` (plus its
 * whole subtree), so the parent was never a leaf (open children pending) and the children were
 * never served (pruned) — nine tasks out of reach, "none servable". A wait on a parent is not a
 * dependency, it is a stall: the parent cannot run until the child finishes, and the child cannot
 * run until the parent does. The fix is structural, not mechanical: carve the piece the child
 * needs OUT of the parent into a sibling child and wait on THAT.
 *
 * So the `depends` page refuses an ancestor edge with that strategy, and `addBlockers` refuses it
 * at the db seam (defense-in-depth for every writer, e.g. `interrupt`), mirroring the self-block
 * and cycle guards that already live on the same write path. A legitimate sibling-to-sibling wait
 * must keep working.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-depends-ancestor-'));

let db: Surreal;

async function step(payload: unknown): Promise<{ code: number; out: string }> {
  const lines: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    lines.push(args.map(a => String(a)).join(' '));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, out: lines.join('\n') };
}

async function seedTask(
  title: string,
  fields: Partial<TaskRecord> = {},
): Promise<TaskRecord> {
  return insertTask(
    db,
    { title, summary: title, verify: 'it exists', ...fields },
    { embedding: ZERO_EMBEDDING },
  );
}

/** Forward read of a task's own blockers (the schema's `blocked_by` array). */
async function blockersOf(task: TaskRecord): Promise<string[]> {
  const [rows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id: task.id });
  return (rows?.[0]?.blocked_by ?? []).map(b => b.toString());
}

/** grandparent G → parent P → child C, plus an unrelated open task U. */
async function seedTree(): Promise<{
  g: TaskRecord;
  p: TaskRecord;
  c: TaskRecord;
  u: TaskRecord;
}> {
  const g = await seedTask('grandparent umbrella');
  const p = await seedTask('parent', { parent: g.id });
  const c = await seedTask('child', { parent: p.id });
  const u = await seedTask('unrelated sibling', { parent: p.id });
  return { g, p, c, u };
}

beforeEach(async () => {
  process.env.GUIDE_PROJECT_ROOT = ROOT;
  ({ db } = await createMemDb());
});

afterEach(async () => {
  await db.close();
  vi.restoreAllMocks();
});

describe('depends refuses an edge onto a parent or ancestor', () => {
  it('refuses waiting on the direct parent and says how to restructure', async () => {
    const { c, p } = await seedTree();

    const { code, out } = await step({ page: 'depends', task: shortId(c.id), on: [shortId(p.id)] });

    expect(code).toBe(1);
    expect(out).toContain(`${shortId(p.id)} is ${shortId(c.id)}'s own parent`);
    expect(out).toContain('child may never wait on its parent');
    expect(out).toContain(`${shortId(p.id)} done first`);
    expect(out).toContain(shortId(p.id));
    expect(out).toContain('split');

    const blockedBy = await blockersOf(c);
    expect(blockedBy).toEqual([]);
  });

  it('refuses waiting on a grandparent too (any ancestor)', async () => {
    const { c, g } = await seedTree();

    const { code, out } = await step({ page: 'depends', task: shortId(c.id), on: [shortId(g.id)] });

    expect(code).toBe(1);
    expect(out).toContain(`${shortId(g.id)} is ${shortId(c.id)}'s own ancestor`);
    expect(await blockersOf(c)).toEqual([]);
  });

  it('refuses the same edge through the db seam (addBlockers, defense-in-depth)', async () => {
    const { c, g, p } = await seedTree();

    await expect(addBlockers(db, c.id, [p.id])).rejects.toThrow(/ancestor/);
    await expect(addBlockers(db, c.id, [g.id])).rejects.toThrow(/ancestor/);
    expect(await blockersOf(c)).toEqual([]);
  });
});

describe('legitimate waits still work', () => {
  it('lets a child wait on a SIBLING child of the same parent', async () => {
    const { c, p, u } = await seedTree();

    const wait = await step({ page: 'depends', task: shortId(c.id), on: [shortId(u.id)] });
    expect(wait.code).toBe(0);
    expect(wait.out).toContain(`waits on ${shortId(u.id)}`);

    const blockedBy = await blockersOf(c);
    expect(blockedBy).toEqual([u.id.toString()]);

    const read = await step({ page: 'depends', task: shortId(c.id) });
    expect(read.code).toBe(0);
    expect(read.out).toContain(shortId(u.id));
  });

  it('writes a wait on an already-done task and flags it; the dependent stays servable', async () => {
    const b = await seedTask('finished blocker', { state: 'done' });
    const d = await seedTask('dependent');

    const wait = await step({ page: 'depends', task: shortId(d.id), on: [shortId(b.id)] });
    expect(wait.code).toBe(0);
    expect(wait.out).toContain(`⚠ ${shortId(d.id)} "dependent" waits on ${shortId(b.id)} [done] — already finished`);
    expect(wait.out).not.toContain('nothing was written');
    expect(await blockersOf(d)).toEqual([b.id.toString()]);
    expect((await nextLeaf(db))?.id.toString()).toBe(d.id.toString());

    // Reopened, the edge holds: the blocker is served, the dependent is pruned.
    await db.query("UPDATE $id SET state = 'open'", { id: b.id });
    expect((await nextLeaf(db))?.id.toString()).toBe(b.id.toString());
    expect(await nextLeaf(db, t => t.id.toString() === b.id.toString())).toBeNull();
  });

  it('writes both halves of a mixed list, flagging only the finished one', async () => {
    const done = await seedTask('finished blocker', { state: 'done' });
    const open = await seedTask('open blocker');
    const d = await seedTask('dependent');

    const wait = await step({
      page: 'depends',
      task: shortId(d.id),
      on: [shortId(done.id), shortId(open.id)],
    });
    expect(wait.code).toBe(0);
    expect(wait.out).toContain(`✓ ${shortId(d.id)} "dependent" waits on ${shortId(open.id)} —`);
    expect(wait.out).toContain(`waits on ${shortId(done.id)} [done] — already finished`);
    expect(await blockersOf(d)).toEqual([done.id.toString(), open.id.toString()]);
  });

  it('still lifts a legitimate wait with clear: true', async () => {
    const { c, u } = await seedTree();
    await step({ page: 'depends', task: shortId(c.id), on: [shortId(u.id)] });

    const cleared = await step({
      page: 'depends',
      task: shortId(c.id),
      on: [shortId(u.id)],
      clear: true,
    });
    expect(cleared.code).toBe(0);
    expect(await blockersOf(c)).toEqual([]);
  });
});