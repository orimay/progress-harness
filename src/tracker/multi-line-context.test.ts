import type { Surreal } from 'surrealdb';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskRecord } from './db/schema.ts';
import { ArgvKind } from './argv.ts';
import { CLI } from './cli-env.ts';
import { createMemDb } from './db/engine.ts';
import { insertTask } from './db/tasks.ts';
import { shortId } from './display.ts';
import { taskNotes } from './dx-notes.ts';
import { runStep } from './step.ts';

/**
 * CONTEXT WRITTEN OVER SEVERAL LINES IS ONE ENTRY (30942y7f7udpxhewix57). The user added context
 * in several lines from the board and got it back as separate numbered entries.
 */

const ROOT = mkdtempSync(join(tmpdir(), 'harness-multi-line-context-'));
const CONTEXT = 'First line of context.\nSecond line, same thought.\n\nA third after a blank line.';

describe('multi-line context', () => {
  let db: Surreal;
  let savedRoot: string | undefined;

  beforeEach(async () => {
    savedRoot = process.env.GUIDE_PROJECT_ROOT;
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
    if (savedRoot === undefined) delete process.env.GUIDE_PROJECT_ROOT;
    else process.env.GUIDE_PROJECT_ROOT = savedRoot;
  });

  const step = (payload: object) => runStep(db, JSON.stringify(payload), ArgvKind.requests);
  const all = async () => (await db.query<[TaskRecord[]]>('SELECT * FROM task'))[0] ?? [];

  it('enrich from the board keeps it one note and adds no criteria', async () => {
    const task = await insertTask(
      db,
      { title: 'a task', summary: 'a task', verify: 'the suite is green', acs: ['the suite is green'] },
      { embedding: new Array<number>(384).fill(0) },
    );
    // The board's host runs `enrich` as the user — see `addTaskContext`.
    const prev = CLI.caller;
    CLI.caller = 'user';
    try {
      expect(await step({ page: 'enrich', task: shortId(task.id), note: CONTEXT, fromUser: true })).toBe(0);
    } finally {
      CLI.caller = prev;
    }
    const [row] = await all();
    expect(taskNotes(row?.dx_notes).map(n => n.text)).toEqual([CONTEXT]);
    expect(row?.acs).toEqual(['the suite is green']);
  });

  it('capture constraints stay one note and add no criteria', async () => {
    expect(
      await step({
        page: 'capture',
        ask: 'Do the thing',
        verify: 'the thing is done',
        summary: 'Do the thing',
        constraints: CONTEXT,
        confirm: true,
        ignoreDuplicates: true,
      }),
    ).toBe(0);
    const [row] = await all();
    expect(taskNotes(row?.dx_notes).map(n => n.text)).toEqual([`Constraints: ${CONTEXT}`]);
    expect(row?.acs ?? []).toEqual([]);
  });
});
