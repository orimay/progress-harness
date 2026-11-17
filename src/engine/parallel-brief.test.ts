import { describe, expect, it } from 'vitest';
import { weaveBrief } from '../extension/weave-review.ts';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RECIPE_PATH } from './isolation-recipe.ts';
import { PARALLEL_BLOCK, parallelBlocks, RECIPE_BLOCK } from './parallel-brief.ts';
import { recordSetupCost } from './parallel-guard.ts';
import { useTestTimeout } from './test-timeout.ts';

useTestTimeout();

/** Spec rkmwkz7 (7)(9): a lane brief names its space and says the recipe is the agent's to improve. */
describe('parallel lane briefs', () => {
  it('task lane brief names the space and points at the recipe', () => {
    expect(PARALLEL_BLOCK).toContain('dir you start in');
    expect(RECIPE_BLOCK).toContain('.guide/isolation-recipe.json');
    expect(RECIPE_BLOCK).toContain('{"help":"parallel"}');
  });

  it('task lane brief no longer carries the weave lane rules', () => {
    expect(PARALLEL_BLOCK).not.toContain('WEAVE');
  });

  it('weave lane brief points at the recipe too', () => {
    const b = weaveBrief({ paths: 'a.txt', tasks: [{ id: 't1', tags: [] }], space: '/s' } as never);
    expect(b).toContain('.guide/isolation-recipe.json');
    expect(b).toContain('Never settle another lane');
  });

  it('validator brief on a lane project says not to reject an unlanded change', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pb-'));
    mkdirSync(join(dir, '.guide'));
    writeFileSync(join(dir, 'seed.txt'), 'seed\n');
    writeFileSync(join(dir, RECIPE_PATH), JSON.stringify({
        setup:
          'mkdir -p "$GUIDE_SPACE" "$GUIDE_SPACE.base" && cp -R "$GUIDE_SOURCE/." "$GUIDE_SPACE" && cp -R "$GUIDE_SOURCE/." "$GUIDE_SPACE.base"',
        contribute:
          'cd "$GUIDE_SPACE" && for f in *; do if ! cmp -s "$f" "$GUIDE_SPACE.base/$f" && ! cmp -s "$GUIDE_SOURCE/$f" "$GUIDE_SPACE.base/$f"; then exit 1; fi; done; for f in *; do cmp -s "$f" "$GUIDE_SPACE.base/$f" || cp "$f" "$GUIDE_SOURCE/$f"; done',
        conflict:
          'cd "$GUIDE_SPACE" && for f in *; do if ! cmp -s "$f" "$GUIDE_SPACE.base/$f" && ! cmp -s "$GUIDE_SOURCE/$f" "$GUIDE_SPACE.base/$f"; then echo "$f"; fi; done',
        teardown: 'rm -rf "$GUIDE_SPACE" "$GUIDE_SPACE.base"',
      }));
    recordSetupCost(dir, 1);
    const v = parallelBlocks(dir, 'validate').join('\n');
    expect(v).toContain('Never reject only because change is not in project tree');
    expect(v).not.toContain(PARALLEL_BLOCK);
    expect(parallelBlocks(dir)).toContain(PARALLEL_BLOCK);
  });
});
