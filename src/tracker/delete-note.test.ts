import type { Surreal } from 'surrealdb';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskRecord } from './db/schema.ts';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { insertTask } from './db/tasks.ts';
import { shortId } from './display.ts';
import { noteHandle } from './dx-notes.ts';
import { runStep } from './step.ts';

/**
 * `delete-note` — the board's remove control on a context entry (j6z2l7f9fqkzseecrauw).
 */

const ROOT = mkdtempSync(join(tmpdir(), 'harness-delete-note-'));

describe('delete-note', () => {
  let db: Surreal;

  beforeEach(async () => {
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
  });

  async function taskWithNotes(dxNotes: string) {
    const task = await insertTask(
      db,
      { title: 'a task', summary: 'the task under the notes', verify: 'the suite is green' },
      { embedding: new Array<number>(384).fill(0) },
    );
    await db.query('UPDATE $id SET dx_notes = $n', { id: task.id, n: dxNotes });
    const step = (payload: object) =>
      runStep(db, JSON.stringify({ task: shortId(task.id), ...payload }), ArgvKind.requests);
    const notes = async () =>
      (await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id: task.id }))[0]?.[0]?.dx_notes;
    return { step, notes };
  }

  it('removes only the addressed note once confirmed', async () => {
    const { step, notes } = await taskWithNotes('keep me\ndrop me\nkeep me too');
    expect(await step({ page: 'delete-note', note: noteHandle('drop me'), confirm: true })).toBe(0);
    expect(await notes()).toBe('keep me\nkeep me too');
  });

  it('removes nothing without confirm', async () => {
    const { step, notes } = await taskWithNotes('keep me\ndrop me');
    expect(await step({ page: 'delete-note', note: noteHandle('drop me') })).toBe(0);
    expect(await notes()).toBe('keep me\ndrop me');
  });

  it('refuses a note another note is retired into', async () => {
    const governing = noteHandle('the ruling');
    const { step, notes } = await taskWithNotes(`[RETIRED - superseded by ${governing}] old\nthe ruling`);
    expect(await step({ page: 'delete-note', note: governing, confirm: true })).not.toBe(0);
    expect(await notes()).toContain('the ruling');
  });
});
