import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { laneCapacity, RECIPE_PATH } from './isolation-recipe.ts';
import { type LaneTask, runLanes } from './lane-pool.ts';
import {
  editRecipe,
  parallelStatus,
  recordImpossible,
  reportHandBackFailure,
  tryRepair,
  recordSetupCost,
} from './parallel-guard.ts';
import { useTestTimeout } from './test-timeout.ts';

useTestTimeout();

const PASSING = {
  setup:
    'mkdir -p "$GUIDE_SPACE" "$GUIDE_SPACE.base" && cp -R "$GUIDE_SOURCE/." "$GUIDE_SPACE" && cp -R "$GUIDE_SOURCE/." "$GUIDE_SPACE.base"',
  contribute:
    'cd "$GUIDE_SPACE" && for f in *; do if ! cmp -s "$f" "$GUIDE_SPACE.base/$f" && ! cmp -s "$GUIDE_SOURCE/$f" "$GUIDE_SPACE.base/$f"; then exit 1; fi; done; for f in *; do cmp -s "$f" "$GUIDE_SPACE.base/$f" || cp "$f" "$GUIDE_SOURCE/$f"; done',
  conflict:
    'cd "$GUIDE_SPACE" && for f in *; do if ! cmp -s "$f" "$GUIDE_SPACE.base/$f" && ! cmp -s "$GUIDE_SOURCE/$f" "$GUIDE_SPACE.base/$f"; then echo "$f"; fi; done',
  teardown: 'rm -rf "$GUIDE_SPACE" "$GUIDE_SPACE.base"',
};
/** Passes self-test, but hand-back breaks in the real project (marker file present). */
const BREAKS_IN_PROJECT = {
  ...PASSING,
  contribute: `test -f "$GUIDE_SOURCE/BREAK" && { echo "store locked" >&2; exit 9; }; ${PASSING.contribute}`,
};
const COPY_ONLY = {
  ...PASSING,
  contribute: 'cp -R "$GUIDE_SPACE/." "$GUIDE_SOURCE"',
  conflict: 'true',
};

function project(recipe: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), 'par-guard-'));
  writeFileSync(join(dir, 'seed.txt'), 'seed\n');
  mkdirSync(join(dir, '.guide'), { recursive: true });
  writeFileSync(join(dir, RECIPE_PATH), JSON.stringify(recipe));
  recordSetupCost(dir, 1);
  return dir;
}

async function injectHandBackFailure() {
  const dir = project(BREAKS_IN_PROJECT);
  writeFileSync(join(dir, 'BREAK'), '');
  const filed: { summary: string; ask: string }[] = [];
  const spawn = async (t: LaneTask, cwd: string) => writeFileSync(join(cwd, 'seed.txt'), t.id);
  const results = await runLanes({
    projectDir: dir,
    wanted: 2,
    tasks: [{ id: 'a', tags: ['ui'] }],
    spawn,
    fileRepairTask: t => (filed.push(t), 'repair-1'),
  });
  return { dir, filed, results };
}

describe('hand-back failure', () => {
  it('switches parallel off and files one repair task carrying the evidence', async () => {
    const { dir, filed, results } = await injectHandBackFailure();
    expect(results[0].handBackFailed).toBe(true);
    expect(filed).toHaveLength(1);
    expect(filed[0].ask).toContain('store locked');
    expect(filed[0].ask).toContain('a');
    const s = parallelStatus(dir);
    expect(s.parallel).toBe(false);
    expect(s.repairTask).toBe('repair-1');
    expect(laneCapacity(dir, 4).lanes).toBe(1);
  });

  it('a real conflict (paths named) is not a hand-back failure', async () => {
    const dir = project(PASSING);
    const filed: unknown[] = [];
    const spawn = async (t: LaneTask, cwd: string) => {
      await new Promise(r => setTimeout(r, t.id === 'a' ? 10 : 80));
      writeFileSync(join(cwd, 'seed.txt'), t.id);
    };
    await runLanes({
      projectDir: dir,
      wanted: 2,
      maxAttempts: 1,
      tasks: [
        { id: 'a', tags: ['x'] },
        { id: 'b', tags: ['y'] },
      ],
      spawn,
      fileRepairTask: t => (filed.push(t), 'r'),
    });
    expect(filed).toHaveLength(0);
    expect(parallelStatus(dir).parallel).toBe(true);
  });

  it('repair with a passing self-test switches parallel back on', async () => {
    const { dir } = await injectHandBackFailure();
    const r = tryRepair(dir);
    expect(r.parallel).toBe(true);
    expect(laneCapacity(dir, 4).lanes).toBe(4);
  });

  it('repair keeps the hand-back evidence and repair task on disk', async () => {
    const { dir } = await injectHandBackFailure();
    expect(tryRepair(dir).parallel).toBe(true);
    const disk = JSON.parse(readFileSync(join(dir, '.guide/parallel-state.json'), 'utf8'));
    expect(disk.parallel).toBe(true);
    expect(disk.repairTask).toBe('repair-1');
    expect(disk.evidence).toContain('store locked');
  });

  it('a failure after a repair files a new repair task', async () => {
    const { dir } = await injectHandBackFailure();
    tryRepair(dir);
    const filed: string[] = [];
    reportHandBackFailure(dir, 'again', t => (filed.push(t.summary), 'repair-2'));
    expect(filed).toHaveLength(1);
    expect(parallelStatus(dir).repairTask).toBe('repair-2');
  });

  it('repair with a failing self-test keeps parallel off', async () => {
    const { dir } = await injectHandBackFailure();
    writeFileSync(join(dir, RECIPE_PATH), JSON.stringify(COPY_ONLY));
    recordSetupCost(dir, 1);
    expect(tryRepair(dir).parallel).toBe(false);
    expect(laneCapacity(dir, 4).lanes).toBe(1);
  });
});

