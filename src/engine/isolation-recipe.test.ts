import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { laneCapacity, RECIPE_PATH } from './isolation-recipe.ts';
import { recordSetupCost } from './parallel-guard.ts';
import { useTestTimeout } from './test-timeout.ts';

useTestTimeout();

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
  it('passing recipe reports wanted lanes and records setup cost', () => {
    const r = laneCapacity(project(MERGING), 4);
    expect(r.lanes).toBe(4);
    expect(r.setupCostMs).toBeGreaterThan(0);
    expect(r.failure).toBeUndefined();
  });

  it('a passing recipe with no self-test pass on record runs 1 lane, as the parallel page says off', () => {
    const dir = project(MERGING);
    rmSync(join(dir, '.guide', 'parallel-state.json'));
    const r = laneCapacity(dir, 4);
    expect(r.lanes).toBe(1);
    expect(r.failure).toMatch(/self-test/);
  });

  it('missing recipe reports exactly 1 lane', () => {
    const r = laneCapacity(project(), 4);
    expect(r.lanes).toBe(1);
    expect(r.failure).toMatch(/no recipe/);
  });

  it('broken recipe file reports exactly 1 lane', () => {
    expect(laneCapacity(project('{not json'), 4).lanes).toBe(1);
    expect(laneCapacity(project({ setup: 'true' }), 4).lanes).toBe(1);
  });

  it('recipe whose setup fails reports exactly 1 lane', () => {
    const r = laneCapacity(project({ ...MERGING, setup: 'exit 3' }), 4);
    expect(r.lanes).toBe(1);
    expect(r.failure).toMatch(/setup/);
  });

  it('recipe whose contribute does not land the change reports exactly 1 lane', () => {
    const r = laneCapacity(project({ ...MERGING, contribute: 'true' }), 4);
    expect(r.lanes).toBe(1);
  });

  it('recipe whose contribute refuses a space with no change reports exactly 1 lane', () => {
    const r = laneCapacity(
      project({
        ...MERGING,
        contribute: `cd "$GUIDE_SPACE" && cmp -s probe.txt "$GUIDE_SPACE.base/probe.txt" && exit 1; ${MERGING.contribute}`,
      }),
      4,
    );
    expect(r.lanes).toBe(1);
    expect(r.failure).toMatch(/no change/);
  });

  it('copy-only recipe fails self-test: overlapping change is not caught', () => {
    const r = laneCapacity(project(COPY_ONLY), 4);
    expect(r.lanes).toBe(1);
    expect(r.failure).toMatch(/conflict/);
  });

  it('conflict step that does not name the file fails self-test', () => {
    const r = laneCapacity(project({ ...MERGING, conflict: 'echo something' }), 4);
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
