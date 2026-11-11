import type { Surreal } from 'surrealdb';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
 * USER, 2026-10-14 (note dxed0aff): a worker cannot mark a criterion passed, it can only add
 * proofs. Its completion goes to a validator however strong its checks are — before, a change
 * that moved only source and named a command per criterion landed done with no second agent.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-skip-root-'));
execFileSync(SEED.vcs.name, ['init', '-q'], { cwd: ROOT });
execFileSync(SEED.vcs.name, ['config', 'user.email', 't@example.com'], { cwd: ROOT });
execFileSync(SEED.vcs.name, ['config', 'user.name', 'test'], { cwd: ROOT });
writeFileSync(join(ROOT, 'thing.ts'), 'export const a = 1;\n');
// A declared typecheck that passes: a floor that cannot run keeps the validator.
writeFileSync(
  join(ROOT, 'package.json'),
  JSON.stringify({ scripts: { typecheck: 'node -e "process.exit(0)"' } }),
);
execFileSync(SEED.vcs.name, ['add', '.'], { cwd: ROOT });
execFileSync(SEED.vcs.name, ['commit', '-qm', 'base'], { cwd: ROOT });
const BASE = execFileSync(SEED.vcs.name, ['rev-parse', 'HEAD'], {
  cwd: ROOT,
  encoding: 'utf8',
}).trim();

function commit(): void {
  execFileSync(SEED.vcs.name, ['add', '.'], { cwd: ROOT });
  execFileSync(SEED.vcs.name, ['commit', '-qm', 'work'], { cwd: ROOT });
}

afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

async function seedTask(db: Surreal): Promise<TaskRecord> {
  const title = 'skip the validator when nothing is left to judge';
  return insertTask(
    db,
    {
      title,
      summary: title,
      verify: 'the routing is decided without an agent',
      acs: ['the command exits zero'],
    },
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

const complete = (sid: string): unknown => ({
  page: 'complete',
  task: sid,
  request: 'the user asked for this change; ran the product and saw it do exactly that',
  guides: ['lane'],
  files: [],
  evidence: 'changed the one export and re-ran the command that would fail without it',
  check: 'node -e "process.exit(0)"',
  acChecks: [
    {
      ac: 1,
      checked: 'node -e "process.exit(0)"',
      result: 'exit 0, the export is there',
      reachedFrom: 'src/extension/index.ts activate → code under test',
      accepted: 'ran it from the product entry point and saw it work',
      acceptedBy: 'run',
    },
  ],
});

async function stateOf(db: Surreal, task: TaskRecord): Promise<string> {
  const [rows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id: task.id });
  return rows?.[0]?.state ?? 'gone';
}

describe("a worker's completion", () => {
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
    execFileSync(SEED.vcs.name, ['reset', '-q', '--hard', BASE], { cwd: ROOT });
    execFileSync(SEED.vcs.name, ['clean', '-qfd'], { cwd: ROOT });
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
  });

  it('goes to a validator when only source moved and every criterion has its own command', async () => {
    writeFileSync(join(ROOT, 'thing.ts'), 'export const a = 2;\n');
    const task = await seedTask(db);
    const sid = shortId(task.id);
    await step(db, { page: 'start', task: sid });
    commit();
    const { out } = await step(db, complete(sid));
    expect(await stateOf(db, task)).toBe('validating');
    expect(out.join('\n')).toContain('AWAITING VALIDATION');
    expect(out.join('\n')).not.toContain('DONE without validator');
  });

  it('records its checks as proofs, not as verified criteria', async () => {
    writeFileSync(join(ROOT, 'thing.ts'), 'export const a = 4;\n');
    const task = await seedTask(db);
    const sid = shortId(task.id);
    await step(db, { page: 'start', task: sid });
    commit();
    await step(db, complete(sid));
    const [rows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id: task.id });
    const notes = rows?.[0]?.dx_notes ?? '';
    expect(notes).toContain('Criteria proofs (1), not yet validated:');
    expect(notes).not.toContain('Criteria verified (');
    expect(notes).not.toContain('Validation SKIPPED');
    expect(rows?.[0]?.ac_checks?.[0]?.checked).toBe('node -e "process.exit(0)"');
  });

  it("the validator's verdict is what marks the criteria verified", async () => {
    writeFileSync(join(ROOT, 'thing.ts'), 'export const a = 5;\n');
    const task = await seedTask(db);
    const sid = shortId(task.id);
    await step(db, { page: 'start', task: sid });
    commit();
    await step(db, complete(sid));
    await step(db, complete(sid));
    expect(await stateOf(db, task)).toBe('done');
    const [rows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id: task.id });
    const notes = rows?.[0]?.dx_notes ?? '';
    expect(notes.indexOf('Criteria proofs (1)')).toBeGreaterThanOrEqual(0);
    expect(notes.indexOf('Criteria verified (1):')).toBeGreaterThan(
      notes.indexOf('Criteria proofs (1)'),
    );
  });
});
