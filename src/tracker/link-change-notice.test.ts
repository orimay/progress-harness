import type { Surreal } from 'surrealdb';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskRecord } from './db/schema.ts';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { insertMessage } from './db/messages.ts';
import { shortId } from './db/schema.ts';
import { insertTask } from './db/tasks.ts';
import { runStep } from './step.ts';

/**
 * A TRIAGE LINK TELLS THE HOLDER ONLY WHAT IS NEW, ONCE PER MESSAGE.
 *
 * Audit 2026-10-24: a worker's start page showed the same "msg:… was linked to this task while
 * you were working it … New AC" line three times, though the message's criteria were already the
 * task's, and `complete` then demanded `acknowledgeReview` for nothing new.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-link-notice-root-'));
const OWNED = 'the suite is green';

let db: Surreal;

async function step(payload: unknown): Promise<{ code: number; out: string }> {
  const lines: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    lines.push(args.map(a => String(a)).join(' '));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, out: lines.join('\n') };
}

async function readTask(task: TaskRecord): Promise<TaskRecord> {
  const [rows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id: task.id });
  return rows[0];
}

async function heldTask(): Promise<TaskRecord> {
  const task = await insertTask(
    db,
    { title: 'a task a worker holds', summary: 'held task', verify: OWNED, acs: [OWNED] },
    { embedding: ZERO_EMBEDDING },
  );
  await db.query("UPDATE $id SET state = 'in_progress'", { id: task.id });
  return task;
}

async function linkAll(task: TaskRecord, text: string, acs: string[]): Promise<string> {
  const msgSid = shortId((await insertMessage(db, text)).id);
  await step({ page: 'triage', message: msgSid, role: 'triage', acs });
  for (let ac = 1; ac <= acs.length; ac++) {
    const res = await step({
      page: 'triage',
      message: msgSid,
      role: 'triage',
      ac,
      triage: 'link',
      tasks: [shortId(task.id)],
    });
    expect(res.code).toBe(0);
  }
  expect((await step({ page: 'triage', message: msgSid, role: 'triage', triage: 'done' })).code).toBe(0);
  return msgSid;
}

beforeEach(async () => {
  process.env.GUIDE_PROJECT_ROOT = ROOT;
  ({ db } = await createMemDb());
});

afterEach(async () => {
  await db.close();
  vi.restoreAllMocks();
});

describe('triage link change notice', () => {
  it('stays silent when every linked AC restates one the task already owes', async () => {
    const task = await heldTask();
    await linkAll(task, 'please make sure the suite is green', [OWNED]);

    const after = await readTask(task);
    expect(after.change_notice ?? '').toBe('');
    expect(after.pending_review ?? false).toBe(false);
  });

  it('names a message once however many new ACs it links', async () => {
    const task = await heldTask();
    const msgSid = await linkAll(task, 'add a dark theme and a font picker', [
      'the settings page offers a dark theme',
      'the settings page offers a font picker',
    ]);

    const after = await readTask(task);
    const notice = after.change_notice ?? '';
    expect(notice.split(`msg:${msgSid}`).length - 1).toBe(1);
    expect(after.pending_review).toBe(true);
  });

  it('still names each of two messages', async () => {
    const task = await heldTask();
    const a = await linkAll(task, 'add a dark theme', ['the settings page offers a dark theme']);
    const b = await linkAll(task, 'add a font picker', ['the settings page offers a font picker']);

    const notice = (await readTask(task)).change_notice ?? '';
    expect(notice).toContain(`msg:${a}`);
    expect(notice).toContain(`msg:${b}`);
  });
});
