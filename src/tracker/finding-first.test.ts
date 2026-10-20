import type { RecordId, Surreal } from 'surrealdb';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { boardTaskOf, relationsOf } from '../extension/guide.ts';
import { ArgvKind } from './argv.ts';
import { readBoard } from './db/board-read.ts';
import { createMemDb } from './db/engine.ts';
import { approveFinding, parkFinding } from './db/messages.ts';
import { findTaskByShortId, nextLeaf } from './db/tasks.ts';
import { shortId } from './display.ts';
import { runStep } from './step.ts';

/**
 * USER RULING (msg h2enhrpjtm2m3ijqyd5z): a finding is filed as a child task of the task being
 * worked, marked as a finding. Findings run first, then the parent's other children, then the
 * parent, then all other work.
 */

const ROOT = mkdtempSync(join(tmpdir(), 'harness-finding-first-root-'));

async function step(db: Surreal, payload: unknown): Promise<string> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return out.join('\n');
}

async function capture(db: Surreal, title: string): Promise<string> {
  const out = await step(db, {
    page: 'capture',
    ask: title,
    verify: `${title} is done`,
    summary: title,
    checkDuplicates: false,
    confirm: true,
  });
  const id = /✓ filed (\w+)/.exec(out)?.[1];
  if (!id) throw new Error(`capture printed no receipt:\n${out}`);
  return id;
}

async function extend(db: Surreal, parent: string, title: string, finding?: boolean) {
  const out = await step(db, {
    page: 'extend',
    task: parent,
    ask: title,
    verify: `${title} is done`,
    ...(finding ? { finding: true } : {}),
  });
  if (!out.includes('✓ extended')) throw new Error(`extend printed no receipt:\n${out}`);
}

/** The router, replayed: each pick finished before the next question. */
async function served(db: Surreal): Promise<string[]> {
  const titles: string[] = [];
  for (let pick = await nextLeaf(db); pick; pick = await nextLeaf(db)) {
    titles.push(pick.title);
    await db.query("UPDATE $id SET state = 'done'", { id: pick.id });
  }
  return titles;
}

