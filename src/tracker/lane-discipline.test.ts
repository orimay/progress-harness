import type { Surreal } from 'surrealdb';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskRecord } from './db/schema.ts';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { getChildren, insertTask, nextLeaf } from './db/tasks.ts';
import { addTopicEntry } from './db/topics.ts';
import { shortId } from './display.ts';
import { MACHINE, reviseRecipe } from './recipes/store.ts';
import { runStep } from './step.ts';

/**
 * What a HARNESS LANE WORKER is allowed to do with itself — the two defects measured live on
 * 2026-09-16, when two lanes sat at "working" for 25 minutes with nothing landing:
 *
 *  1. workers handed their task to nested subagents, so the work happened one level below anything
 *     the board can see and left no rows behind. The replacement is the same shape run through the
 *     tracker: file the pieces as CHILD TASKS (`extend`), release the parent, end the round — the
 *     children are worked one at a time, and the parent comes back to gather what they produced,
 *     for as many rounds as it takes.
 *  2. validate workers, having returned a verdict, read the next "what's next" page as an
 *     instruction and ran the TASK backlog instead.
 *
 * `HARNESS_WORKER` is the only honest signal for "am I a lane worker?" (the extension sets it on
 * the processes it spawns and nothing else does), so these drive it directly.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-lane-discipline-root-'));

async function seedTask(db: Surreal, title = 'the task the lane was given'): Promise<TaskRecord> {
  return insertTask(
    db,
    { title, summary: title, verify: 'the row says so' },
    { embedding: ZERO_EMBEDDING },
  );
}

async function readTask(db: Surreal, task: TaskRecord): Promise<TaskRecord> {
  const [rows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id: task.id });
  const row = rows?.[0];
  if (!row) throw new Error(`task ${task.id.toString()} vanished`);
  return row;
}

async function step(db: Surreal, payload: unknown): Promise<{ code: number; out: string[] }> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, out };
}

/** Split in one call: the research gate answer rides WITH the parts (sent alone it is answered
 *  before there is anything to create, and sent alone the parts are only stashed at the gate). */
async function split(db: Surreal, sid: string, parts: { title: string; verify: string }[]) {
  return step(db, { page: 'split', task: sid, researchGate: 'no', parts });
}

