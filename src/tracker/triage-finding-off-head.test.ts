import type { Surreal } from 'surrealdb';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { approveFinding, findMessageByShortId, insertMessage, parkFinding } from './db/messages.ts';
import { shortId } from './db/schema.ts';
import { runStep } from './step.ts';

/**
 * A FINDING DOES NOT QUEUE BEHIND A RUNNING TRIAGE WORKER (msg i0oeepcyyew4ej7pw2ku, point 4).
 * The head user message is held by a worker that may run for an hour; an approved finding parked
 * meanwhile is pinned by a second worker and triaged off-head.
 */

let db: Surreal;

async function step(payload: unknown): Promise<{ code: number; out: string }> {
  const lines: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    lines.push(args.map(a => String(a)).join(' '));
  });
  const err = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    lines.push(args.map(a => String(a)).join(' '));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  err.mockRestore();
  return { code, out: lines.join('\n') };
}

let headSid: string;

beforeEach(async () => {
  ({ db } = await createMemDb());
  headSid = shortId((await insertMessage(db, 'user ask the running worker holds')).id);
  // The running worker has the head checked out.
  expect((await step({ page: 'triage', message: headSid, role: 'triage' })).code).toBe(0);
});

async function approvedFinding(text: string): Promise<string> {
  const m = await parkFinding(db, text, 'bug');
  await approveFinding(db, m.id);
  return shortId(m.id);
}

describe('a finding pinned while the head is being triaged', () => {
  it('is triaged off-head and closed, the head untouched', async () => {
    const sid = await approvedFinding('triage run did task work for an hour');
    const res = await step({
      page: 'triage',
      message: sid,
      role: 'triage',
      acs: [],
      no_work: true,
      reason: 'already fixed',
    });
    expect(res.code).toBe(0);
    expect((await findMessageByShortId(db, sid))?.processed_at).toBeDefined();
    expect((await findMessageByShortId(db, headSid))?.processed_at).toBeUndefined();
  });

  it('a user message behind the head is still refused off-head', async () => {
    const later = shortId((await insertMessage(db, 'a later user ask')).id);
    await step({ page: 'triage', message: later, role: 'triage', acs: [], no_work: true, reason: 'x' });
    expect((await findMessageByShortId(db, later))?.processed_at).toBeUndefined();
  });

  it('an unapproved finding is not served', async () => {
    const m = await parkFinding(db, 'not approved yet', 'bug');
    const sid = shortId(m.id);
    await step({ page: 'triage', message: sid, role: 'triage', acs: [], no_work: true, reason: 'x' });
    expect((await findMessageByShortId(db, sid))?.processed_at).toBeUndefined();
  });
});
