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
import { rankTopicsFor } from './db/topics.ts';
import { shortId } from './display.ts';
import { runStep } from './step.ts';

vi.mock('./db/topics.ts', async importOriginal => ({
  ...(await importOriginal<typeof import('./db/topics.ts')>()),
  rankTopicsFor: vi.fn(),
}));

/**
 * A NOTE THAT LANDED IS A NOTE THAT LANDED (2zt87kpw4ycj6iocdeyl).
 *
 * The dashboard's add-context box puts the typed words back whenever `enrich` exits non-zero. In
 * the extension host the topic-index pointer read, which runs AFTER the note is written, threw —
 * so the page exited 1, the saved note looked refused, and the box refilled.
 */

const ROOT = mkdtempSync(join(tmpdir(), 'harness-enrich-after-write-'));

describe('enrich when the topic pointer read fails after the write', () => {
  let db: Surreal;

  beforeEach(async () => {
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
    vi.mocked(rankTopicsFor).mockRejectedValue(new Error('topic read failed'));
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
  });

  it('exits 0 with the note saved', async () => {
    const task = await insertTask(
      db,
      { title: 'a task', summary: 'the task under the note', verify: 'the suite is green' },
      { embedding: new Array<number>(384).fill(0) },
    );
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    CLI.caller = 'user';
    const code = await runStep(
      db,
      JSON.stringify({ page: 'enrich', task: shortId(task.id), note: 'the box must clear', fromUser: true }),
      ArgvKind.requests,
    ).finally(() => {
      CLI.caller = 'agent';
    });
    const [rows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id: task.id });
    expect(code).toBe(0);
    expect(rows?.[0]?.dx_notes).toContain('the box must clear');
  });
});
