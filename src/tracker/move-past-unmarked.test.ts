import type { Surreal } from 'surrealdb';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import type { TaskRecord } from './db/schema.ts';
import { foldServeOrder, insertTask } from './db/tasks.ts';
import { shortId } from './display.ts';
import { runStep } from './step.ts';

/**
 * A ONE-PLACE MOVE NEXT TO AN UNMARKED TASK MOVES ONE PLACE.
 *
 * USER REPORT, 2026-10-02 (msg:ts1jpqv06nnfn7u9xibs): on another project's board, moving
 * x0btp4 or the task next to it one place sent x0btp4 to the start. The board's arrows send
 * `prioritize` with `before`/`after` the neighbouring row; when that row carried no mark, both
 * were given marks at the tail of the marked queue, which serves them ahead of every unmarked task.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-move-unmarked-root-'));

async function step(db: Surreal, payload: unknown): Promise<string> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return out.join('\n');
}

/** Root tasks in this order, sort_order 0..n; `marked` of them carry ranks 0..marked-1. */
async function board(db: Surreal, titles: string[], marked: number): Promise<string[]> {
  const ids: string[] = [];
  for (const [i, title] of titles.entries()) {
    const row = await insertTask(db, { title, summary: title }, { embedding: ZERO_EMBEDDING });
    await db.query(
      i < marked
        ? 'UPDATE $id SET sort_order = $i, priority = $i'
        : 'UPDATE $id SET sort_order = $i',
      { id: row.id, i },
    );
    ids.push(shortId(row.id));
  }
  return ids;
}

/** The order the router serves, by title. */
async function served(db: Surreal): Promise<string[]> {
  const [forest] = await db.query<[TaskRecord[]]>('SELECT * OMIT embedding FROM task');
  const titles = new Map(forest.map(t => [t.id.toString(), t.title]));
  return foldServeOrder(forest, forest).order.map(id => titles.get(id)!);
}

/** One arrow press, as the host's `placeTask` sends it. */
const press = (db: Surreal, task: string, at: { before: string } | { after: string }) =>
  step(db, { page: 'prioritize', task, ...at, why: 'placed here from the dashboard by the user' });

describe('moving a task next to an unmarked sibling', () => {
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

  it('moves the task one place down, not up over the unmarked tasks above it', async () => {
    const [, , , x0btp4, u2] = await board(db, ['M1', 'M2', 'U1', 'x0btp4', 'U2', 'U3'], 2);
    await press(db, x0btp4, { after: u2 });
    expect(await served(db)).toEqual(['M1', 'M2', 'U1', 'U2', 'x0btp4', 'U3']);
  });

  it('moving the task above it down leaves the task exactly one place higher', async () => {
    const [, , , u1, x0btp4] = await board(db, ['M1', 'M2', 'U0', 'U1', 'x0btp4', 'U2'], 2);
    await press(db, u1, { after: x0btp4 });
    expect(await served(db)).toEqual(['M1', 'M2', 'U0', 'x0btp4', 'U1', 'U2']);
  });

  it('moves the task one place up before an unmarked sibling', async () => {
    const [, , , u1, x0btp4] = await board(db, ['M1', 'M2', 'U0', 'U1', 'x0btp4', 'U2'], 2);
    await press(db, x0btp4, { before: u1 });
    expect(await served(db)).toEqual(['M1', 'M2', 'U0', 'x0btp4', 'U1', 'U2']);
  });

  it('moves the last marked task one place down into the unmarked tasks', async () => {
    const [, m2, u1] = await board(db, ['M1', 'M2', 'U1', 'U2'], 2);
    await press(db, m2, { after: u1 });
    expect(await served(db)).toEqual(['M1', 'U1', 'M2', 'U2']);
  });

  it('moves a child one place down among unmarked siblings under a marked parent', async () => {
    await board(db, ['P', 'Q'], 1);
    const [rows] = await db.query<[TaskRecord[]]>('SELECT * OMIT embedding FROM task WHERE title = "P"');
    const ids: string[] = [];
    for (const [i, title] of ['C1', 'C2', 'C3'].entries()) {
      const row = await insertTask(
        db,
        { title, summary: title, parent: rows[0].id },
        { embedding: ZERO_EMBEDDING },
      );
      await db.query('UPDATE $id SET sort_order = $i', { id: row.id, i });
      ids.push(shortId(row.id));
    }
    await press(db, ids[0], { after: ids[1] });
    expect(await served(db)).toEqual(['C2', 'C1', 'C3', 'P', 'Q']);
  });
});

/**
 * MOVE ALL THE WAY TO THE TOP OR BOTTOM (msg:ts1jpqv06nnfn7u9xibs): the board's far arrows send
 * `prioritize` anchored before the first sibling or after the last one.
 */
describe('moving a task to the top or bottom of its siblings', () => {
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

  it('puts an unmarked task first, ahead of the marked ones', async () => {
    const [m1, , , x] = await board(db, ['M1', 'M2', 'U1', 'X', 'U2'], 2);
    await press(db, x, { before: m1 });
    expect((await served(db))[0]).toBe('X');
  });

  it('puts a marked task last, behind the unmarked ones', async () => {
    const [x, , , , u3] = await board(db, ['X', 'M2', 'U1', 'U2', 'U3'], 2);
    await press(db, x, { after: u3 });
    expect((await served(db)).at(-1)).toBe('X');
  });

  it('puts an unmarked task first and last when nothing is marked', async () => {
    const [u1, , x, , u4] = await board(db, ['U1', 'U2', 'X', 'U3', 'U4'], 0);
    await press(db, x, { before: u1 });
    expect((await served(db))[0]).toBe('X');
    await press(db, x, { after: u4 });
    expect((await served(db)).at(-1)).toBe('X');
  });
});
