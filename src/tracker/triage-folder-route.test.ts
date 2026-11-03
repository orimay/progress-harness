import type { Surreal } from 'surrealdb';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import {
  FULFILLED_COUNT_QUERY,
  UNFULFILLED_COUNT_QUERY,
  insertMessage,
} from './db/messages.ts';
import type { MessageRecord, TaskRecord } from './db/schema.ts';
import { shortId } from './db/schema.ts';
import { folderStore, runStep } from './step.ts';

/**
 * TRIAGE ROUTES EACH CRITERION TO ITS FOLDER. A criterion extracted with `"folder"` naming another
 * tracked folder lands there: one copy of the message per folder holding only that folder's
 * criteria, the task filed under the copy, and the original marking the criterion transferred
 * with a link to the copy. A folder with no tracker gets a local task, no question asked.
 */

const HERE = mkdtempSync(join(tmpdir(), 'harness-route-here-'));
const WEB = mkdtempSync(join(tmpdir(), 'harness-route-web-'));
const API = mkdtempSync(join(tmpdir(), 'harness-route-api-'));
const BARE = mkdtempSync(join(tmpdir(), 'harness-route-bare-'));
for (const dir of [HERE, WEB, API]) mkdirSync(join(dir, '.guide'), { recursive: true });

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

async function rows<T>(store: Surreal, table: 'message' | 'task'): Promise<T[]> {
  const [r] = await store.query<[T[]]>(`SELECT * FROM ${table} ORDER BY created_at, id`);
  return r ?? [];
}

async function count(query: string): Promise<number> {
  const [r] = await db.query<[{ count: number }[]]>(query);
  return r?.[0]?.count ?? 0;
}

beforeEach(async () => {
  process.env.GUIDE_PROJECT_ROOT = HERE;
  process.env.GUIDE_ENGINE = 'mem';
  ({ db } = await createMemDb());
});

afterEach(async () => {
  await db.close();
  vi.restoreAllMocks();
});

async function triage(acs: string[], folders: (string | undefined)[]) {
  const msg = shortId((await insertMessage(db, `do ${acs.join(', ')}`)).id);
  await step({ page: 'triage', message: msg, role: 'triage', acs });
  const outs: string[] = [];
  for (const [i, folder] of folders.entries()) {
    const res = await step({
      page: 'triage',
      message: msg,
      role: 'triage',
      ac: i + 1,
      triage: 'extract',
      ask: `Build ${acs[i]}`,
      verify: `${acs[i]} works`,
      summary: `Build ${acs[i]}`,
      ...(folder ? { folder } : {}),
      confirm: true,
    });
    expect(res.code).toBe(0);
    outs.push(res.out);
  }
  const done = await step({ page: 'triage', message: msg, role: 'triage', triage: 'done' });
  outs.push(done.out);
  return { msg, out: outs.join('\n') };
}

describe('triage routes each criterion to the folder it belongs to', () => {
  it('leaves one copy per tracked folder holding only its criteria and tasks, linked from the original', async () => {
    const acs = ['web login', 'api token', 'web logout', 'local docs'];
    const { msg } = await triage(acs, [WEB, API, WEB, undefined]);

    const [original] = (await rows<MessageRecord>(db, 'message')).filter(m => shortId(m.id) === msg);
    expect(original?.acs).toEqual(acs);
    expect(original?.transferred_at).toBeUndefined();
    const web = await folderStore(WEB);
    const api = await folderStore(API);
    const webMsgs = await rows<MessageRecord>(web, 'message');
    const apiMsgs = await rows<MessageRecord>(api, 'message');
    expect(webMsgs.map(m => m.acs)).toEqual([['web login', 'web logout']]);
    expect(apiMsgs.map(m => m.acs)).toEqual([['api token']]);
    expect(original?.transferred).toEqual([
      { ac: 1, folder: WEB, copy: String(webMsgs[0]!.id) },
      { ac: 2, folder: API, copy: String(apiMsgs[0]!.id) },
      { ac: 3, folder: WEB, copy: String(webMsgs[0]!.id) },
    ]);

    const webTasks = await rows<TaskRecord>(web, 'task');
    expect(webTasks.map(t => t.acs)).toEqual([['web login'], ['web logout']]);
    expect(webTasks.every(t => String(t.messages) === String(webMsgs[0]!.id))).toBe(true);
    expect((await rows<TaskRecord>(api, 'task')).map(t => t.acs)).toEqual([['api token']]);
    expect((await rows<TaskRecord>(db, 'task')).map(t => t.acs)).toEqual([['local docs']]);
  });

  it('files a criterion for a folder with no tracker as a local task, without a question', async () => {
    const { out } = await triage(['bare fix'], [BARE]);
    const tasks = await rows<TaskRecord>(db, 'task');
    expect(tasks.map(t => t.acs)).toEqual([['bare fix']]);
    expect(tasks[0]?.dx_notes).toContain(BARE);
    expect(out).not.toMatch(/"page":"question"/);
    const [m] = await rows<MessageRecord>(db, 'message');
    expect(m?.transferred).toBeUndefined();
  });

  it('reads a message whose criteria all moved as transferred, never fulfilled', async () => {
    await triage(['web a', 'api b'], [WEB, API]);
    const [m] = await rows<MessageRecord>(db, 'message');
    expect(m?.transferred_at).toBeDefined();
    expect(m?.processed_at).toBeDefined();
    expect(await rows<TaskRecord>(db, 'task')).toEqual([]);
    expect(await count(FULFILLED_COUNT_QUERY)).toBe(0);
    expect(await count(UNFULFILLED_COUNT_QUERY)).toBe(0);
  });
});