describe('impossible verdict', () => {
  it('is shown and not retried until the project or the recipe changes', async () => {
    const { dir } = await injectHandBackFailure();
    recordImpossible(dir, 'store cannot be shared by two spaces');
    expect(parallelStatus(dir).impossible).toBe('store cannot be shared by two spaces');
    const held = tryRepair(dir);
    expect(held.retried).toBe(false);
    expect(held.parallel).toBe(false);
    expect(held.impossible).toBe('store cannot be shared by two spaces');
    // project changed: verdict no longer holds anywhere, repair runs again
    writeFileSync(join(dir, 'package.json'), '{}');
    expect(parallelStatus(dir).impossible).toBeUndefined();
    expect(laneCapacity(dir, 4).failure ?? '').not.toContain('store cannot');
    const moved = tryRepair(dir);
    expect(moved.retried).toBe(true);
    expect(moved.parallel).toBe(true);
  });

  it('holds lanes at 1 while it stands, even over a recipe that passes self-test', () => {
    const dir = project(PASSING);
    recordImpossible(dir, 'store cannot be shared by two spaces', PASSING);
    const cap = laneCapacity(dir, 3);
    expect(cap.lanes).toBe(1);
    expect(cap.failure).toContain('store cannot be shared by two spaces');
  });

  it('keeps the recipe it was judged on in history, with the reason', () => {
    const dir = project(PASSING);
    recordImpossible(dir, 'store cannot be shared by two spaces', PASSING);
    expect(parallelStatus(dir).history.at(-1)).toMatchObject({
      reason: 'impossible: store cannot be shared by two spaces',
      recipe: PASSING,
    });
  });

  it('a recipe change lifts the verdict', async () => {
    const { dir } = await injectHandBackFailure();
    recordImpossible(dir, 'nope');
    expect(editRecipe(dir, PASSING, 'drop the lock probe').ok).toBe(true);
    expect(parallelStatus(dir).impossible).toBeUndefined();
    expect(tryRepair(dir).retried).toBe(true);
  });
});

describe('recipe edit', () => {
  it('with a failing self-test is refused and leaves the recipe as it was', () => {
    const dir = project(PASSING);
    const before = readFileSync(join(dir, RECIPE_PATH), 'utf8');
    const r = editRecipe(dir, COPY_ONLY, 'simpler');
    expect(r.ok).toBe(false);
    expect(r.failure).toMatch(/conflict/);
    expect(readFileSync(join(dir, RECIPE_PATH), 'utf8')).toBe(before);
    expect(parallelStatus(dir).history).toHaveLength(0);
  });

  it('with a passing self-test takes effect, reason kept in history', () => {
    const dir = project(COPY_ONLY);
    const r = editRecipe(dir, PASSING, 'catch overlapping changes');
    expect(r.ok).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, RECIPE_PATH), 'utf8'))).toEqual(PASSING);
    const h = parallelStatus(dir).history;
    expect(h).toHaveLength(1);
    expect(h[0].reason).toBe('catch overlapping changes');
    expect(laneCapacity(dir, 3).lanes).toBe(3);
  });
});
