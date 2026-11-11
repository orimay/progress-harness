import type { Surreal } from 'surrealdb';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMemDb } from './db/engine.ts';
import { guideFor, guideWriteProblem, listGuides, shownPath } from './guides.ts';
import { reviseRecipe } from './recipes/store.ts';

/**
 * USER, 2026-11-11: a guide is a broad product ("shop", "harness-cli") bound to project paths.
 * Nested paths collapse into the parent, within a guide and across guides, unless the nested
 * guide is a deliberate carve-out.
 */

const STEPS =
  'start it on throwaway state, drive it like the user, read the outcome where the user would; '
    .repeat(3)
    .trim();
let db: Surreal;
let root: string;
const put = (name: string, paths: string[], carveOut = false) =>
  reviseRecipe(db, {
    op: `guide:${name}`,
    scope: root,
    body: { paths, carveOut, steps: STEPS },
    expect: 0,
    reason: 't',
    source: 'user',
  });

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'guides-'));
  ({ db } = await createMemDb());
});
afterEach(async () => db.close());

describe('guide writes', () => {
  it('collapses nested paths inside one guide, keeps unrelated ones', async () => {
    const r = await guideWriteProblem(db, root, 'guide:shop', {
      paths: ['apps/shop/', './apps/shop/src', 'libs/ui'],
      steps: STEPS,
    });
    expect(r).toEqual({ body: { paths: ['apps/shop', 'libs/ui'], carveOut: false, steps: STEPS } });
  });

  it('refuses a path outside the project, no paths, or thin steps', async () => {
    expect(
      await guideWriteProblem(db, root, 'guide:x', { paths: ['../x'], steps: STEPS }),
    ).toHaveProperty('problem');
    expect(
      await guideWriteProblem(db, root, 'guide:x', { paths: [], steps: STEPS }),
    ).toHaveProperty('problem');
    expect(
      await guideWriteProblem(db, root, 'guide:x', { paths: ['a'], steps: 'run it' }),
    ).toHaveProperty('problem');
  });

  it('refuses a path inside another guide unless carveOut, and names the rule', async () => {
    await put('ext', ['src']);
    const r = await guideWriteProblem(db, root, 'guide:cli', {
      paths: ['src/tracker'],
      steps: STEPS,
    });
    expect(r).toHaveProperty('problem');
    expect((r as { problem: string }).problem).toContain('"ext"');
    expect((r as { problem: string }).problem).toContain('carveOut');
    expect(
      await guideWriteProblem(db, root, 'guide:cli', {
        paths: ['src/tracker'],
        carveOut: true,
        steps: STEPS,
      }),
    ).toHaveProperty('body');
  });

  it('refuses swallowing another guide path unless that one is a carve-out', async () => {
    await put('cli', ['src/tracker']);
    expect(
      await guideWriteProblem(db, root, 'guide:ext', { paths: ['src'], steps: STEPS }),
    ).toHaveProperty('problem');
    await put('cli2', ['src/webview/x'], true);
    await reviseRecipe(db, {
      op: 'guide:cli',
      scope: root,
      body: { paths: ['src/tracker'], carveOut: true, steps: STEPS },
      expect: 1,
      reason: 't',
      source: 'user',
    });
    expect(
      await guideWriteProblem(db, root, 'guide:ext', { paths: ['src'], steps: STEPS }),
    ).toHaveProperty('body');
  });

  it('refuses the same path in two guides, and carveOut with nothing to carve from', async () => {
    await put('a', ['src']);
    expect(
      await guideWriteProblem(db, root, 'guide:b', { paths: ['src'], steps: STEPS }),
    ).toHaveProperty('problem');
    expect(
      await guideWriteProblem(db, root, 'guide:b', {
        paths: ['lib'],
        carveOut: true,
        steps: STEPS,
      }),
    ).toHaveProperty('problem');
  });

  it('a guide may rewrite its own paths', async () => {
    await put('a', ['src']);
    expect(
      await guideWriteProblem(db, root, 'guide:a', { paths: ['src', 'lib'], steps: STEPS }),
    ).toHaveProperty('body');
  });
});

describe('guide lookup', () => {
  it('a file belongs to the guide with the nearest path; carve-out shows its parent', async () => {
    await put('ext', ['src', 'media']);
    await put('cli', ['src/tracker'], true);
    const gs = await listGuides(db, root);
    expect(guideFor(gs, 'src/tracker/step.ts')?.name).toBe('cli');
    expect(guideFor(gs, 'src/webview/a.vue')?.name).toBe('ext');
    expect(guideFor(gs, 'media/x.svg')?.name).toBe('ext');
    expect(guideFor(gs, 'README.md')).toBeUndefined();
    expect(shownPath(gs, 'src/tracker')).toBe('[src]/tracker');
  });
});
