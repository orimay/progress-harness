import type { Surreal } from 'surrealdb';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ClaudeNoteRecord, TaskRecord } from './db/schema.ts';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { insertTask } from './db/tasks.ts';
import { shortId } from './display.ts';
import { runStep } from './step.ts';

/**
 * ONE ASK, ONE NOTE. Task u8alffegotos3xqovmsx: three Answers-tab notes (nvpw2d7, ncmad5l,
 * nwdokgg) answered one ask on task 9ptvq77m19ax5z6vxd5g, each worded differently, because the
 * note page took every repeat as a new note.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-note-duplicate-root-'));

async function step(db: Surreal, payload: unknown): Promise<{ code: number; out: string }> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  try {
    const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
    return { code, out: out.join('\n') };
  } finally {
    log.mockRestore();
  }
}

async function notesOn(db: Surreal, task: TaskRecord): Promise<ClaudeNoteRecord[]> {
  const [rows] = await db.query<[ClaudeNoteRecord[]]>('SELECT * FROM claude_note WHERE task = $task', {
    task: task.id,
  });
  return rows ?? [];
}

describe('note page refuses a duplicate ask on the same task', () => {
  let db: Surreal;
  let task: TaskRecord;
  let sid: string;
  let prevRoot: string | undefined;

  beforeEach(async () => {
    prevRoot = process.env.GUIDE_PROJECT_ROOT;
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
    task = await insertTask(
      db,
      { title: 'audit task', summary: 'audit', verify: 'done' },
      { embedding: ZERO_EMBEDDING },
    );
    sid = shortId(task.id);
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
    if (prevRoot === undefined) delete process.env.GUIDE_PROJECT_ROOT;
    else process.env.GUIDE_PROJECT_ROOT = prevRoot;
  });

  it('refuses the same ask twice, naming the existing note, even with confirm', async () => {
    const first = await step(db, { page: 'note', task: sid, ask: 'Why does item 4 exist?', answer: 'Because.' });
    expect(first.code).toBe(0);
    const [existing] = await notesOn(db, task);
    const existingId = shortId(existing!.id);

    const again = await step(db, { page: 'note', task: sid, ask: '  why does item 4   exist? ', answer: 'Again.', confirm: true });
    expect(again.code).toBe(1);
    expect(again.out).toContain(`same ask already on user's board as note [${existingId}]`);
    expect(await notesOn(db, task)).toHaveLength(1);
  });

  it('refuses a reworded ask while a note is on the board, listing it; confirm lets a different ask in', async () => {
    await step(db, { page: 'note', task: sid, ask: 'Explain items 3 and 5', answer: 'They are X.' });
    const [existing] = await notesOn(db, task);

    const reworded = await step(db, { page: 'note', task: sid, ask: 'Explain items 3, 5 in plain words', answer: 'X.' });
    expect(reworded.code).toBe(1);
    expect(reworded.out).toContain(`[${shortId(existing!.id)}] answered: Explain items 3 and 5`);
    expect(reworded.out).toContain('"confirm": true');
    expect(await notesOn(db, task)).toHaveLength(1);

    const different = await step(db, { page: 'note', task: sid, ask: 'Are tags implemented?', answer: 'Yes.', confirm: true });
    expect(different.code).toBe(0);
    expect(await notesOn(db, task)).toHaveLength(2);
  });

  it('control: once the user acknowledges a note, a new ask on the task is accepted', async () => {
    await step(db, { page: 'note', task: sid, ask: 'Explain item 6', answer: 'Y.' });
    const [existing] = await notesOn(db, task);
    expect((await step(db, { page: 'note', noteId: shortId(existing!.id), acknowledge: true })).code).toBe(0);

    const next = await step(db, { page: 'note', task: sid, ask: 'Explain item 6 again', answer: 'Y, longer.' });
    expect(next.code).toBe(0);
    expect(await notesOn(db, task)).toHaveLength(2);
  });

  it('control: notes without a task are not grouped', async () => {
    expect((await step(db, { page: 'note', ask: 'one', answer: 'a' })).code).toBe(0);
    expect((await step(db, { page: 'note', ask: 'two', answer: 'b' })).code).toBe(0);
  });
});
