import type { Surreal } from 'surrealdb';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MessageRecord } from './db/schema.ts';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import {
  appendMessageToTask,
  insertMessage,
  markMessageProcessed,
  saveMessageAcs,
  UNTASKED_REQUEUE_REASON,
} from './db/messages.ts';
import { insertTask } from './db/tasks.ts';
import { shortId } from './display.ts';
import { runStep } from './step.ts';

/**
 * A MESSAGE WITH CRITERIA BUT NO LINKED TASK IS NOT TRIAGED (task fsavk1dbv5sufn6fsirl).
 *
 * msg u0zefopomnuoztg5z8vw left the queue carrying an AC board and no task for the feature it
 * asked for. The router now serves such a message back to triage with a line saying why; a
 * message closed by an explicit zero-work verdict stays out. Asserted on the rows and the page.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);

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

async function read(m: MessageRecord): Promise<MessageRecord> {
  const [rows] = await db.query<[MessageRecord[]]>('SELECT * FROM $id', { id: m.id });
  return rows![0]!;
}

/** A processed message with an AC board — the shape msg u0zefopomnuoztg5z8vw was left in. */
async function processedWithAcs(text: string): Promise<MessageRecord> {
  const m = await insertMessage(db, text);
  await saveMessageAcs(db, m.id, ['The Harness shows topic rules and lets me add one']);
  await markMessageProcessed(db, m.id);
  return m;
}

beforeEach(async () => {
  ({ db } = await createMemDb());
});

describe('untasked messages are requeued for triage', () => {
  it('serves a processed message with criteria and no linked task back to triage, saying why', async () => {
    const m = await processedWithAcs('add a harness UI for topic rules');
    const page = await step({ role: 'triage' });
    expect(page.code).toBe(0);
    expect((await read(m)).processed_at).toBeUndefined();
    expect(page.out).toContain(`msg:${shortId(m.id)}`);
    expect(page.out).toContain(UNTASKED_REQUEUE_REASON);
  });

  it('leaves a message with a linked task alone', async () => {
    const m = await processedWithAcs('add a harness UI for topic rules');
    const task = await insertTask(
      db,
      { title: 'topic rules UI', summary: 'topic rules UI', verify: 'the UI shows' },
      { embedding: ZERO_EMBEDDING },
    );
    await appendMessageToTask(db, task.id, m.id);
    await step({ role: 'triage' });
    expect((await read(m)).processed_at).toBeDefined();
  });

  it('keeps a message closed by an explicit zero-work verdict out of the queue', async () => {
    const m = await insertMessage(db, 'thanks, looks good');
    await saveMessageAcs(db, m.id, ['a board stated before the verdict']);
    const verdict = await step({
      page: 'triage',
      message: shortId(m.id),
      role: 'triage',
      acs: [],
      no_work: true,
      reason: 'an acknowledgement, no ask',
    });
    expect(verdict.code).toBe(0);
    expect((await read(m)).processed_at).toBeDefined();
    const page = await step({ role: 'triage' });
    expect((await read(m)).processed_at).toBeDefined();
    expect(page.out).not.toContain(UNTASKED_REQUEUE_REASON);
  });

  it('refuses "done" on a message whose criteria no task carries', async () => {
    const m = await insertMessage(db, 'add a harness UI for topic rules');
    const sid = shortId(m.id);
    await step({ page: 'triage', message: sid, role: 'triage', acs: ['The Harness shows topic rules'] });
    const done = await step({
      page: 'triage',
      message: sid,
      role: 'triage',
      triage: 'done',
      resolved: [1],
      confirm: true,
    });
    expect(done.code).not.toBe(0);
    expect(done.out).toContain('no linked task');
    expect((await read(m)).processed_at).toBeUndefined();
  });
});
