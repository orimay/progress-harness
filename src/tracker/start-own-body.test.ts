// oxlint-disable typescript/require-await -- same reason as ac-page.test.ts: the port is async.
import type { Surreal } from 'surrealdb';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { insertMessage } from './db/messages.ts';
import { insertTask } from './db/tasks.ts';
import { shortId } from './display.ts';
import { runStep } from './step.ts';

/**
 * Task `k85aebfq8qexsebu8jgk`: a descendant's start page was 81KB, 73KB of it the ancestor's
 * message printed verbatim, while the task's own body was left out (workers ran `show` for it).
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-start-own-body-root-'));
const MESSAGE = `ANCESTOR-MESSAGE-TEXT ${'m'.repeat(500)}`;
const BODY_TAIL = `OWN-BODY-TAIL ${'b'.repeat(200)}`;

async function step(db: Surreal, payload: unknown): Promise<{ code: number; out: string }> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, out: out.join('\n') };
}

describe('start page of a descendant task', () => {
  let db: Surreal;

  beforeEach(async () => {
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
  });

  async function seed(): Promise<{ sid: string; msgSid: string }> {
    const message = await insertMessage(db, MESSAGE);
    const root = await insertTask(
      db,
      { title: 'Root ask', summary: 'Root ask', verify: 'root holds', acs: ['root holds'] },
      { embedding: ZERO_EMBEDDING },
    );
    await db.query('UPDATE $id SET messages = [$message]', { id: root.id, message: message.id });
    const mid = await insertTask(
      db,
      { title: 'Middle', summary: 'Middle', parent: root.id },
      { embedding: ZERO_EMBEDDING },
    );
    const leaf = await insertTask(
      db,
      {
        title: `Leaf first line\n${BODY_TAIL}`,
        summary: 'Leaf',
        verify: 'leaf holds',
        acs: ['leaf holds'],
        parent: mid.id,
      },
      { embedding: ZERO_EMBEDDING },
    );
    return { sid: shortId(leaf.id), msgSid: shortId(message.id) };
  }

  it('holds no ancestor message text, only one line naming how to read it', async () => {
    const { sid, msgSid } = await seed();
    const { code, out } = await step(db, { page: 'start', task: sid });
    expect(code).toBe(0);

    expect(out).not.toContain('ANCESTOR-MESSAGE-TEXT');
    const pointer = `{"page":"chain","message":"msg:${msgSid}","depth":0}`;
    expect(out.split('\n').filter(l => l.includes(pointer))).toHaveLength(1);
  });

  it("prints the task's own full body, with no pointer to show for it", async () => {
    const { sid } = await seed();
    const { out } = await step(db, { page: 'start', task: sid });

    expect(out).toContain('Leaf first line');
    expect(out).toContain(BODY_TAIL);
    expect(out).not.toContain('read ask IN FULL');
  });
});
