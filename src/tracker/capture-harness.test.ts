import type { Surreal } from 'surrealdb';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { runStep } from './step.ts';

/** `capture` with "tracker":"harness" files in the harness tracker (q5rs00v9qftws9q06vnw). */

async function step(db: Surreal, payload: object): Promise<{ code: number; out: string }> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void out.push(a.map(String).join(' ')));
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, out: out.join('\n') };
}

const CAPTURE = {
  page: 'capture',
  ask: 'Retry worker spawn on ENOENT',
  verify: 'A spawn retried after ENOENT starts the run',
  summary: 'Retry worker spawn ENOENT',
  tracker: 'harness',
  confirm: true,
};

describe('capture into the harness tracker', () => {
  let db: Surreal;
  let root: string;
  const saved = { ...process.env };
  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'capture-harness-'));
    mkdirSync(join(root, '.guide'));
    process.env.GUIDE_PROJECT_ROOT = root;
    delete process.env.GUIDE_TASK_ID;
    ({ db } = await createMemDb());
  });
  afterEach(async () => {
    process.env = { ...saved };
    await db.close();
    vi.restoreAllMocks();
  });

  it('files the task in the harness tracker, naming the project it came from', async () => {
    process.env.GUIDE_HARNESS_ROOT = root;
    const r = await step(db, CAPTURE);
    expect(r.out).toMatch(/✓ filed \S+ "Retry worker spawn ENOENT" in harness tracker/);
    const [rows] = await db.query<[{ title: string }[]]>('SELECT title FROM task');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.title).toContain(`Filed from project ${root}`);
  }, 60_000);

  it('refuses, filing nothing, when no harness tracker is known', async () => {
    process.env.GUIDE_HARNESS_ROOT = join(root, 'missing');
    const r = await step(db, CAPTURE);
    expect(r.out).toContain('No harness tracker found');
    const [rows] = await db.query<[{ c: number }[]]>('SELECT count() AS c FROM task GROUP ALL');
    expect(rows[0]?.c ?? 0).toBe(0);
  }, 60_000);
});
