import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RecordId, type Surreal } from 'surrealdb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RECIPE_PATH } from '../engine/isolation-recipe.ts';
import { parallelBlocks } from '../engine/parallel-brief.ts';
/**
 * Broken hand-back, end to end: the task supervisor runs a lane whose hand-back breaks, parallel
 * goes off and a repair task lands on the tracker; the repair worker's tracker page switches it
 * back on, records an impossible-verdict, or edits the recipe under self-test.
 */
import { recordSetupCost } from '../engine/parallel-guard.ts';
import { slow } from '../test-scale.ts';
import { ArgvKind } from '../tracker/argv.ts';
import { createMemDb } from '../tracker/db/engine.ts';
import { getTask, insertTask, updateTaskFields } from '../tracker/db/tasks.ts';
import { runStep } from '../tracker/step.ts';
import { createTaskSupervisor, TaskSpawn, TaskState } from './task-supervisor.ts';

const NO_EMBED = { embedding: Array.from({ length: 384 }, () => 0) };
const PASSING = {
  setup:
    'mkdir -p "$GUIDE_SPACE" "$GUIDE_SPACE.base" && cp -R "$GUIDE_SOURCE/." "$GUIDE_SPACE" && cp -R "$GUIDE_SOURCE/." "$GUIDE_SPACE.base"',
  contribute:
    'cd "$GUIDE_SPACE" && for f in *; do if ! cmp -s "$f" "$GUIDE_SPACE.base/$f" && ! cmp -s "$GUIDE_SOURCE/$f" "$GUIDE_SPACE.base/$f"; then exit 1; fi; done; for f in *; do cmp -s "$f" "$GUIDE_SPACE.base/$f" || cp "$f" "$GUIDE_SOURCE/$f"; done',
  conflict:
    'cd "$GUIDE_SPACE" && for f in *; do if ! cmp -s "$f" "$GUIDE_SPACE.base/$f" && ! cmp -s "$GUIDE_SOURCE/$f" "$GUIDE_SPACE.base/$f"; then echo "$f"; fi; done',
  teardown: 'rm -rf "$GUIDE_SPACE" "$GUIDE_SPACE.base"',
};
/** Self-test passes; hand-back breaks in the real project while BREAK exists. */
const BREAKS = {
  ...PASSING,
  contribute: `test -f "$GUIDE_SOURCE/BREAK" && { echo "store locked" >&2; exit 9; }; ${PASSING.contribute}`,
};
/** Self-test fails: hand-back copies blindly, so a real overlap goes unnoticed. */
const BLIND = {
  ...PASSING,
  contribute: 'cp -R "$GUIDE_SPACE/." "$GUIDE_SOURCE"',
  conflict: 'true',
};

