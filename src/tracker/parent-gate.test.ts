import type { Surreal } from 'surrealdb';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskRecord } from './db/schema.ts';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { deleteTaskDeep, insertTask, setTaskState } from './db/tasks.ts';
import { shortId } from './display.ts';
import { runStep } from './step.ts';

/**
 * THE PARENT GATE. A task keeps its job after `extend`/`split` — it is released to the pool, not
 * dropped — so nothing but this gate and the words around it stops a worker from doing the
 * children's scope inside the parent and closing it. What is pinned here:
 *   - a parent with any child not done/archived cannot complete, however many children it grows;
 *   - the refusal, the lane brief and the extend/split replies all say child scope is done only
 *     in the child, and that `"subtreeOwned": false` is never for scope the children own;
 *   - the edge cases around who holds the parent while children come and go.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-parent-gate-root-'));
const CHILD_SCOPE = 'Child scope is done ONLY in the child — never in this parent.';
const SUBTREE_OWNED =
  '"subtreeOwned": false is ONLY for follow-up work this task will NOT perform — never for scope its children own.';
// Read by the code under test; a harness worker running this suite exports them (topic tm6xyu7).
const ENV_KEYS = [
  'HARNESS_WORKER',
  'GUIDE_PROJECT_ROOT',
  'GUIDE_CONTEXT_FILE',
  'GUIDE_CONTEXT_HOOK',
  'GUIDE_DB_DIR',
  'GUIDE_STEP_LOG',
];

async function seed(db: Surreal, title: string, parent?: TaskRecord): Promise<TaskRecord> {
  return insertTask(
    db,
    { title, summary: title, verify: `${title} is done`, ...(parent ? { parent: parent.id } : {}) },
    { embedding: ZERO_EMBEDDING },
  );
}

async function readTask(db: Surreal, task: TaskRecord): Promise<TaskRecord> {
  const [rows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id: task.id });
  const row = rows?.[0];
  if (!row) throw new Error(`task ${task.id.toString()} vanished`);
  return row;
}

async function step(db: Surreal, payload: unknown): Promise<{ code: number; text: string }> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, text: out.join('\n') };
}

const complete = (sid: string, extra: Record<string, unknown> = {}): unknown => ({
  page: 'complete',
  files: [],
  task: sid,
  evidence: "did this task's own work",
  check: 'node -e "process.exit(0)"',
  acChecks: [
    {
      ac: 1,
      checked: 'node -e "process.exit(0)"',
      result: 'exit 0, the parent own work round-tripped',
      reachedFrom: 'src/extension/index.ts activate → code under test',
    },
  ],
  ...extra,
});

describe('a parent with unfinished children', () => {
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

  it('is refused, and refused again after a second child is filed', async () => {
    const parent = await seed(db, 'the umbrella');
    const first = await seed(db, 'first piece', parent);
    const refused = await step(db, complete(shortId(parent.id)));
    expect(refused.code).toBe(1);
    expect(refused.text).toContain('1 unfinished subtask(s)');
    expect(refused.text).toContain(shortId(first.id));

    await setTaskState(db, first.id, 'done');
    const second = await seed(db, 'second piece, filed later', parent);
    const again = await step(db, complete(shortId(parent.id)));
    expect(again.code).toBe(1);
    expect(again.text).toContain('1 unfinished subtask(s)');
    expect(again.text).toContain(shortId(second.id));
    expect((await readTask(db, parent)).state).toBe('open');
  });

  it('refusal says child scope lives in the child and what subtreeOwned is for', async () => {
    const parent = await seed(db, 'the umbrella');
    await seed(db, 'a piece', parent);
    const refused = await step(db, complete(shortId(parent.id)));
    expect(refused.text).toContain(CHILD_SCOPE);
    expect(refused.text).toContain(SUBTREE_OWNED);
  });

  it('lane worker brief carries the same two lines', async () => {
    process.env.HARNESS_WORKER = 'task';
    const parent = await seed(db, 'the umbrella');
    const child = await seed(db, 'a finished piece', parent);
    await setTaskState(db, child.id, 'done');
    // A parent with children meets the quality gate first.
    const started = await step(db, {
      page: 'start',
      task: shortId(parent.id),
      qualityReview: 'polished',
    });
    expect(started.text).toContain(CHILD_SCOPE);
    expect(started.text).toContain(SUBTREE_OWNED);
  });

  it('lane worker brief of a task with no children leaves both lines out', async () => {
    process.env.HARNESS_WORKER = 'task';
    const task = await seed(db, 'a leaf');
    const started = await step(db, { page: 'start', task: shortId(task.id) });
    expect(started.text).not.toContain(CHILD_SCOPE);
    expect(started.text).not.toContain(SUBTREE_OWNED);
  });

  it('extend reply tells a lane worker not to work the child or its scope, and ends the run', async () => {
    process.env.HARNESS_WORKER = 'task';
    const parent = await seed(db, 'the umbrella');
    await setTaskState(db, parent.id, 'in_progress');
    const extended = await step(db, {
      page: 'extend',
      task: shortId(parent.id),
      ask: 'a piece',
      verify: 'the piece is done',
    });
    expect(extended.code).toBe(0);
    expect(extended.text).toContain('YOUR RUN ENDS HERE');
    expect(extended.text).toContain(
      'Do not start or work child yourself, and do not do its scope in this task',
    );
    expect(extended.text).toContain('child scope is done ONLY in the child');
    expect((await readTask(db, parent)).state).toBe('open');
  });

  // User notes dxeaa58b, dx132f51 (task 1vz0lfjxysyykl7wk4mb): handing over with only the children
  // known now is fine; known pieces must be filed first, later ones when the parent comes back.
  it('extend reply demands every known piece filed and later ones filed on return', async () => {
    process.env.HARNESS_WORKER = 'task';
    const parent = await seed(db, 'the umbrella');
    await setTaskState(db, parent.id, 'in_progress');
    const extended = await step(db, {
      page: 'extend',
      task: shortId(parent.id),
      ask: 'a piece',
      verify: 'the piece is done',
    });
    expect(extended.text).toContain(
      'Every piece you KNOW now filed? Missing one → extend it before you stop.',
    );
    expect(extended.text).toContain('Pieces found later: file them when this task comes back.');
  });

  it('a parent coming back with every child done is told to check the whole ask is covered', async () => {
    process.env.HARNESS_WORKER = 'task';
    const parent = await seed(db, 'the umbrella');
    const child = await seed(db, 'first round', parent);
    await setTaskState(db, child.id, 'done');
    const started = await step(db, {
      page: 'start',
      task: shortId(parent.id),
      qualityReview: 'polished',
    });
    expect(started.text).toContain('▶ CAME BACK — 1 subtask(s) finished:');
    expect(started.text).toContain(`${shortId(child.id)} [done] "first round"`);
    expect(started.text).toContain(
      'WHOLE ask (body, criteria, message) covered by your own work + these children?',
    );
    expect(started.text).toContain(
      `{"page":"extend","task":"${shortId(parent.id)}","ask":"<the missing piece>"`,
    );
    expect(started.text).toContain('file EVERY missing piece in ONE Bash command');
  });

  it('a leaf task gets no came-back block', async () => {
    process.env.HARNESS_WORKER = 'task';
    const leaf = await seed(db, 'a leaf');
    const started = await step(db, { page: 'start', task: shortId(leaf.id) });
    expect(started.text).not.toContain('CAME BACK');
  });

  it('split reply says the same', async () => {
    process.env.HARNESS_WORKER = 'task';
    const parent = await seed(db, 'two asks in one');
    await setTaskState(db, parent.id, 'in_progress');
    const split = await step(db, {
      page: 'split',
      task: shortId(parent.id),
      researchGate: 'no',
      parts: [
        { title: 'first ask', verify: 'first ask is done' },
        { title: 'second ask', verify: 'second ask is done' },
      ],
    });
    expect(split.text, split.text).toContain('YOUR RUN ENDS HERE');
    expect(split.text).toContain(
      'Do not start or work child yourself, and do not do its scope in this task',
    );
  });

  it('child added while a lane worker holds the parent: complete is refused and the parent goes back to pool', async () => {
    process.env.HARNESS_WORKER = 'task';
    const parent = await seed(db, 'the umbrella');
    await setTaskState(db, parent.id, 'in_progress');
    await seed(db, 'added by someone else meanwhile', parent);
    const refused = await step(db, complete(shortId(parent.id)));
    expect(refused.code).toBe(1);
    expect(refused.text).toContain('YOUR RUN ENDS HERE');
    expect(refused.text).not.toContain('{"page":"start","task":"<short-id>"} for each');
    expect((await readTask(db, parent)).state).toBe('open');
  });

  it('completes normally once every child is done, archived or deleted', async () => {
    const parent = await seed(db, 'the umbrella');
    const done = await seed(db, 'finished piece', parent);
    const archived = await seed(db, 'archived piece', parent);
    const deleted = await seed(db, 'deleted piece', parent);
    await setTaskState(db, done.id, 'done');
    await setTaskState(db, archived.id, 'archived');
    await deleteTaskDeep(db, deleted.id);
    const finished = await step(db, complete(shortId(parent.id)));
    expect(finished.code, finished.text).toBe(0);
    expect((await readTask(db, parent)).state).toBe('validating');
  });

  it('a grandchild open under a child cannot leave that child done, so it holds the grandparent', async () => {
    // USER RULING, 2026-10-05: "Have open children? You are open." The done write on the child is
    // undone by `task_done_parent_reopens`, so the grandparent still has an open child.
    const parent = await seed(db, 'the umbrella');
    const child = await seed(db, 'a piece', parent);
    await seed(db, 'a piece of the piece', child);
    await setTaskState(db, child.id, 'done');
    expect((await readTask(db, child)).state).toBe('open');
    const finished = await step(db, complete(shortId(parent.id)));
    expect(finished.code, finished.text).not.toBe(0);
  });

  it('subtreeOwned:false passes the gate and stamps the open children into dx_notes', async () => {
    const parent = await seed(db, 'the census');
    const open = await seed(db, 'follow-up it does not perform', parent);
    const finished = await step(db, complete(shortId(parent.id), { subtreeOwned: false }));
    expect(finished.code, finished.text).toBe(0);
    const notes = (await readTask(db, parent)).dx_notes ?? '';
    expect(notes).toContain('Subtree NOT owned ("subtreeOwned": false)');
    expect(notes).toContain(shortId(open.id));
  });
});