describe('findings are marked and served first', () => {
  let db: Surreal;
  let savedRoot: string | undefined;
  let savedLane: string | undefined;

  beforeEach(async () => {
    savedRoot = process.env.GUIDE_PROJECT_ROOT;
    savedLane = process.env.HARNESS_WORKER;
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    // Inherited from a harness worker, `extend` would hand the parent back itself.
    delete process.env.HARNESS_WORKER;
    ({ db } = await createMemDb(`finding_${Date.now()}_${Math.random().toString(36).slice(2)}`));
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
    if (savedRoot === undefined) delete process.env.GUIDE_PROJECT_ROOT;
    else process.env.GUIDE_PROJECT_ROOT = savedRoot;
    if (savedLane === undefined) delete process.env.HARNESS_WORKER;
    else process.env.HARNESS_WORKER = savedLane;
  });

  it('serves findings, then other children, then the parent, then other work', async () => {
    const parent = await capture(db, 'Parent');
    await capture(db, 'Other');
    await step(db, { page: 'start', task: parent });
    await extend(db, parent, 'Child plain');
    await extend(db, parent, 'Finding one', true);
    await extend(db, parent, 'Finding two', true);
    await step(db, { page: 'state', task: parent, to: 'open' });

    expect(await served(db)).toEqual([
      'Finding one',
      'Finding two',
      'Child plain',
      'Parent',
      'Other',
    ]);
  });

  it('serves a finding under an unstarted parent before other unstarted work', async () => {
    const other = await capture(db, 'Other');
    await extend(db, other, 'Other child');
    const parent = await capture(db, 'Parent');
    await extend(db, parent, 'Finding', true);

    // The parent keeps its place once the finding is done: then the parent, then other work.
    expect(await served(db)).toEqual(['Finding', 'Parent', 'Other child', 'Other']);
  });

  it('serves a finding under a running parent before other unstarted work', async () => {
    await capture(db, 'Other');
    const parent = await capture(db, 'Parent');
    await step(db, { page: 'start', task: parent });
    await extend(db, parent, 'Finding', true);

    expect(await served(db)).toEqual(['Finding', 'Other']);
  });

  /**
   * USER REPORT (msg c3xp4jj7hy6nyjo94ot6): a finding parked while a task ran was triaged into a
   * plain top-level task, queued behind a long-existing unstarted one. Triage files it as a
   * finding under the task it was found during, so it runs before that task and all other work.
   */
  async function triageFinding(db: Surreal, during: string, text: string, parked?: RecordId<'message'>) {
    let id = parked;
    if (!id) {
      const task = await findTaskByShortId(db, during);
      id = (await parkFinding(db, text, 'bug', task!.id)).id;
      await approveFinding(db, id);
    }
    const message = shortId(id);
    await step(db, { page: 'triage', message, role: 'triage', acs: [`${text} is done`] });
    const out = await step(db, {
      page: 'triage',
      message,
      role: 'triage',
      ac: 1,
      triage: 'extract',
      ask: text,
      verify: `${text} is done`,
      summary: text,
      confirm: true,
    });
    if (!out.includes('AC 1 resolved')) throw new Error(`extract printed no receipt:\n${out}`);
    await step(db, { page: 'triage', message, role: 'triage', triage: 'done' });
  }

  it('files a triaged finding under the running task it was found during, ahead of older work', async () => {
    await capture(db, 'Older');
    const ongoing = await capture(db, 'Ongoing');
    await step(db, { page: 'start', task: ongoing });
    await triageFinding(db, ongoing, 'Finding');

    const board = await readBoard(db);
    const finding = board.tasks.find(t => t.title === 'Finding');
    expect(finding?.finding).toBe(true);
    expect(shortId(finding!.parent!)).toBe(ongoing);
    expect(await served(db)).toEqual(['Finding', 'Older']);
  });

  /**
   * USER REPORT (msg emlwiugftlk3l8t8jqr6): the triage worker holding a parked finding filed it
   * with `capture`, which put it at root, unlinked and unmarked, behind the parent's other work.
   * The worker is refused there and sent to the triage verdict, which files it first inside.
   */
  it("refuses a triage worker's capture of the finding it holds, so it lands first inside its parent", async () => {
    const savedLane = process.env.GUIDE_LANE;
    process.env.GUIDE_LANE = 'finding-first-triage-lane';
    try {
      await capture(db, 'Older');
      const parent = await capture(db, 'Parent');
      await step(db, { page: 'start', task: parent });
      await extend(db, parent, 'Child plain');
      const msg = await parkFinding(db, 'Finding', 'bug', (await findTaskByShortId(db, parent))!.id);
      await approveFinding(db, msg.id);
      await step(db, { page: 'triage', message: shortId(msg.id), role: 'triage' });

      process.env.HARNESS_WORKER = 'triage';
      const refused = await step(db, {
        page: 'capture',
        ask: 'Finding',
        verify: 'Finding is done',
        summary: 'Finding',
        checkDuplicates: false,
        confirm: true,
      });
      delete process.env.HARNESS_WORKER;
      expect(refused).not.toContain('✓ filed');
      expect(refused).toContain(`msg:${shortId(msg.id)}`);
      expect(refused).toContain(`child of task ${parent}`);

      await triageFinding(db, parent, 'Finding', msg.id);
      const finding = (await readBoard(db)).tasks.filter(t => t.title === 'Finding');
      expect(finding).toHaveLength(1);
      expect(finding[0].finding).toBe(true);
      expect(shortId(finding[0].parent!)).toBe(parent);
      expect(await served(db)).toEqual(['Finding', 'Child plain', 'Older']);
    } finally {
      if (savedLane === undefined) delete process.env.GUIDE_LANE;
      else process.env.GUIDE_LANE = savedLane;
    }
  });

  it('reopens a task finished before its finding was triaged, and serves the finding first', async () => {
    await capture(db, 'Older');
    const ongoing = await capture(db, 'Ongoing');
    await db.query("UPDATE $id SET state = 'done'", {
      id: (await findTaskByShortId(db, ongoing))!.id,
    });
    await triageFinding(db, ongoing, 'Finding');

    expect(await served(db)).toEqual(['Finding', 'Ongoing', 'Older']);
  });

  it('marks a finding on the board, and only a finding', async () => {
    const parent = await capture(db, 'Parent');
    const receipt = await step(db, {
      page: 'extend',
      task: parent,
      ask: 'Finding',
      verify: 'Finding is done',
      finding: true,
    });
    expect(receipt).toContain('✓ extended');
    expect(receipt).toContain('finding');
    await extend(db, parent, 'Child plain');

    const board = await readBoard(db);
    const relations = relationsOf(board.tasks, board.related, board.finishedChildren);
    const rows = board.tasks.map(t => boardTaskOf(t, board, relations));
    const mark = Object.fromEntries(rows.map(r => [r.ask, r.finding]));
    expect(mark).toEqual({ 'Parent': undefined, 'Finding': true, 'Child plain': undefined });
  });
});

