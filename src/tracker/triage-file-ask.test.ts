import type { Surreal } from 'surrealdb';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { findMessageByShortId, insertMessage } from './db/messages.ts';
import { shortId } from './db/schema.ts';
import { runStep } from './step.ts';

/**
 * A MESSAGE THAT ASKS FOR A TASK CANNOT CLOSE WITHOUT ONE (task hzyvknei8sxb010xpy0s).
 *
 * msg:f0lmx5mag7j8gmyoawz8 and msg:fv3ar477w3q892szba5c asked to make the rules of another task
 * mandatory; triage closed both as "standing rule, filed to topic index" with no task, and the
 * user had to re-ask until a task was filed. Asserted on the message record: it stays open.
 */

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

async function closeAsRule(text: string) {
  const sid = shortId((await insertMessage(db, text)).id);
  const res = await step({
    page: 'triage',
    message: sid,
    role: 'triage',
    acs: [],
    no_work: true,
    reason: 'standing rule, filed to topic index',
    rule: { tags: ['ui'], text: 'Components follow the audit rules\nEvery component follows them.', rule: 'Follow them.' },
  });
  return { res, msg: await findMessageByShortId(db, sid) };
}

beforeEach(async () => {
  ({ db } = await createMemDb());
});

describe('a message asking for a task cannot close as zero work', () => {
  it.each([
    'please file a task about using rules from task:dur4r3ivffwy1z33bdoc to build guidance via harness',
    'Create a task to rename the dock',
    'log a new task for the flaky Switch test',
  ])('refuses an explicit ask: %s', async text => {
    const { res, msg } = await closeAsRule(text);
    expect(res.code).not.toBe(0);
    expect(res.out).toContain('asks for a task');
    expect(msg?.processed_at).toBeFalsy();
  });

  it.each([
    'every component create/update must satisfy all the rules from task:dur4r3ivffwy1z33bdoc',
    'All the rules of task:dur4r3ivffwy1z33bdoc must become mandatory for any component implementation/change',
  ])('refuses a rule that only points at another task: %s', async text => {
    const { res, msg } = await closeAsRule(text);
    expect(res.code).not.toBe(0);
    expect(msg?.processed_at).toBeFalsy();
  });

  it.each([
    'all testing must be black-box only',
    'the task view looks cramped, never mind, it is fine',
    'rules: keep tasks short',
  ])('still closes a plain rule or no-work message: %s', async text => {
    const { res, msg } = await closeAsRule(text);
    expect(res.code).toBe(0);
    expect(msg?.processed_at).toBeTruthy();
  });
});
