import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { RECIPE_PATH } from './isolation-recipe.ts';

let failRmOnce = false;
vi.mock('node:fs', async orig => {
  const real = await orig<typeof fs>();
  return {
    ...real,
    rmSync: (p: fs.PathLike, o?: fs.RmOptions) => {
      if (failRmOnce && String(p).includes('guide-lane-')) {
        failRmOnce = false;
        throw Object.assign(new Error(`ENOTEMPTY: directory not empty, rmdir '${p}'`), {
          code: 'ENOTEMPTY',
        });
      }
      return real.rmSync(p, o);
    },
  };
});

const { runLanes } = await import('./lane-pool.ts');
const { parallelStatus, recordSetupCost } = await import('./parallel-guard.ts');

// Recipe that passes the self-test; only `setup` varies per case.
const BASE = {
  contribute:
    'cd "$GUIDE_SPACE" && for f in *; do if ! cmp -s "$f" "$GUIDE_SPACE.base/$f" && ! cmp -s "$GUIDE_SOURCE/$f" "$GUIDE_SPACE.base/$f"; then exit 1; fi; done; for f in *; do cmp -s "$f" "$GUIDE_SPACE.base/$f" || cp "$f" "$GUIDE_SOURCE/$f"; done',
  conflict:
    'cd "$GUIDE_SPACE" && for f in *; do if ! cmp -s "$f" "$GUIDE_SPACE.base/$f" && ! cmp -s "$GUIDE_SOURCE/$f" "$GUIDE_SPACE.base/$f"; then echo "$f"; fi; done',
  teardown: 'rm -rf "$GUIDE_SPACE" "$GUIDE_SPACE.base"',
};
const COPY =
  'mkdir -p "$GUIDE_SPACE" "$GUIDE_SPACE.base" && cp -R "$GUIDE_SOURCE/." "$GUIDE_SPACE" && cp -R "$GUIDE_SOURCE/." "$GUIDE_SPACE.base"';
/** True only in a real lane: the self-test's scratch source has no seed.txt. */
const IN_LANE = '[ -f "$GUIDE_SOURCE/seed.txt" ]';

function project(setup: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'lane-transient-'));
  writeFileSync(join(dir, 'seed.txt'), 'seed\n');
  mkdirSync(join(dir, '.guide'), { recursive: true });
  writeFileSync(join(dir, RECIPE_PATH), JSON.stringify({ ...BASE, setup }));
  recordSetupCost(dir, 1);
  return dir;
}

const run = (dir: string, ids = ['a']) =>
  runLanes({
    projectDir: dir,
    wanted: 2,
    tasks: ids.map(id => ({ id, tags: [id] })),
    spawn: async () => {},
  });

describe('transient lane failures', () => {
  it('one ENOTEMPTY on lane cleanup leaves parallel on and the run succeeds', async () => {
    const dir = project(COPY);
    failRmOnce = true;
    await expect(run(dir)).resolves.toHaveLength(1);
    expect(failRmOnce).toBe(false);
    expect(parallelStatus(dir).parallel).toBe(true);
    await expect(run(dir, ['b'])).resolves.toHaveLength(1);
  });

  it('one failed setup then a passing retry keeps parallel on', async () => {
    const dir = project(
      `if ${IN_LANE} && [ ! -f "$GUIDE_SOURCE/.tried" ]; then touch "$GUIDE_SOURCE/.tried"; echo flaky-once >&2; exit 1; fi; ${COPY}`,
    );
    await expect(run(dir)).resolves.toHaveLength(1);
    expect(parallelStatus(dir).parallel).toBe(true);
  });

  it('setup failing every time switches parallel off with its stderr as evidence', async () => {
    const dir = project(
      `if ${IN_LANE}; then echo "fatal: setup broke for real" >&2; exit 1; fi; ${COPY}`,
    );
    await expect(run(dir)).rejects.toThrow(/setup/);
    const s = parallelStatus(dir);
    expect(s.parallel).toBe(false);
    expect(s.evidence).toContain('fatal: setup broke for real');
  });
});
