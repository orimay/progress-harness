import type { Surreal } from 'surrealdb';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskRecord } from './db/schema.ts';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { insertTask } from './db/tasks.ts';
import { shortId } from './display.ts';
import { SEED } from './recipes/seed.ts';
import { runStep } from './step.ts';

/**
 * A builder's `complete` is refused while files under the folder are uncommitted, or while
 * the folder's declared typecheck fails — both were costing validator runs (validate lane audit,
 * chwmwb8o86nc9tgm7x0n).
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const CHECK = 'node -e "process.exit(0)"';
const TS_ERROR = "src/a.ts(1,7): error TS2322: Type 'string' is not assignable to type 'number'.";

async function step(db: Surreal, payload: unknown): Promise<{ code: number; out: string }> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, out: out.join('\n') };
}

async function stateOf(db: Surreal, task: TaskRecord): Promise<string> {
  const [rows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id: task.id });
  return rows?.[0]?.state ?? '(gone)';
}

function vcs(root: string, ...args: string[]): void {
  execFileSync(SEED.vcs.name, ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd: root,
    stdio: 'ignore',
  });
}

/** A VCS repo holding a package.json whose typecheck prints `TS_ERROR` and exits 2 when `fails`. */
function folder(fails: boolean): string {
  const root = mkdtempSync(join(tmpdir(), 'harness-complete-tree-gate-'));
  vcs(root, 'init');
  const script = fails
    ? `node -e "console.log('noise first'); console.error(\\"${TS_ERROR}\\"); process.exit(2)"`
    : 'node -e "process.exit(0)"';
  writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { typecheck: script } }));
  vcs(root, 'add', '.');
  vcs(root, 'commit', '-m', 'package.json');
  return root;
}

function complete(db: Surreal, task: TaskRecord) {
  return step(db, {
    page: 'complete',
    files: [],
    task: shortId(task.id),
    evidence: 'the check ran',
    check: CHECK,
    acChecks: [
      {
        ac: 1,
        checked: CHECK,
        result: 'exit 0, printed nothing',
        reachedFrom: 'src/extension/index.ts activate → code under test',
      },
    ],
  });
}

describe('complete refuses mechanical gaps up front', () => {
  let db: Surreal;
  let task: TaskRecord;
  let savedRoot: string | undefined;

  beforeEach(async () => {
    savedRoot = process.env.GUIDE_PROJECT_ROOT;
    ({ db } = await createMemDb());
    task = await insertTask(
      db,
      {
        title: 'the task',
        summary: 'the task',
        verify: 'its check exits 0',
        acs: ['the check exits 0'],
      },
      { embedding: ZERO_EMBEDDING },
    );
  });

  afterEach(async () => {
    await db.close();
    if (savedRoot === undefined) delete process.env.GUIDE_PROJECT_ROOT;
    else process.env.GUIDE_PROJECT_ROOT = savedRoot;
    vi.restoreAllMocks();
  });

  it('is refused while files under the folder are uncommitted, naming them', async () => {
    const root = folder(false);
    writeFileSync(join(root, 'left-behind.ts'), 'export const x = 1;\n');
    process.env.GUIDE_PROJECT_ROOT = root;
    const { code, out } = await complete(db, task);
    expect(code).not.toBe(0);
    expect(out).toContain('not committed');
    expect(out).toContain('left-behind.ts');
    expect(['validating', 'done']).not.toContain(await stateOf(db, task));
  });

  it('is refused while the declared typecheck fails, quoting its first error line', async () => {
    process.env.GUIDE_PROJECT_ROOT = folder(true);
    const { code, out } = await complete(db, task);
    expect(code).not.toBe(0);
    expect(out).toContain('typecheck');
    expect(out).toContain(TS_ERROR);
    expect(['validating', 'done']).not.toContain(await stateOf(db, task));
  });

  it('goes through once everything is committed and the typecheck passes', async () => {
    process.env.GUIDE_PROJECT_ROOT = folder(false);
    const { code } = await complete(db, task);
    expect(code).toBe(0);
    expect(['validating', 'done']).toContain(await stateOf(db, task));
  });
});
