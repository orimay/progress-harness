import type { Surreal } from 'surrealdb';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskRecord } from './db/schema.ts';
import { ArgvKind } from './argv.ts';
import { useRecipes } from './checkspace.ts';
import { createMemDb } from './db/engine.ts';
import { insertTask } from './db/tasks.ts';
import { shortId } from './display.ts';
import { SEED } from './recipes/seed.ts';
import { runStep } from './step.ts';

/**
 * Task mu0nxkk1kqnhzibp1bam: a validator proves a test was red before the fix by putting the
 * pre-fix source back IN A COPY, running the test (must fail), then the fixed source (must pass).
 * A test that passes without the fix is refused.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
// The test reads the source and fails unless it says "fixed".
const TEST = `node -e "process.exit(require('fs').readFileSync('src.txt','utf8').includes('fixed')?0:1)"`;
const NEVER_RED = 'node -e "process.exit(0)"';

let root: string;
let db: Surreal;
let task: TaskRecord;

async function step(payload: unknown): Promise<{ code: number; out: string }> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => {
    out.push(a.map(String).join(' '));
  });
  const err = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => {
    out.push(a.map(String).join(' '));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  err.mockRestore();
  return { code, out: out.join('\n') };
}

async function notes(): Promise<string> {
  const [rows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id: task.id });
  return rows?.[0]?.dx_notes ?? '';
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'red-green-'));
  writeFileSync(join(root, 'src.txt'), 'fixed\n');
  mkdirSync(join(root, 'pre'));
  writeFileSync(join(root, 'pre', 'src.txt'), 'broken\n');
  process.env.GUIDE_PROJECT_ROOT = root;
  // Parent version of a file = pre/<path>; the revision is not needed by this fake history.
  useRecipes({ ...SEED, vcs: { ...SEED.vcs, parentFile: ['cat', 'pre/{path}'], commitTime: ['node', '-e', 'console.log(Math.floor(Date.now() / 1000) + 60)'] } });
  ({ db } = await createMemDb());
  task = await insertTask(db, { title: 'fix src', summary: 'fix src' }, { embedding: ZERO_EMBEDDING });
});

afterEach(async () => {
  useRecipes(SEED);
  delete process.env.GUIDE_PROJECT_ROOT;
  await db.close();
});

describe('red-green page', () => {
  it('records red then green when the test fails without the fix and passes with it', async () => {
    const r = await step({ page: 'red-green', task: shortId(task.id), fix: 'c1', check: TEST, files: ['src.txt'] });
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/red .*exit 1/i);
    expect(r.out).toMatch(/green .*exit 0/i);
    expect(await notes()).toMatch(/\[red-green\].*red.*green/i);
    // The real tree is never touched.
    expect(readFileSync(join(root, 'src.txt'), 'utf8')).toBe('fixed\n');
  });

  it('refuses a test that passes without the fix', async () => {
    const r = await step({ page: 'red-green', task: shortId(task.id), fix: 'c1', check: NEVER_RED, files: ['src.txt'] });
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(/passed without the fix/i);
    expect(await notes()).not.toMatch(/\[red-green\]/);
  });

  it('refuses a test that fails with the fix too', async () => {
    writeFileSync(join(root, 'src.txt'), 'still broken\n');
    const r = await step({ page: 'red-green', task: shortId(task.id), fix: 'c1', check: TEST, files: ['src.txt'] });
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(/fails with the fix/i);
  });

  it('refuses a fix commit older than the task', async () => {
    useRecipes({ ...SEED, vcs: { ...SEED.vcs, parentFile: ['cat', 'pre/{path}'], commitTime: ['echo', '1600000000'] } });
    const r = await step({ page: 'red-green', task: shortId(task.id), fix: 'c1', check: TEST, files: ['src.txt'] });
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(/older than this task/);
    expect(await notes()).not.toMatch(/\[red-green\]/);
  });

  it('asks for the missing fields', async () => {
    const r = await step({ page: 'red-green', task: shortId(task.id), check: TEST });
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(/"fix"/);
  });
});
