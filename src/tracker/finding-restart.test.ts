// oxlint-disable typescript/require-await -- same reason as ac-page.test.ts: the port is async.
import type { Surreal } from 'surrealdb';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { insertTask } from './db/tasks.ts';
import { shortId } from './display.ts';
import { runStep } from './step.ts';

/**
 * A task worker that logs a [finding] or [decision] is told to hand off — the user's "restart every
 * time it logs a finding" — and nobody else is: not a plain progress line, not a validator.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-finding-restart-root-'));

async function step(db: Surreal, payload: unknown): Promise<string> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return out.join('\n');
}

describe('progress after a finding', () => {
  let db: Surreal;
  const prevRole = process.env.HARNESS_WORKER;

  beforeEach(async () => {
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
    if (prevRole === undefined) delete process.env.HARNESS_WORKER;
    else process.env.HARNESS_WORKER = prevRole;
  });

  const logAs = async (role: string, text: string) => {
    process.env.HARNESS_WORKER = role;
    const task = await insertTask(
      db,
      { title: 'A task', summary: 'A task', state: 'in_progress' },
      { embedding: ZERO_EMBEDDING },
    );
    const sid = shortId(task.id);
    return { sid, out: await step(db, { page: 'progress', task: sid, text }) };
  };

  it('tells a task worker to hand off once a [finding] is logged', async () => {
    const { sid, out } = await logAs('task', '[finding] the cache key ignores the account');
    expect(out).toContain('▶ FINDING LOGGED — restart now, with clean context.');
    expect(out).toContain(`{"page":"handoff","task":"${sid}"`);
  });

  it('does the same for a [decision]', async () => {
    expect((await logAs('task', '[decision] kept the old path')).out).toContain('FINDING LOGGED');
  });

  it('says nothing after a plain progress line, or to a validator', async () => {
    expect((await logAs('task', 'wired X into Y')).out).not.toContain('FINDING LOGGED');
    expect((await logAs('validate', '[finding] AC1 re-ran: 5 passed')).out).not.toContain(
      'FINDING LOGGED',
    );
  });
});
