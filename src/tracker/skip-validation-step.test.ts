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
import { runStep } from './step.ts';

/**
 * The skip rule where it actually fires: a completion in a real repo, routed by what the task
 * committed — `complete` refuses uncommitted work, so each case commits after `start`. The two cases are the rule's two halves — a change that only moved source lands
 * done, and the same change with a test file in it goes to a validator.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-skip-root-'));
execFileSync('git', ['init', '-q'], { cwd: ROOT });
execFileSync('git', ['config', 'user.email', 't@example.com'], { cwd: ROOT });
execFileSync('git', ['config', 'user.name', 'test'], { cwd: ROOT });
writeFileSync(join(ROOT, 'thing.ts'), 'export const a = 1;\n');
// A declared typecheck that passes: a floor that cannot run keeps the validator.
writeFileSync(join(ROOT, 'package.json'), JSON.stringify({ scripts: { typecheck: 'node -e "process.exit(0)"' } }));
execFileSync('git', ['add', '.'], { cwd: ROOT });
execFileSync('git', ['commit', '-qm', 'base'], { cwd: ROOT });
const BASE = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();

function commit(): void {
  execFileSync('git', ['add', '.'], { cwd: ROOT });
  execFileSync('git', ['commit', '-qm', 'work'], { cwd: ROOT });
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
  evidence: 'changed the one export and re-ran the command that would fail without it',
  check: 'node -e "process.exit(0)"',
  acChecks: [
    { ac: 1, checked: 'node -e "process.exit(0)"', result: 'exit 0, the export is there' },
  ],
});

async function stateOf(db: Surreal, task: TaskRecord): Promise<string> {
  const [rows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id: task.id });
  return rows?.[0]?.state ?? 'gone';
}

describe('the skip-the-validator rule, end to end', () => {
  let db: Surreal;

  beforeEach(async () => {
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
    // Each case starts from the base commit, so the rule is decided on what THIS test changed.
    execFileSync('git', ['reset', '-q', '--hard', BASE], { cwd: ROOT });
    execFileSync('git', ['clean', '-qfd'], { cwd: ROOT });
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
  });

  it('lands done with no validator when only source moved and every AC is a command', async () => {
    writeFileSync(join(ROOT, 'thing.ts'), 'export const a = 2;\n');
    const task = await seedTask(db);
    const sid = shortId(task.id);
    await step(db, { page: 'start', task: sid });
    commit();
    const { out } = await step(db, complete(sid));
    expect(await stateOf(db, task)).toBe('done');
    expect(out.join('\n')).toContain('DONE without validator');
  });

  it('still goes to a validator when the change wrote the test it is checked by', async () => {
    writeFileSync(join(ROOT, 'thing.ts'), 'export const a = 3;\n');
    writeFileSync(join(ROOT, 'thing.test.ts'), 'export const covered = true;\n');
    const task = await seedTask(db);
    const sid = shortId(task.id);
    await step(db, { page: 'start', task: sid });
    commit();
    const { out } = await step(db, complete(sid));
    expect(await stateOf(db, task)).toBe('validating');
    expect(out.join('\n')).toContain('AWAITING VALIDATION');
  });

  it('goes to a validator when the project declares no typecheck, and says so', async () => {
    rmSync(join(ROOT, 'package.json'));
    const task = await seedTask(db);
    const sid = shortId(task.id);
    await step(db, { page: 'start', task: sid });
    commit();
    const { out } = await step(db, complete(sid));
    expect(await stateOf(db, task)).toBe('validating');
    expect(out.join('\n')).toContain('Not checked by machine: no `typecheck` script');
  });

  it('stamps the routing either way, so a later reader knows how much was judged', async () => {
    writeFileSync(join(ROOT, 'thing.ts'), 'export const a = 4;\n');
    const task = await seedTask(db);
    const sid = shortId(task.id);
    await step(db, { page: 'start', task: sid });
    commit();
    await step(db, complete(sid));
    const [rows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id: task.id });
    expect(rows?.[0]?.dx_notes ?? '').toContain('Validation SKIPPED:');
  });
});
