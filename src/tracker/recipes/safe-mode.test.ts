import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Surreal } from 'surrealdb';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMemDb } from '../db/engine.ts';
import { runCheckSomewhere, useRecipes } from '../checkspace.ts';
import { SEED } from './seed.ts';
import { loadRecipes, MACHINE, reviseRecipe } from './store.ts';

let db: Surreal;
let root: string;
beforeEach(async () => {
  delete process.env.GUIDE_SAFE_MODE;
  ({ db } = await createMemDb());
  root = realpathSync(mkdtempSync(join(tmpdir(), 'safe-mode-')));
  await reviseRecipe(db, {
    op: 'realTree', scope: MACHINE, expect: 0, reason: 'set by test', source: 'user',
    body: [{ re: 'stored-marker', why: 'STORED RECIPE SAYS SO' }],
  });
});
afterEach(() => {
  delete process.env.GUIDE_SAFE_MODE;
  useRecipes(SEED);
});

const check = async () => {
  useRecipes(await loadRecipes(db, root));
  return runCheckSomewhere('echo stored-marker > out.txt', root);
};

describe('safe mode', () => {
  it('off: the stored recipe decides where the check runs', async () => {
    const run = await check();
    expect(run.ok).toBe(true);
    expect(run.why).toContain('STORED RECIPE SAYS SO');
  });

  it('on: check runs in the real tree and the stored recipe is ignored', async () => {
    process.env.GUIDE_SAFE_MODE = '1';
    const run = await check();
    expect(run.ok).toBe(true);
    expect(run.place).toBe('real');
    expect(run.cwd).toBe(root);
    expect(run.why).toContain('safe mode');
    expect(run.why).not.toContain('STORED RECIPE');
    expect(await loadRecipes(db, root)).toEqual(SEED);
  });

  it('switch set to 0 counts as off', async () => {
    process.env.GUIDE_SAFE_MODE = '0';
    expect((await check()).why).toContain('STORED RECIPE SAYS SO');
  });
});