describe('lane discipline for harness workers', () => {
  let db: Surreal;
  const prevRole = process.env.HARNESS_WORKER;

  beforeEach(async () => {
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
    await reviseRecipe(db, {
      op: 'guide:lane',
      scope: MACHINE,
      body: {
        paths: ['src'],
        carveOut: false,
        steps:
          'Start: fresh temp project. Drive: run the lane like the user does, from the command palette. Outcome: one change lands, board shows it. Pass: exactly one change. Fail: none or many. Traps: stale daemon. Fallback: walk stories through code, check edge tests.',
      },
      expect: 0,
      reason: 'test guide',
      source: 'user',
    });
  });

  afterEach(async () => {
    await db.close();
    if (prevRole === undefined) delete process.env.HARNESS_WORKER;
    else process.env.HARNESS_WORKER = prevRole;
    vi.restoreAllMocks();
  });

  // The lane brief (`noSubagentsRule`, the progress rule) already says all of this; the start page
  // is re-read on every later turn. Measured 2026-10-24: the block was 29.8% of each start page.
  it('leaves the no-subagents and progress rules to the lane brief, and keeps the complete template', async () => {
    process.env.HARNESS_WORKER = 'task';
    const task = await seedTask(db);
    const sid = shortId(task.id);
    const text = (await step(db, { page: 'start', task: sid })).out.join('\n');
    expect(text).not.toContain('NO SUBAGENTS');
    expect(text).not.toContain('"page":"extend"');
    expect(text).not.toContain('"page":"progress"');
    // The user's session gets the opposite instruction, and must keep getting it.
    expect(text).not.toContain('DISPATCH');
    expect(text).toContain(`{"page":"complete","task":"${sid}"`);
    // The contract is printed once, in ASK at the top; the page does not repeat it.
    expect(text.split('done-when: the row says so')).toHaveLength(2);
  });

  it('prints the started line once, as the last verdict, however long the page', async () => {
    process.env.HARNESS_WORKER = 'task';
    // An ancestor's criteria are printed under the brief: thirty of them push the page well past
    // the verdict trailer's window.
    const parent = await insertTask(
      db,
      {
        title: 'a long parent',
        summary: 'a long parent',
        verify: 'the row says so',
        acs: Array.from({ length: 30 }, (_, i) => `criterion number ${i + 1}`),
      },
      { embedding: ZERO_EMBEDDING },
    );
    const task = await insertTask(
      db,
      { title: 'a child', summary: 'a child', verify: 'the row says so', parent: parent.id },
      { embedding: ZERO_EMBEDDING },
    );
    const lines = (await step(db, { page: 'start', task: shortId(task.id) })).out
      .join('\n')
      .split('\n');
    expect(lines.filter(l => l.startsWith('✓ started'))).toHaveLength(1);
    expect(lines.filter(l => l.startsWith('✓')).at(-1)).toMatch(/^✓ started/);
  });

  it('lists only index tags that match the task, never the whole index', async () => {
    process.env.HARNESS_WORKER = 'task';
    await addTopicEntry(db, {
      tags: ['webview'],
      text: 'Run the full suite after a webview change.',
    });
    await addTopicEntry(db, {
      tags: ['kitchen'],
      text: 'Salt the water before the pasta goes in.',
    });
    const task = await seedTask(db, 'fix the webview board layout');
    const text = (await step(db, { page: 'start', task: shortId(task.id) })).out.join('\n');
    expect(text).toContain('Run the full suite after a webview change.');
    expect(text).not.toContain('kitchen');
    expect(text).not.toContain('Salt the water');

    const unrelated = await seedTask(db, 'rename a database column');
    await db.query("UPDATE $id SET state = 'done'", { id: task.id });
    const none = (await step(db, { page: 'start', task: shortId(unrelated.id) })).out.join('\n');
    expect(none).not.toContain('webview');
    expect(none).not.toContain('kitchen');
  });

  // Measured 2026-10-20: the start page is 5.7% of lane spend, carried on every later turn.
  it("does not hand a lane worker the user session's lifecycle notice or a second split/extend pointer", async () => {
    process.env.HARNESS_WORKER = 'task';
    const worker = (
      await step(db, { page: 'start', task: shortId((await seedTask(db)).id) })
    ).out.join('\n');
    expect(worker).not.toContain('<task-notification>');
    expect(worker).not.toContain('Decompose?');
    expect(worker).toContain('✓ started');
  });

  it("keeps both on the user session's start page", async () => {
    delete process.env.HARNESS_WORKER;
    const session = (
      await step(db, { page: 'start', task: shortId((await seedTask(db)).id) })
    ).out.join('\n');
    expect(session).toContain('<task-notification>');
    expect(session).toContain('Decompose?');
  });

  it("releases the parent when a worker files children, and ends that worker's round", async () => {
    process.env.HARNESS_WORKER = 'task';
    const task = await seedTask(db);
    const sid = shortId(task.id);
    await step(db, { page: 'start', task: sid });
    expect((await readTask(db, task)).state).toBe('in_progress');

    const filed = await step(db, {
      page: 'extend',
      task: sid,
      ask: 'the first piece',
      verify: 'its own check passes',
    });
    expect(filed.code).toBe(0);
    // Left `in_progress` the parent is stranded — held by a worker that is about to exit, with its
    // own child unreachable behind it, because the router only ever serves `open` rows.
    expect((await readTask(db, task)).state).toBe('open');
    const children = await getChildren(db, task.id);
    expect(children).toHaveLength(1);
    expect(String((await nextLeaf(db))?.id)).toBe(String(children[0].id));
    expect(filed.out.join('\n')).toContain('YOUR RUN ENDS HERE');
  });

  it('serves the parent again once its children are done, so it can file another round', async () => {
    process.env.HARNESS_WORKER = 'task';
    const task = await seedTask(db);
    const sid = shortId(task.id);
    await step(db, { page: 'start', task: sid });
    await step(db, { page: 'extend', task: sid, ask: 'round one', verify: 'its check passes' });
    const [child] = await getChildren(db, task.id);

    // While a child is open the parent is NOT the next leaf — that is what makes the children run
    // one at a time in front of it.
    expect(String((await nextLeaf(db))?.id)).toBe(String(child.id));
    // Finished the way a child really finishes: the builder's completion, then the validator's.
    const complete = {
      page: 'complete',
      task: shortId(child.id),
      request: 'the user asked for this change; ran the product and saw it do exactly that',
      guides: ['lane'],
      files: [],
      evidence: 'did the piece and ran its check',
      check: 'node -e "process.exit(0)"',
      acChecks: [
        {
          ac: 1,
          checked: 'node -e "process.exit(0)"',
          result: 'exit 0, the row round-tripped',
          reachedFrom: 'src/extension/index.ts activate → code under test',
          accepted: 'ran it from the product entry point and saw it work',
          acceptedBy: 'run',
        },
      ],
    };
    await step(db, complete);
    // A child still awaiting validation is NOT finished, so the parent stays behind it.
    expect((await readTask(db, child)).state).toBe('validating');
    expect(String((await nextLeaf(db))?.id)).not.toBe(String(task.id));
    await step(db, {
      ...complete,
      request: 'the user asked for this change; ran the product and saw it do exactly that',
      guides: ['lane'],
      files: [],
      evidence: 're-checked it myself against the artifact',
    });
    expect((await readTask(db, child)).state).toBe('done');
    // …and with the round finished it comes back to whoever is spawned next, to gather the result
    // and either file another round or finish.
    expect(String((await nextLeaf(db))?.id)).toBe(String(task.id));
  });

  it('releases the parent on split too — a parent with open children cannot be held', async () => {
    process.env.HARNESS_WORKER = 'task';
    const task = await seedTask(db);
    const sid = shortId(task.id);
    await step(db, { page: 'start', task: sid });
    const done = await split(db, sid, [
      { title: 'the first ask', verify: 'its own check passes' },
      { title: 'the second ask', verify: 'its own check passes' },
    ]);
    expect(done.code).toBe(0);
    expect((await readTask(db, task)).state).toBe('open');
    expect(String((await nextLeaf(db))?.id)).toBe(String((await getChildren(db, task.id))[0].id));
  });

  it("still points the user's own session at the first subtask", async () => {
    delete process.env.HARNESS_WORKER;
    const task = await seedTask(db);
    const sid = shortId(task.id);
    await step(db, { page: 'start', task: sid });
    const done = await split(db, sid, [{ title: 'the only piece', verify: 'its check passes' }]);
    const children = await getChildren(db, task.id);
    expect(done.out.join('\n')).toContain(`{"page":"start","task":"${shortId(children[0].id)}"}`);
    // Released for the same reason either way: a parent with open children is not workable.
    expect((await readTask(db, task)).state).toBe('open');
  });

  it('refuses to hand the validate lane a task from the router', async () => {
    process.env.HARNESS_WORKER = 'validate';
    await seedTask(db, 'a task the validator must not touch');
    const routed = await step(db, { role: 'task' });
    expect(routed.out.join('\n')).toContain('There is no next task for you');
    // The `"role":"task"` router branch CLAIMS what it serves — the refusal has to land before that.
    const [rows] = await db.query<[TaskRecord[]]>('SELECT * FROM task WHERE state = "in_progress"');
    expect(rows ?? []).toHaveLength(0);
  });

  it('refuses a task-less start from the validate lane', async () => {
    process.env.HARNESS_WORKER = 'validate';
    await seedTask(db, 'a task the validator must not touch');
    const started = await step(db, { page: 'start' });
    expect(started.out.join('\n')).toContain('There is no next task for you');
  });

  it('does not name the next task to a validator that just returned its verdict', async () => {
    process.env.HARNESS_WORKER = 'task';
    const task = await seedTask(db);
    await seedTask(db, 'the next task in the pool');
    const complete = {
      page: 'complete',
      task: shortId(task.id),
      request: 'the user asked for this change; ran the product and saw it do exactly that',
      guides: ['lane'],
      files: [],
      evidence: 'built it and ran the check',
      check: 'node -e "process.exit(0)"',
      acChecks: [
        {
          ac: 1,
          checked: 'node -e "process.exit(0)"',
          result: 'exit 0, the row round-tripped',
          reachedFrom: 'src/extension/index.ts activate → code under test',
          accepted: 'ran it from the product entry point and saw it work',
          acceptedBy: 'run',
        },
      ],
    };
    const built = await step(db, complete);
    expect(built.out.join('\n')).toContain('Next in pool');

    process.env.HARNESS_WORKER = 'validate';
    const validated = await step(db, {
      ...complete,
      request: 'the user asked for this change; ran the product and saw it do exactly that',
      guides: ['lane'],
      files: [],
      evidence: 're-ran the check myself',
    });
    expect(validated.code).toBe(0);
    expect((await readTask(db, task)).state).toBe('done');
    expect(validated.out.join('\n')).not.toContain('Next in pool');
  });
});
