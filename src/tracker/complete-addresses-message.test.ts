import type { Surreal } from 'surrealdb';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MessageRecord, TaskRecord } from './db/schema.ts';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { appendMessageToTask, insertMessage, markMessageProcessed } from './db/messages.ts';
import { insertTask } from './db/tasks.ts';
import { shortId } from './display.ts';
import { MACHINE, reviseRecipe } from './recipes/store.ts';
import { runStep } from './step.ts';

/**
 * A message is fulfilled by the machine the moment the LAST task it spawned is completed —
 * no `fulfillment` call (msg:a8ynmokk06qpepjqeety).
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-complete-addresses-root-'));

async function step(db: Surreal, payload: unknown): Promise<{ code: number; out: string }> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, out: out.join('\n') };
}

const complete = (task: string) => ({
  page: 'complete',
  task,
  request: 'the user asked for this change; ran the product and saw it do exactly that',
  guides: ['lane'],
  files: [],
  evidence: 'done',
  check: 'node -e "process.exit(0)"',
  acChecks: [
    {
      ac: 1,
      checked: 'node -e "process.exit(0)"',
      result: 'exit 0, nothing printed',
      reachedFrom: 'src/extension/index.ts activate → code under test',
      accepted: 'ran it from the product entry point and saw it work',
      acceptedBy: 'run',
    },
  ],
});

describe('completing the last task of a message', () => {
  let db: Surreal;
  let msg: MessageRecord;
  let a: string;
  let b: string;

  const addressed = async () => {
    const [rows] = await db.query<[MessageRecord[]]>('SELECT addressed_at FROM $id', {
      id: msg.id,
    });
    return rows?.[0]?.addressed_at;
  };

  beforeEach(async () => {
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
    await reviseRecipe(db, {
      op: 'guide:lane',
      scope: MACHINE,
      body: {
        paths: ['src'],
        carveOut: false,
        steps:
          'Start: fresh temp project. Drive: run the lane like the user does, from the command palette. Outcome: one change lands, board shows it. Pass: exactly one change. Fail: none or many. Traps: stale daemon. Fallback: walk stories through code, check edge tests.',
      },
      expect: 0,
      reason: 'test guide',
      source: 'user',
    });
    msg = await insertMessage(db, 'build feature X');
    await markMessageProcessed(db, msg.id);
    const mk = async (title: string) => {
      const t: TaskRecord = await insertTask(
        db,
        { title, summary: title, verify: 'it works', acs: ['it works'] },
        { embedding: ZERO_EMBEDDING },
      );
      await appendMessageToTask(db, t.id, msg.id);
      return shortId(t.id);
    };
    a = await mk('part one');
    b = await mk('part two');
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
  });

  // A worker's `complete` lands on `validating`; the validator's second `complete` lands `done`.
  const finish = async (task: string) => {
    expect((await step(db, complete(task))).code).toBe(0);
    expect((await step(db, complete(task))).code).toBe(0);
  };

  it('leaves the message unfulfilled while a sibling task is open', async () => {
    await finish(a);
    expect(await addressed()).toBeUndefined();
  });

  it('leaves the message unfulfilled while its last task awaits validation', async () => {
    await finish(a);
    expect((await step(db, complete(b))).code).toBe(0);
    expect(await addressed()).toBeUndefined();
  });

  it('marks the message fulfilled when the last task is done', async () => {
    await finish(a);
    await finish(b);
    expect(await addressed()).toBeDefined();
  });
});
