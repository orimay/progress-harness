import type { Surreal } from 'surrealdb';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { insertMessage } from './db/messages.ts';
import { shortId } from './db/schema.ts';
import { listAllTasks } from './db/tasks.ts';
import { runStep } from './step.ts';

/**
 * A TASK IS ABOUT THE FOLDER ITS TRACKER LIVES IN (`fjnij8v89hh6c57c0b8u`).
 *
 * A triage worker in a sibling app's tracker filed a comments-view complaint against the
 * progress-harness panel, naming `tools/progress-harness/...` files that do not exist under
 * that app's root; the task's worker then had to ask the user which app was meant. Triage
 * and capture refuse a `files` entry missing under the project root, so such a task is never
 * written.
 */

const ROOT = mkdtempSync(join(tmpdir(), 'harness-notes-app-root-'));
const HARNESS_FILE = 'tools/progress-harness/src/webview/components/TaskRow.vue';
const APP_FILE = 'apps/notes/app/features/comments/ui/TaskComments.vue';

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

beforeEach(async () => {
  process.env.GUIDE_PROJECT_ROOT = ROOT;
  mkdirSync(join(ROOT, 'apps/notes/app/features/comments/ui'), { recursive: true });
  writeFileSync(join(ROOT, APP_FILE), 'x');
  ({ db } = await createMemDb());
});

afterEach(async () => {
  await db.close();
  vi.restoreAllMocks();
});

async function extract(files: string[]): Promise<{ code: number; out: string }> {
  const msgSid = shortId(
    (await insertMessage(db, 'i switched to comments from task view and im completely lost')).id,
  );
  const ac = 'The comments view names the task and has one way back to it';
  await step({ page: 'triage', message: msgSid, role: 'triage', acs: [ac] });
  return step({
    page: 'triage',
    message: msgSid,
    role: 'triage',
    ac: 1,
    triage: 'extract',
    ask: 'Make the comments view orientable',
    verify: 'A test covers task → comments → back',
    summary: 'Comments view: task context and back control',
    files,
    confirm: true,
  });
}

describe('triage and capture refuse files that are not under the project root', () => {
  it('triage extract refuses a harness path from another folder and writes no task', async () => {
    const res = await extract([HARNESS_FILE]);
    expect(res.code).not.toBe(0);
    expect(res.out).toContain(HARNESS_FILE);
    expect(res.out).toContain(ROOT);
    expect(res.out).not.toMatch(/which app/i);
    expect(await listAllTasks(db)).toEqual([]);
  });

  it('triage extract files the task when its files exist under the root', async () => {
    const res = await extract([APP_FILE]);
    expect(res.code).toBe(0);
    expect((await listAllTasks(db)).map(t => t.files)).toEqual([[APP_FILE]]);
  });

  it('capture refuses a missing path and writes no task', async () => {
    const res = await step({
      page: 'capture',
      ask: 'Make the comments view orientable',
      verify: 'A test covers task → comments → back',
      summary: 'Comments view: task context and back control',
      files: [HARNESS_FILE],
      confirm: true,
      ignoreDuplicates: true,
    });
    expect(res.code).not.toBe(0);
    expect(res.out).toContain(HARNESS_FILE);
    expect(await listAllTasks(db)).toEqual([]);
  });
});
