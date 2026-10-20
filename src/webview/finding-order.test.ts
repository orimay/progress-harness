import type { Surreal } from 'surrealdb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskRecord } from '../tracker/db/schema.ts';
import { boardTaskOf, relationsOf } from '../extension/guide.ts';
import { ArgvKind } from '../tracker/argv.ts';
import { readBoard } from '../tracker/db/board-read.ts';
import { createMemDb } from '../tracker/db/engine.ts';
import { approveFinding, parkFinding } from '../tracker/db/messages.ts';
import { insertTask } from '../tracker/db/tasks.ts';
import { shortId } from '../tracker/display.ts';
import { runStep } from '../tracker/step.ts';
import { groupTasksForList } from './task-order.ts';

/**
 * USER REPORT (msg 0tm6ouqfc2d1646mlw3u): in another project a new finding was listed after a task
 * that had not started yet. A finding runs before its parent, and the parent before other work, so
 * the board must list it that way.
 */

const NO_EMBED = { embedding: Array.from({ length: 384 }, () => 0) };

let db: Surreal;
beforeEach(async () => {
  ({ db } = await createMemDb(`finding_order_${Date.now()}_${Math.random().toString(36).slice(2)}`));
});
afterEach(async () => {
  await db.close();
});

const mk = (fields: Partial<TaskRecord> & { title: string }): Promise<TaskRecord> =>
  insertTask(db, { summary: fields.title, state: 'open', ...fields } as never, NO_EMBED);

async function openTitles(): Promise<string[] | undefined> {
  const board = await readBoard(db);
  const relations = relationsOf(board.tasks, board.related, board.finishedChildren);
  return groupTasksForList(board.tasks.map(t => boardTaskOf(t, board, relations)))
    .find(g => g.label === 'Open')
    ?.tasks.map(t => t.ask);
}

describe('the board lists a finding before its unstarted parent and other unstarted work', () => {
  it('finding, then parent, then the rest', async () => {
    const other = await mk({ title: 'Other' });
    await mk({ title: 'Other child', parent: other.id });
    const parent = await mk({ title: 'Parent' });
    await mk({ title: 'Finding', parent: parent.id, finding: true });

    expect(await openTitles()).toEqual(['Finding', 'Parent', 'Other child', 'Other']);
  });
});

/**
 * USER REPORT (msg c3xp4jj7hy6nyjo94ot6): a finding parked during the ongoing task was triaged
 * into a top-level task and listed below a long-existing unstarted one.
 */
describe('the board lists a triaged finding before older unstarted work', () => {
  async function step(payload: unknown): Promise<string> {
    const out: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      out.push(args.map(a => String(a)).join(' '));
    });
    await runStep(db, JSON.stringify(payload), ArgvKind.requests);
    log.mockRestore();
    return out.join('\n');
  }

  it('finding of the ongoing task, then the older task', async () => {
    await mk({ title: 'Older' });
    const ongoing = await mk({ title: 'Ongoing', state: 'in_progress' });
    const msg = await parkFinding(db, 'Finding', 'bug', ongoing.id);
    await approveFinding(db, msg.id);
    const message = shortId(msg.id);
    await step({ page: 'triage', message, role: 'triage', acs: ['Finding is done'] });
    const out = await step({
      page: 'triage',
      message,
      role: 'triage',
      ac: 1,
      triage: 'extract',
      ask: 'Finding',
      verify: 'Finding is done',
      summary: 'Finding',
      confirm: true,
    });
    if (!out.includes('AC 1 resolved')) throw new Error(`extract printed no receipt:\n${out}`);

    // The ongoing task heads its own In progress group (msg:sanpyhqka2a8umzrkhe9); among the open
    // work the finding still comes first.
    const open = await openTitles();
    expect(open).toEqual(['Finding', 'Older']);
  });
});
