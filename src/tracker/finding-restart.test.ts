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
 * Logging a [finding] or [decision] never tells a task worker to hand off. Measured 2026-10-02: the
 * forced restart sent workers away mid-step (before filing the child tasks they had just found),
 * and each restart re-reads the brief and the code. Handoff is the context cap's call alone.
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

  it('prints no handoff instruction after a [finding] or [decision]', async () => {
    for (const text of ['[finding] the cache key ignores the account', '[decision] kept the old path']) {
      const { out } = await logAs('task', text);
      expect(out).toContain('✓ logged progress');
      expect(out).not.toContain('FINDING LOGGED');
      expect(out).not.toMatch(/handoff|hand off|restart/i);
    }
  });
});