/**
 * USER RULING (msg n9b6vi9bizns6bxt9ye7): findings are not task context; otherwise they behave
 * exactly like child tasks. Only the mark and the serve-first order set them apart.
 */
describe('a finding is a plain child task, minus the context', () => {
  let db: Surreal;
  let savedRoot: string | undefined;
  let savedLane: string | undefined;

  beforeEach(async () => {
    savedRoot = process.env.GUIDE_PROJECT_ROOT;
    savedLane = process.env.HARNESS_WORKER;
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    delete process.env.HARNESS_WORKER;
    ({ db } = await createMemDb(`finding_ctx_${Date.now()}_${Math.random().toString(36).slice(2)}`));
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
    if (savedRoot === undefined) delete process.env.GUIDE_PROJECT_ROOT;
    else process.env.GUIDE_PROJECT_ROOT = savedRoot;
    if (savedLane === undefined) delete process.env.HARNESS_WORKER;
    else process.env.HARNESS_WORKER = savedLane;
  });

  async function finish(title: string) {
    await db.query("UPDATE task SET state = 'done' WHERE title = $title", { title });
  }

  it("leaves a finding out of its parent's brief, and lists it on show", async () => {
    const parent = await capture(db, 'Parent');
    await step(db, { page: 'start', task: parent });
    await extend(db, parent, 'Child plain');
    await extend(db, parent, 'Finding kid', true);
    await finish('Child plain');
    await finish('Finding kid');

    const briefs = [
      await step(db, { page: 'work', task: parent }),
      await step(db, { page: 'start', task: parent }),
      await step(db, { page: 'start', task: parent, qualityReview: 'polished' }),
    ];
    for (const brief of briefs) {
      expect(brief).toContain('Subtasks: 1');
      expect(brief).toContain('Child plain');
      expect(brief).not.toContain('Finding kid');
    }
    const shown = await step(db, { page: 'show', task: parent });
    expect(shown).toContain('Subtasks: 2');
    expect(shown).toContain('Finding kid');
  });

  /** One parent with one child, walked through start, complete and the child's own completion. */
  async function walk(finding: boolean): Promise<string[]> {
    const parent = await capture(db, finding ? 'Parent F' : 'Parent P');
    await extend(db, parent, finding ? 'Kid F' : 'Kid P', finding);
    const kid = (await nextLeaf(db))!;
    const seen = [
      kid.title,
      (await step(db, { page: 'start', task: parent })).includes('Quality gate') ? 'gate' : 'no gate',
      // An open child blocks the parent the same way, whatever its mark.
      /\[(\w+)\]/.exec(await step(db, { page: 'show', task: parent }))![1],
    ];
    await finish(kid.title);
    seen.push((await nextLeaf(db))!.title);
    await finish((await nextLeaf(db))!.title);
    return seen.map(s => s.replace(/ [FP]$/, ''));
  }

  it('runs, blocks and frees its parent exactly like a plain child', async () => {
    const plain = await walk(false);
    const finding = await walk(true);
    expect(plain).toEqual(['Kid', 'gate', 'blocked', 'Parent']);
    expect(finding).toEqual(plain);
  });
});
