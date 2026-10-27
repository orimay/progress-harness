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
 * A RE-READ HISTORY HOLDS ONLY WHAT IS USEFUL. User, 2026-10-27: rule acknowledgements and
 * background-command heartbeats are noise to a worker re-reading a task's log.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-useful-log-root-'));

async function step(db: Surreal, payload: unknown): Promise<string> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return out.join('\n');
}

const NOISY = [
  '[2026-10-27T10:00:00.000Z] [task] [finding] cache key ignores locale',
  '[2026-10-27T10:01:00.000Z] [moment end] rules shown',
  '[2026-10-27T10:02:00.000Z] [harness] Background command still running: `npm test`, 0 KB of output.',
  '[2026-10-27T10:03:00.000Z] [moment start] addressed: tags none; read none',
  '[2026-10-27T10:04:00.000Z] [task] [decision] key on locale too',
  '[2026-10-27T10:05:00.000Z] [harness] build finished: exit 0',
  '[2026-10-27T10:06:00.000Z] [moment end] rules shown',
];

describe('agent views of a noisy work log', () => {
  let db: Surreal;
  let sid: string;

  beforeEach(async () => {
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
    const task = await insertTask(
      db,
      { title: 'Fix cache', summary: 'Fix cache', work_log: NOISY },
      { embedding: ZERO_EMBEDDING },
    );
    sid = shortId(task.id);
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
  });

  for (const page of ['progress', 'work'] as const) {
    it(`${page} page prints useful entries, counts the hidden ones`, async () => {
      const out = await step(db, { page, task: sid });
      expect(out).toContain('cache key ignores locale');
      expect(out).toContain('key on locale too');
      expect(out).toContain('build finished: exit 0');
      expect(out).not.toContain('rules shown');
      expect(out).not.toContain('[moment start]');
      expect(out).not.toContain('Background command still running');
      expect(out).toContain('4 routine entries hidden');
    });
  }

  it('a log of nothing but noise prints no entries', async () => {
    const quiet = await insertTask(
      db,
      { title: 'Quiet', summary: 'Quiet', work_log: [NOISY[1]] },
      { embedding: ZERO_EMBEDDING },
    );
    const out = await step(db, { page: 'progress', task: shortId(quiet.id) });
    expect(out).not.toContain('rules shown');
    expect(out).not.toContain('Work log so far');
  });
});
