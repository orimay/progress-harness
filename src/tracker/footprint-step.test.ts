import type { Surreal } from 'surrealdb';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskRecord } from './db/schema.ts';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { insertTask } from './db/tasks.ts';
import { shortId } from './display.ts';
import { SEED } from './recipes/seed.ts';
import { MACHINE, reviseRecipe } from './recipes/store.ts';
import { runStep } from './step.ts';

/**
 * The footprint as the two lanes actually meet it: the builder's completion stamps the tree it
 * finished against, and the validator is told — on the page that opens the task and again on the
 * verdict — whether that is still the tree in front of it.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-footprint-root-'));
execFileSync(SEED.vcs.name, ['init', '-q'], { cwd: ROOT });
writeFileSync(join(ROOT, 'a.txt'), 'one\n');
execFileSync(SEED.vcs.name, ['add', '.'], { cwd: ROOT });

afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

async function seedTask(db: Surreal): Promise<TaskRecord> {
  const title = 'stamp the tree it was finished against';
  return insertTask(
    db,
    { title, summary: title, verify: 'the footprint is written and read back' },
    { embedding: ZERO_EMBEDDING },
  );
}

async function step(db: Surreal, payload: unknown): Promise<{ code: number; out: string[] }> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, out };
}

const complete = (sid: string, evidence: string): unknown => ({
  page: 'complete',
  task: sid,
  evidence,
  request: 'the user asked for this change; ran the product and saw it do exactly that',
  guides: ['lane'],
  files: [],
  check: 'node -e "process.exit(0)"',
  acChecks: [
    {
      ac: 1,
      checked: 'node -e "process.exit(0)"',
      result: 'exit 0, the footprint round-tripped',
      reachedFrom: 'src/extension/index.ts activate → code under test',
      accepted: 'ran it from the product entry point and saw it work',
      acceptedBy: 'run',
    },
  ],
});

/** Moves the tree the way a parallel lane would: a tracked file gets a new size and mtime. */
function touchTree(): void {
  const file = join(ROOT, 'a.txt');
  writeFileSync(file, `one, moved ${Date.now()}\n`);
  const later = Date.now() / 1000 + 10;
  utimesSync(file, later, later);
}

describe('the freshness footprint across a build-then-validate pair', () => {
  let db: Surreal;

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
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
  });

  it("stamps the builder's completion with the tree it was finished against", async () => {
    const task = await seedTask(db);
    const sid = shortId(task.id);
    await step(db, { page: 'start', task: sid });
    await step(db, complete(sid, 'built it'));
    const [rows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id: task.id });
    const row = rows?.[0];
    expect(row?.footprint).toMatch(/^[0-9a-f]{12}\/\d+$/);
    expect(row?.dx_notes ?? '').toContain(`tree: ${row?.footprint}`);
  });

  it('tells the validator, on the read-only start page, that nothing has moved', async () => {
    const task = await seedTask(db);
    const sid = shortId(task.id);
    await step(db, { page: 'start', task: sid });
    await step(db, complete(sid, 'built it'));
    const { out } = await step(db, { page: 'start', task: sid });
    expect(out.join('\n')).toContain('UNCHANGED');
  });

  it('tells it the tree has MOVED when another lane has been working meanwhile', async () => {
    const task = await seedTask(db);
    const sid = shortId(task.id);
    await step(db, { page: 'start', task: sid });
    await step(db, complete(sid, 'built it'));
    touchTree();
    const { out } = await step(db, { page: 'start', task: sid });
    expect(out.join('\n')).toContain('MOVED');
  });

  it("repeats the reading on the verdict, and does NOT overwrite the builder's stamp", async () => {
    const task = await seedTask(db);
    const sid = shortId(task.id);
    await step(db, { page: 'start', task: sid });
    await step(db, complete(sid, 'built it'));
    const [before] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id: task.id });
    const stamped = before?.[0]?.footprint;
    touchTree();
    const { out } = await step(db, complete(sid, 're-ran the check independently'));
    expect(out.join('\n')).toContain('MOVED');
    const [after] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id: task.id });
    expect(after?.[0]?.footprint).toBe(stamped);
  });
});
