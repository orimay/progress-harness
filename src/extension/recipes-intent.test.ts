import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Surreal } from 'surrealdb';
import { beforeEach, describe, expect, it } from 'vitest';
import { createMemDb } from '../tracker/db/engine.ts';
import { reviseRecipe } from '../tracker/recipes/store.ts';
import { editRecipeByTrial, readRecipes, revertRecipeTo, setRecipePin } from './recipes-intent.ts';

let db: Surreal;
const folder = mkdtempSync(join(tmpdir(), 'recipes-intent-'));
beforeEach(async () => {
  ({ db } = await createMemDb());
  await reviseRecipe(db, { op: 'test', scope: folder, body: 'one', expect: 0, reason: 'r1', source: 'user' });
  await reviseRecipe(db, { op: 'test', scope: folder, body: 'two', expect: 1, reason: 'r2', source: 'task:x' });
});

describe('recipe intents on the host', () => {
  it('lists with trust, lastVerified and ISO history', async () => {
    const [r] = await readRecipes(db, folder);
    expect(r).toMatchObject({ op: 'test', version: 2, trust: 'untrusted', lastVerified: null });
    expect(r!.history.map(h => h.version)).toEqual([1, 2]);
    expect(r!.history[0]!.at).toMatch(/^\d{4}-\d\d-\d\dT/);
  });

  it('pins, and refuses a missing recipe', async () => {
    await setRecipePin(db, 'test', folder, true);
    expect((await readRecipes(db, folder))[0]!.pinned).toBe(true);
    await expect(setRecipePin(db, 'nope', folder, true)).rejects.toThrow('nope');
  });

  it('reverts as a new user version, and refuses an unknown version', async () => {
    await revertRecipeTo(db, 'test', folder, 1);
    const [r] = await readRecipes(db, folder);
    expect(r).toMatchObject({ version: 3, body: 'one', source: 'user', trust: 'trusted' });
    await expect(revertRecipeTo(db, 'test', folder, 9)).rejects.toThrow('no version 9');
  });

  it('adopts an edit only when its trial passes, then marks it verified', async () => {
    await expect(editRecipeByTrial(db, folder, 'test', folder, 'bad', ['false'])).rejects.toThrow('trial failed');
    expect((await readRecipes(db, folder))[0]!.body).toBe('two');
    await editRecipeByTrial(db, folder, 'test', folder, 'three', ['true']);
    const [r] = await readRecipes(db, folder);
    expect(r).toMatchObject({ version: 3, body: 'three' });
    expect(r!.lastVerified).not.toBeNull();
  });
});
