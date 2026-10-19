import type { RecordId, Surreal } from 'surrealdb';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { appendMessageToTask, approveFinding, parkFinding } from './db/messages.ts';
import { applySchema } from './db/schema.ts';
import { findTaskByShortId, getTask, insertTask } from './db/tasks.ts';
import { shortId } from './display.ts';
import { runStep } from './step.ts';

/**
 * USER RULING (msg mf3yopx5oky7o3yb0rif): a finding is never a root task — it belongs to the user
 * ticket it was found during, at some depth. One test per way a finding used to reach root.
 */

const ROOT = mkdtempSync(join(tmpdir(), 'harness-finding-never-root-'));
const ZERO_EMBEDDING = new Array<number>(384).fill(0);

async function step(db: Surreal, payload: unknown): Promise<string> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return out.join('\n');
}

describe('a finding never sits at root', () => {
  let db: Surreal;

  beforeEach(async () => {
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
  });

  const task = (title: string, parent?: RecordId<'task'>, state: 'archived' | 'done' | 'open' = 'open') =>
    insertTask(db, { title, summary: title, state, ...(parent ? { parent } : {}) }, { embedding: ZERO_EMBEDDING });

  const park = async (text: string, during?: RecordId<'task'>) => {
    const msg = await parkFinding(db, text, 'bug', during);
    await approveFinding(db, msg.id);
    return shortId(msg.id);
  };

  /** Triage extract of a parked finding; returns the output of the confirm call. */
  const extract = async (message: string, text: string) => {
    await step(db, { page: 'triage', message, role: 'triage', acs: [`${text} is done`] });
    return step(db, {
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
  };

  const filed = async (title: string) => {
    const [rows] = await db.query<[{ parent?: RecordId<'task'>; finding?: boolean }[]]>(
      'SELECT parent, finding FROM task WHERE title = $title',
      { title },
    );
    return rows ?? [];
  };

  it('files a finding of an archived task under its nearest live ancestor', async () => {
    const ticket = await task('Ticket');
    const origin = await task('Origin', ticket.id, 'archived');
    const out = await extract(await park('Finding', origin.id), 'Finding');

    expect(out).toContain('AC 1 resolved');
    const [row] = await filed('Finding');
    expect(row.parent?.toString()).toBe(ticket.id.toString());
    expect(row.finding).toBe(true);
  });

  it('files a finding of a wholly archived chain under its origin, reopened', async () => {
    const origin = await task('Origin', undefined, 'archived');
    await extract(await park('Finding', origin.id), 'Finding');

    const [row] = await filed('Finding');
    expect(row.parent?.toString()).toBe(origin.id.toString());
    expect((await getTask(db, origin.id))?.state).toBe('open');
  });

  it('files a finding of a deleted task under the deleted task’s parent', async () => {
    const ticket = await task('Ticket');
    const origin = await task('Origin', ticket.id);
    const message = await park('Finding', origin.id);
    await step(db, { page: 'delete', task: shortId(origin.id), confirm: true });
    expect(await getTask(db, origin.id)).toBeNull();

    await extract(message, 'Finding');
    const [row] = await filed('Finding');
    expect(row.parent?.toString()).toBe(ticket.id.toString());
    expect(row.finding).toBe(true);
  });

  it('refuses to extract a parked finding that has no task to sit under', async () => {
    const out = await extract(await park('Finding'), 'Finding');

    expect(out).not.toContain('AC 1 resolved');
    expect(out).toContain('never filed at root');
    expect(await filed('Finding')).toEqual([]);
  });

  it('refuses a triage worker’s capture of its assigned finding before it opens triage', async () => {
    const ticket = await task('Ticket');
    const message = await park('Finding', ticket.id);
    vi.stubEnv('HARNESS_WORKER', 'triage');
    vi.stubEnv('GUIDE_MESSAGE_ID', `message:${message}`);
    const out = await step(db, {
      page: 'capture',
      ask: 'Finding',
      verify: 'Finding is done',
      summary: 'Finding',
      confirm: true,
      duplicateAction: 'create',
    });
    vi.unstubAllEnvs();

    expect(out).toContain('capture files at ROOT');
    expect(await filed('Finding')).toEqual([]);
  });

  const capture = (text: string) =>
    step(db, { page: 'capture', ask: text, verify: `${text} is done`, summary: text, confirm: true, duplicateAction: 'create' });

  it('files a task worker’s capture as a finding of the task it runs on', async () => {
    const ticket = await task('Ticket');
    const origin = await task('Origin', ticket.id);
    vi.stubEnv('HARNESS_WORKER', 'task');
    vi.stubEnv('GUIDE_TASK_ID', shortId(origin.id));
    await capture('Finding');
    vi.unstubAllEnvs();

    const [row] = await filed('Finding');
    expect(row.parent?.toString()).toBe(origin.id.toString());
    expect(row.finding).toBe(true);
  });

  it('files a task worker’s capture under the nearest live ancestor of an archived task', async () => {
    const ticket = await task('Ticket');
    const origin = await task('Origin', ticket.id, 'archived');
    vi.stubEnv('HARNESS_WORKER', 'task');
    vi.stubEnv('GUIDE_TASK_ID', `task:${shortId(origin.id)}`);
    await capture('Finding');
    vi.unstubAllEnvs();

    const [row] = await filed('Finding');
    expect(row.parent?.toString()).toBe(ticket.id.toString());
    expect(row.finding).toBe(true);
  });

  it('keeps a capture made outside any task run at root', async () => {
    vi.stubEnv('HARNESS_WORKER', '');
    vi.stubEnv('GUIDE_TASK_ID', '');
    await capture('Loose');
    vi.unstubAllEnvs();

    const [row] = await filed('Loose');
    expect(row.parent).toBeUndefined();
    expect(row.finding).toBeFalsy();
  });

  it('refuses to move a finding to root', async () => {
    const ticket = await task('Ticket');
    const finding = await insertTask(
      db,
      { title: 'Finding', summary: 'Finding', state: 'open', parent: ticket.id, finding: true },
      { embedding: ZERO_EMBEDDING },
    );
    const out = await step(db, { page: 'move', task: shortId(finding.id), parent: null, confirm: true });

    expect(out).toContain('was NOT moved');
    expect((await getTask(db, finding.id))?.parent?.toString()).toBe(ticket.id.toString());
  });

  it('refuses any write that makes a task a root finding', async () => {
    const ticket = await task('Ticket');
    const finding = await insertTask(
      db,
      { title: 'Finding', summary: 'Finding', state: 'open', parent: ticket.id, finding: true },
      { embedding: ZERO_EMBEDDING },
    );
    await expect(db.query('UPDATE $id SET parent = NONE', { id: finding.id })).rejects.toThrow(
      /never sits at root/,
    );
    await expect(
      db.query("CREATE task SET title = 'x', summary = 'x', state = 'open', finding = true, embedding = $e", {
        e: ZERO_EMBEDDING,
      }),
    ).rejects.toThrow(/never sits at root/);
  });

  it('re-homes a root task born from a parked finding on connect', async () => {
    const ticket = await task('Ticket');
    const origin = await task('Origin', ticket.id, 'archived');
    const msg = await parkFinding(db, 'Finding', 'bug', origin.id);
    const legacy = await task('Finding', undefined, 'done');
    await appendMessageToTask(db, legacy.id, msg.id, { markProcessed: false });

    await applySchema(db);
    const row = await getTask(db, legacy.id);
    expect(row?.parent?.toString()).toBe(ticket.id.toString());
    expect(row?.finding).toBe(true);
    expect((await findTaskByShortId(db, shortId(ticket.id)))?.state).toBe('open');
  });
});
