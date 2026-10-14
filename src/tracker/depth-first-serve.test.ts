import type { Surreal } from 'surrealdb';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskRecord } from './db/schema.ts';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { addBlockers, deferTask, getTask, insertTask, nextLeaf, setTaskState } from './db/tasks.ts';
import { shortId } from './display.ts';
import { runStep } from './step.ts';

/**
 * USER MESSAGE msg:1f2tex1ym5tq65yc7psq: a whole branch finishes before another starts. For
 * A{A1{A1.1,A1.2},A2,A3},B the order is A1.1, A1.2, A1, A2, A3, A, B; a task that adds children
 * runs them, then comes back ahead of unrelated work. USER notes dx908e65 and dxc67c4f on task
 * 8t07is0zr1d7puchmnqd: a parent is never served while a subtask is unfinished — held or still being
 * validated — the lane gets other work meanwhile, and a parent cannot be declared to wait on its own
 * subtask, since it already waits on every one.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);

describe('depth-first serving', () => {
  let db: Surreal;

  beforeEach(async () => {
    ({ db } = await createMemDb());
  });

  afterEach(async () => {
    await db.close();
  });

  const add = (title: string, parent?: TaskRecord): Promise<TaskRecord> =>
    insertTask(db, { title, summary: title, ...(parent ? { parent: parent.id } : {}) }, { embedding: ZERO_EMBEDDING });

  /** Serve, run, finish: the title of each pick, until `stop` says or nothing is left. */
  async function drain(onServe?: (t: TaskRecord) => Promise<boolean>): Promise<string[]> {
    const order: string[] = [];
    for (let leaf = await nextLeaf(db); leaf; leaf = await nextLeaf(db)) {
      order.push(leaf.title);
      await setTaskState(db, leaf.id, 'in_progress');
      if (onServe && (await onServe(leaf))) {
        await setTaskState(db, leaf.id, 'open');
        continue;
      }
      await setTaskState(db, leaf.id, 'done');
    }
    return order;
  }

  it('serves A1.1, A1.2, A1, A2, A3, A, B', async () => {
    const a = await add('A');
    const a1 = await add('A1', a);
    await add('A1.1', a1);
    await add('A1.2', a1);
    await add('A2', a);
    await add('A3', a);
    await add('B');

    expect(await drain()).toEqual(['A1.1', 'A1.2', 'A1', 'A2', 'A3', 'A', 'B']);
  });

  it('a parent that adds children after returning runs them, then comes back before unrelated work', async () => {
    const a = await add('A');
    await add('A1', a);
    await add('B');
    let rounds = 0;

    const order = await drain(async t => {
      if (t.title !== 'A' || rounds++ > 0) return false;
      await add('A2', (await getTask(db, t.id))!);
      return true;
    });

    expect(order).toEqual(['A1', 'A', 'A2', 'A', 'B']);
  });

  it('an entered branch finishes before an earlier sibling whose blocker clears meanwhile', async () => {
    const root = await add('Root');
    const early = await add('Early', root);
    const late = await add('Late', root);
    const gate = await add('Gate');
    await addBlockers(db, early.id, [gate.id]);

    // Late runs while Early waits, files a child, ends its run.
    expect((await nextLeaf(db))?.title).toBe('Late');
    await setTaskState(db, late.id, 'in_progress');
    const fix = await add('Late fix', late);
    await setTaskState(db, late.id, 'open');
    // Gate lands mid-branch: Early is free and sorts first, yet Late's branch is finished first.
    await setTaskState(db, gate.id, 'done');

    expect((await nextLeaf(db))?.id.toString()).toBe(fix.id.toString());
    await setTaskState(db, fix.id, 'done');
    expect((await nextLeaf(db))?.title).toBe('Late');
    await setTaskState(db, late.id, 'done');
    expect((await nextLeaf(db))?.title).toBe('Early');
  });

  it('a parent whose only pending child is held is not served; other work is', async () => {
    const parent = await add('Parent');
    const child = await add('Child', parent);
    await deferTask(db, child.id, { on: 'ci', reason: 'pipeline running' });
    await add('Other');

    expect((await nextLeaf(db))?.title).toBe('Other');
  });

  it('a parent whose subtask awaits its validator waits; the lane gets the next free task', async () => {
    const parent = await add('Parent');
    const child = await add('Child', parent);
    await add('Other');
    await setTaskState(db, child.id, 'validating');

    expect((await nextLeaf(db))?.title).toBe('Other');
    await setTaskState(db, child.id, 'done');
    expect((await nextLeaf(db))?.title).toBe('Parent');
  });

  it('a parent with nothing else open is not served while its subtask awaits validation', async () => {
    const parent = await add('Parent');
    const child = await add('Child', parent);
    await setTaskState(db, child.id, 'validating');

    expect(await nextLeaf(db)).toBeNull();
  });

  // A wait stored before the depends page refused one: it must not hide the subtask it names.
  it('a parent waiting on its own child holds itself only, and returns once the child lands', async () => {
    const parent = await add('Parent');
    const child = await add('Child', parent);
    await add('Other');
    await addBlockers(db, parent.id, [child.id]);

    expect(await drain()).toEqual(['Child', 'Parent', 'Other']);
  });
});

