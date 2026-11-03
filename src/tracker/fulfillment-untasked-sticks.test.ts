import type { Surreal } from 'surrealdb';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MessageRecord } from './db/schema.ts';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { insertMessage, markMessageProcessed, requeueUntaskedMessages } from './db/messages.ts';
import { shortId } from './display.ts';
import { runStep } from './step.ts';

/**
 * A confirmed `fulfilled: true` verdict on a message whose tasks are gone (deleted as obsolete)
 * must survive `requeueUntaskedMessages`. It wrote no `verdict_by`, so the next sweep put every
 * such message back in triage with `addressed_at` cleared — measured 2026-11-03 on 34 messages.
 */

const ROOT = mkdtempSync(join(tmpdir(), 'harness-fulfillment-untasked-root-'));

async function step(db: Surreal, payload: unknown): Promise<{ code: number; out: string }> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, out: out.join('\n') };
}

describe('fulfilling a message whose tasks were deleted', () => {
  let db: Surreal;
  let msg: MessageRecord;

  beforeEach(async () => {
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
    msg = await insertMessage(db, 'build feature X');
    await db.query("UPDATE $id SET acs = ['it works']", { id: msg.id });
    await markMessageProcessed(db, msg.id);
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
  });

  it('stays addressed through the untasked requeue sweep', async () => {
    const { code, out } = await step(db, {
      page: 'fulfillment',
      message: shortId(msg.id),
      fulfilled: true,
      confirm: true,
      reason: 'its task was verified obsolete and deleted',
    });
    expect(out).toContain('addressed');
    expect(code).toBe(0);

    expect(await requeueUntaskedMessages(db)).toEqual([]);
    const [rows] = await db.query<[MessageRecord[]]>('SELECT addressed_at FROM $id', { id: msg.id });
    expect(rows?.[0]?.addressed_at).toBeDefined();
  });
});
