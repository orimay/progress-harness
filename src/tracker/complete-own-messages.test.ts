import type { Surreal } from 'surrealdb';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MessageRecord, TaskRecord } from './db/schema.ts';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { insertMessage, markMessageProcessed } from './db/messages.ts';
import { insertTask } from './db/tasks.ts';
import { shortId } from './display.ts';
import { runStep } from './step.ts';

/**
 * A complete reply names the messages now ready for a fulfillment verdict. It used to name every
 * ready message in the tracker — 60 to 272 lines of other tasks' messages on each complete
 * (msg:6iav0l36nwcfkw26nzki). Only the completed task's own messages belong there.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-complete-own-messages-root-'));
const CHECK = 'node -e "process.exit(0)"';

async function step(db: Surreal, payload: unknown): Promise<{ code: number; out: string }> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, out: out.join('\n') };
}

async function taskFor(db: Surreal, message: MessageRecord, state: 'open' | 'done') {
  await markMessageProcessed(db, message.id);
  const task: TaskRecord = await insertTask(
    db,
    {
      title: `handle ${message.text}`,
      summary: `handle ${message.text}`,
      verify: 'its check exits 0',
      acs: ['the check exits 0'],
    },
    { embedding: ZERO_EMBEDDING },
  );
  await db.query('UPDATE $id SET messages = [$message], state = $state', {
    id: task.id,
    message: message.id,
    state,
  });
  return task;
}

describe('the messages a complete reply names', () => {
  let db: Surreal;
  let savedRoot: string | undefined;

  beforeEach(async () => {
    savedRoot = process.env.GUIDE_PROJECT_ROOT;
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
  });

  afterEach(async () => {
    await db.close();
    if (savedRoot === undefined) delete process.env.GUIDE_PROJECT_ROOT;
    else process.env.GUIDE_PROJECT_ROOT = savedRoot;
    vi.restoreAllMocks();
  });

  it("are only the completed task's own, not another task's ready message", async () => {
    const own = await insertMessage(db, 'own request alpha');
    const other = await insertMessage(db, 'other request beta');
    const task = await taskFor(db, own, 'open');
    await taskFor(db, other, 'done');
    const sid = shortId(task.id);
    const complete = {
      page: 'complete',
      task: sid,
      evidence: 'check run',
      check: CHECK,
      acChecks: [{ ac: 1, checked: CHECK, result: 'exit 0, nothing printed' }],
    };

    expect((await step(db, complete)).code).toBe(0);
    const verdict = await step(db, complete);

    expect(verdict.code).toBe(0);
    expect(verdict.out).toContain('1 linked message(s) now fully covered');
    expect(verdict.out).toContain(`msg:${shortId(own.id)}`);
    expect(verdict.out).not.toContain(`msg:${shortId(other.id)}`);
  });
});