const ROOT = mkdtempSync(join(tmpdir(), 'harness-depth-first-root-'));
// Read by the code under test; a harness worker running this suite exports them (topic tm6xyu7).
const ENV_KEYS = ['HARNESS_WORKER', 'GUIDE_PROJECT_ROOT', 'GUIDE_CONTEXT_FILE', 'GUIDE_CONTEXT_HOOK', 'GUIDE_DB_DIR', 'GUIDE_STEP_LOG'];

describe('depth-first serving, as the worker reads it', () => {
  let db: Surreal;
  const saved: Record<string, string | undefined> = {};

  beforeEach(async () => {
    for (const k of ENV_KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  const add = (title: string, parent?: TaskRecord): Promise<TaskRecord> =>
    insertTask(db, { title, summary: title, verify: `${title} is done`, ...(parent ? { parent: parent.id } : {}) }, { embedding: ZERO_EMBEDDING });

  async function step(payload: unknown): Promise<{ code: number; text: string }> {
    const out: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      out.push(args.map(a => String(a)).join(' '));
    });
    const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
    log.mockRestore();
    return { code, text: out.join('\n') };
  }

  it('depends on an own subtask is refused: the parent already waits on every subtask', async () => {
    const parent = await add('Parent');
    const child = await add('Child', parent);
    const grandchild = await add('Grandchild', child);
    const other = await add('Other');
    const sid = shortId(parent.id);

    for (const sub of [child, grandchild]) {
      const own = await step({ page: 'depends', task: sid, on: [shortId(sub.id)] });
      expect(own.text).toContain(`${shortId(sub.id)} is a subtask of ${sid}`);
      expect(own.text).toContain('already waits for every subtask');
    }
    expect((await getTask(db, parent.id))?.blocked_by ?? []).toEqual([]);

    const outside = await step({ page: 'depends', task: sid, on: [shortId(other.id)] });
    expect(outside.text).toContain(`waits on ${shortId(other.id)} — it and its subtree stay out of router`);
    expect((await getTask(db, parent.id))?.blocked_by?.map(String)).toEqual([other.id.toString()]);
  });

  it('start on a parent prints no served-ahead block', async () => {
    const parent = await add('Parent');
    const child = await add('Child', parent);
    await deferTask(db, child.id, { on: 'ci', reason: 'pipeline running' });

    const started = await step({ page: 'start', task: shortId(parent.id), qualityReview: 'polished' });

    expect(started.text).not.toContain('SERVED AHEAD OF YOUR SUBTASKS');
  });
});
