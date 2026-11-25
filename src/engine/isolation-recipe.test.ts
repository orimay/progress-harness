import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { laneCapacity, RECIPE_PATH } from './isolation-recipe.ts';
import { editRecipe, recordSetupCost } from './parallel-guard.ts';
import { useTestTimeout } from './test-timeout.ts';

useTestTimeout();

/** laneCapacity, waiting out a self-test it started in the background. */
const cap = async (dir: string, wanted: number) => {
  const r = laneCapacity(dir, wanted);
  return r.pending ? await r.pending : r;
};

/** Recipe that keeps a base snapshot per space and refuses a contribute where source moved too. */
const MERGING = {
  setup:
    'mkdir -p "$GUIDE_SPACE" "$GUIDE_SPACE.base" && cp -R "$GUIDE_SOURCE/." "$GUIDE_SPACE" && cp -R "$GUIDE_SOURCE/." "$GUIDE_SPACE.base"',
  contribute:
    'cd "$GUIDE_SPACE" && for f in *; do if ! cmp -s "$f" "$GUIDE_SPACE.base/$f" && ! cmp -s "$GUIDE_SOURCE/$f" "$GUIDE_SPACE.base/$f"; then exit 1; fi; done; cp -R "$GUIDE_SPACE/." "$GUIDE_SOURCE"',
  conflict:
    'cd "$GUIDE_SPACE" && for f in *; do if ! cmp -s "$f" "$GUIDE_SPACE.base/$f" && ! cmp -s "$GUIDE_SOURCE/$f" "$GUIDE_SPACE.base/$f"; then echo "$f"; fi; done',
  teardown: 'rm -rf "$GUIDE_SPACE" "$GUIDE_SPACE.base"',
};

const COPY_ONLY = {
  setup: 'mkdir -p "$GUIDE_SPACE" && cp -R "$GUIDE_SOURCE/." "$GUIDE_SPACE"',
  contribute: 'cp -R "$GUIDE_SPACE/." "$GUIDE_SOURCE"',
  conflict: 'true',
  teardown: 'rm -rf "$GUIDE_SPACE"',
};

function project(recipe?: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), 'iso-recipe-'));
  if (recipe !== undefined) {
    mkdirSync(join(dir, '.guide'), { recursive: true });
    writeFileSync(
      join(dir, RECIPE_PATH),
      typeof recipe === 'string' ? recipe : JSON.stringify(recipe),
    );
    recordSetupCost(dir, 1);
  }
  return dir;
}

describe('laneCapacity', () => {
  it('passing recipe reports wanted lanes and records setup cost', async () => {
    const r = await cap(project(MERGING), 4);
    expect(r.lanes).toBe(4);
    expect(r.setupCostMs).toBeGreaterThan(0);
    expect(r.failure).toBeUndefined();
  });

  it('a passing recipe with no self-test pass on record runs 1 lane, as the parallel page says off', async () => {
    const dir = project(MERGING);
    rmSync(join(dir, '.guide', 'parallel-state.json'));
    const r = await cap(dir, 4);
    expect(r.lanes).toBe(1);
    expect(r.failure).toMatch(/self-test/);
  });

  it('missing recipe reports exactly 1 lane', async () => {
    const r = await cap(project(), 4);
    expect(r.lanes).toBe(1);
    expect(r.failure).toMatch(/no recipe/);
  });

  it('broken recipe file reports exactly 1 lane', async () => {
    expect((await cap(project('{not json'), 4)).lanes).toBe(1);
    expect((await cap(project({ setup: 'true' }), 4)).lanes).toBe(1);
  });

  it('recipe whose setup fails reports exactly 1 lane', async () => {
    const r = await cap(project({ ...MERGING, setup: 'exit 3' }), 4);
    expect(r.lanes).toBe(1);
    expect(r.failure).toMatch(/setup/);
  });

  it('recipe whose contribute does not land the change reports exactly 1 lane', async () => {
    const r = await cap(project({ ...MERGING, contribute: 'true' }), 4);
    expect(r.lanes).toBe(1);
  });

  it('recipe whose contribute refuses a space with no change reports exactly 1 lane', async () => {
    const r = await cap(
      project({
        ...MERGING,
        contribute: `cd "$GUIDE_SPACE" && cmp -s probe.txt "$GUIDE_SPACE.base/probe.txt" && exit 1; ${MERGING.contribute}`,
      }),
      4,
    );
    expect(r.lanes).toBe(1);
    expect(r.failure).toMatch(/no change/);
  });

  it('copy-only recipe fails self-test: overlapping change is not caught', async () => {
    const r = await cap(project(COPY_ONLY), 4);
    expect(r.lanes).toBe(1);
    expect(r.failure).toMatch(/conflict/);
  });

  it('conflict step that does not name the file fails self-test', async () => {
    const r = await cap(project({ ...MERGING, conflict: 'echo something' }), 4);
    expect(r.lanes).toBe(1);
    expect(r.failure).toMatch(/conflict/);
  });
});

