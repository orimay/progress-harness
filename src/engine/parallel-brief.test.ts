import { describe, expect, it } from 'vitest';
import { weaveBrief } from '../extension/weave-review.ts';
import { PARALLEL_BLOCK, RECIPE_BLOCK } from './parallel-brief.ts';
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
});