let db: Surreal;
const dirs: string[] = [];
beforeEach(async () => {
  ({ db } = await createMemDb());
});
afterEach(async () => {
  await db.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function page(dir: string, payload: object): Promise<{ code: number; out: string }> {
  process.env.GUIDE_PROJECT_ROOT = dir;
  const out: string[] = [];
  const log = vi
    .spyOn(console, 'log')
    .mockImplementation((...a: unknown[]) => void out.push(a.map(String).join(' ')));
  const code = await runStep(
    db,
    JSON.stringify({ page: 'parallel', ...payload }),
    ArgvKind.requests,
  );
  log.mockRestore();
  return { code, out: out.join('\n') };
}

/** Supervisor runs one task whose hand-back breaks. */
async function brokenHandBack(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'par-repair-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'seed.txt'), 'seed\n');
  writeFileSync(join(dir, 'BREAK'), '');
  mkdirSync(join(dir, '.guide'), { recursive: true });
  writeFileSync(join(dir, RECIPE_PATH), JSON.stringify(BREAKS));
  recordSetupCost(dir, 1);
  await insertTask(db, { title: 'edit seed', summary: 'edit seed', tags: ['x'] }, NO_EMBED);
  let spawns = 0;
  const spawn = async (task: { id: unknown }, cwd?: string): Promise<TaskSpawn> => {
    spawns++;
    writeFileSync(join(cwd!, 'seed.txt'), 'changed\n');
    await updateTaskFields(db, task.id as never, { state: 'done' }, NO_EMBED);
    return TaskSpawn.worked;
  };
  const sup = createTaskSupervisor({
    connect: () => Promise.resolve(db),
    spawn,
    projectDir: dir,
    lanes: 2,
  });
  sup.start();
  const end = Date.now() + slow(15_000);
  while (
    !(
      spawns >= 1 &&
      sup.state() === TaskState.idle &&
      (await page(dir, {})).out.includes('repair task:')
    ) &&
    Date.now() < end
  )
    await new Promise(r => setTimeout(r, 100));
  await sup.stop();
  rmSync(join(dir, 'BREAK'));
  return dir;
}

describe('broken hand-back under the running supervisor', () => {
  it('switches parallel off and files a repair task carrying the evidence', async () => {
    const dir = await brokenHandBack();
    const { out } = await page(dir, {});
    expect(out).toMatch(/^parallel: off/);
    expect(out).toContain('store locked');
    const id = /repair task: (\S+)/.exec(out)![1];
    const repair = await getTask(db, new RecordId('task', id.replace(/^task:/, '')));
    expect(repair?.title).toContain('store locked');
    expect(parallelBlocks(dir)).toEqual([]);
  });

  it('repair page: passing self-test switches parallel back on', async () => {
    const dir = await brokenHandBack();
    const r = await page(dir, { repair: true, project: 'p1' });
    expect(r.code).toBe(0);
    expect((await page(dir, {})).out).toMatch(/^parallel: on/);
    expect(parallelBlocks(dir).length).toBe(2);
  });

  it('impossible verdict is shown and not retried until recipe or project changes', async () => {
    const dir = await brokenHandBack();
    expect(
      (await page(dir, { impossible: 'shared store cannot be copied', project: 'p1' })).code,
    ).toBe(0);
    expect((await page(dir, {})).out).toContain('impossible here: shared store cannot be copied');
    expect(parallelBlocks(dir).join('\n')).toContain('shared store cannot be copied');
    const held = await page(dir, { repair: true, project: 'p1' });
    expect([held.code, held.out]).toEqual([1, expect.stringContaining('not retried')]);
    expect((await page(dir, {})).out).toMatch(/^parallel: off/);
    // Project changed: retried, passes.
    expect((await page(dir, { repair: true, project: 'p2' })).code).toBe(0);
  });

  it('a recipe change lifts the verdict', async () => {
    const dir = await brokenHandBack();
    await page(dir, { impossible: 'no way', project: 'p1' });
    expect((await page(dir, { recipe: PASSING, reason: 'drop lock check' })).code).toBe(0);
    expect((await page(dir, {})).out).not.toContain('impossible here');
    expect((await page(dir, { repair: true, project: 'p1' })).code).toBe(0);
  });
});

describe('recipe edit through the parallel page', () => {
  it('failing self-test is refused and leaves the recipe as it was', async () => {
    const dir = await brokenHandBack();
    const before = readFileSync(join(dir, RECIPE_PATH), 'utf8');
    const r = await page(dir, { recipe: BLIND, reason: 'simpler' });
    expect(r.code).toBe(1);
    expect(r.out).toContain('refused');
    expect(readFileSync(join(dir, RECIPE_PATH), 'utf8')).toBe(before);
    expect((await page(dir, {})).out).not.toContain('recipe edit');
  });

  it('passing self-test takes effect with its reason in history', async () => {
    const dir = await brokenHandBack();
    expect((await page(dir, { recipe: PASSING, reason: 'lock check broke hand-back' })).code).toBe(
      0,
    );
    expect(JSON.parse(readFileSync(join(dir, RECIPE_PATH), 'utf8'))).toEqual(PASSING);
    expect((await page(dir, {})).out).toMatch(/recipe edit \S+: lock check broke hand-back/);
  });
});