describe('a recipe step that fails silently', () => {
  it('says why it failed when it printed nothing', async () => {
    const { runStep } = await import('./isolation-recipe.ts');
    expect(runStep('exit 3', '/tmp/s', '/tmp/src')).toEqual({ ok: false, out: 'exited with code 3, printed nothing' });
    expect(runStep('kill -TERM $$', '/tmp/s', '/tmp/src').out).toBe('killed by SIGTERM, printed nothing');
  });
});

describe('laneCapacity self-test cache', () => {
  /** MERGING with a contribute that leaves one line in `log` per run. */
  const counted = (log: string, extra = '') => ({
    ...MERGING,
    contribute: `echo run >> "${log}"; ${extra}${MERGING.contribute}`,
  });
  const runs = (log: string): number =>
    (existsSync(log) ? readFileSync(log, 'utf8') : '').split('\n').filter(Boolean).length;

  it('two calls with an unchanged recipe run the self-test once', async () => {
    const log = join(mkdtempSync(join(tmpdir(), 'iso-count-')), 'log');
    const dir = project(counted(log));
    expect((await cap(dir, 3)).lanes).toBe(3);
    const once = runs(log);
    expect(once).toBe(3);
    const again = await cap(dir, 3);
    expect(again.lanes).toBe(3);
    expect(again.setupCostMs).toBeGreaterThan(0);
    expect(runs(log)).toBe(once);
  });

  it('editing the recipe makes the next call run the self-test again', async () => {
    const log = join(mkdtempSync(join(tmpdir(), 'iso-count-')), 'log');
    const dir = project(counted(log));
    await cap(dir, 3);
    writeFileSync(join(dir, RECIPE_PATH), JSON.stringify(counted(log, 'true; ')));
    expect((await cap(dir, 3)).lanes).toBe(3);
    expect(runs(log)).toBe(6);
  });

  it('a recipe edited into a broken one is caught, not served from cache', async () => {
    const log = join(mkdtempSync(join(tmpdir(), 'iso-count-')), 'log');
    const dir = project(counted(log));
    await cap(dir, 3);
    writeFileSync(join(dir, RECIPE_PATH), JSON.stringify(COPY_ONLY));
    const r = await cap(dir, 3);
    expect(r.lanes).toBe(1);
    expect(r.selfTestFailed).toBe(true);
  });

  it('an unchanged failing recipe is not rerun either', async () => {
    const log = join(mkdtempSync(join(tmpdir(), 'iso-count-')), 'log');
    const dir = project({ ...COPY_ONLY, contribute: `echo run >> "${log}"; ${COPY_ONLY.contribute}` });
    expect((await cap(dir, 3)).lanes).toBe(1);
    const n = runs(log);
    expect((await cap(dir, 3)).failure).toMatch(/conflict/);
    expect(runs(log)).toBe(n);
  });

  it('with a slow contribute step a repeat check returns at once', async () => {
    const log = join(mkdtempSync(join(tmpdir(), 'iso-count-')), 'log');
    const dir = project(counted(log, 'sleep 1; '));
    await cap(dir, 2);
    const t0 = performance.now();
    expect((await cap(dir, 2)).lanes).toBe(2);
    expect(performance.now() - t0).toBeLessThan(500);
  });

  it('a slow self-test does not block the caller: it reports 1 lane at once, then the result', async () => {
    const log = join(mkdtempSync(join(tmpdir(), 'iso-count-')), 'log');
    const dir = project(counted(log, 'sleep 1; '));
    const t0 = performance.now();
    const first = laneCapacity(dir, 2);
    expect(performance.now() - t0).toBeLessThan(500);
    expect(first.lanes).toBe(1);
    expect(first.failure).toMatch(/self-test running/);
    const again = laneCapacity(dir, 2);
    expect(again.lanes).toBe(1);
    await first.pending;
    expect(runs(log)).toBe(3);
    expect(laneCapacity(dir, 2).lanes).toBe(2);
  });

  it('a pass the tracker recorded for this recipe is trusted: no self-test in the host', async () => {
    const log = join(mkdtempSync(join(tmpdir(), 'iso-count-')), 'log');
    const dir = project();
    expect(editRecipe(dir, counted(log), 'test').ok).toBe(true);
    const n = runs(log);
    expect((await cap(dir, 2)).lanes).toBe(2);
    expect(runs(log)).toBe(n);
  });
});
