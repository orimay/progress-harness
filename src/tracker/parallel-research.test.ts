import type { Surreal } from 'surrealdb';
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { runStep } from './step.ts';

/** Router serves a research step while parallel is off; it ends in mode on or an impossible-verdict. */

const PASSING = {
  setup: 'mkdir -p "$GUIDE_SPACE" "$GUIDE_SPACE.base" && cp -R "$GUIDE_SOURCE/." "$GUIDE_SPACE" && cp -R "$GUIDE_SOURCE/." "$GUIDE_SPACE.base"',
  contribute:
    'cd "$GUIDE_SPACE" && for f in *; do if ! cmp -s "$f" "$GUIDE_SPACE.base/$f" && ! cmp -s "$GUIDE_SOURCE/$f" "$GUIDE_SPACE.base/$f"; then exit 1; fi; done; for f in *; do cmp -s "$f" "$GUIDE_SPACE.base/$f" || cp "$f" "$GUIDE_SOURCE/$f"; done',
  conflict:
    'cd "$GUIDE_SPACE" && for f in *; do if ! cmp -s "$f" "$GUIDE_SPACE.base/$f" && ! cmp -s "$GUIDE_SOURCE/$f" "$GUIDE_SPACE.base/$f"; then echo "$f"; fi; done',
  teardown: 'rm -rf "$GUIDE_SPACE" "$GUIDE_SPACE.base"',
};
const COPY_ONLY = { ...PASSING, contribute: 'cp -R "$GUIDE_SPACE/." "$GUIDE_SOURCE"', conflict: 'true' };

async function step(db: Surreal, payload: object): Promise<{ code: number; out: string }> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void out.push(a.map(String).join(' ')));
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, out: out.join('\n') };
}

const recipeFile = (root: string) => join(root, '.guide', 'isolation-recipe.json');

describe('parallel research step', () => {
  let db: Surreal;
  let root: string;
  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'parallel-research-'));
    mkdirSync(join(root, '.guide'));
    process.env.GUIDE_PROJECT_ROOT = root;
    ({ db } = await createMemDb());
  });
  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
  });

  it('is served while parallel is off, and not twice', async () => {
    const first = await step(db, { page: 'next' });
    expect(first.out).toMatch(/Pick: .*parallel/i);
    const again = await step(db, { page: 'next' });
    const [n] = await db.query<[{ c: number }[]]>("SELECT count() AS c FROM task GROUP ALL");
    expect(n[0]?.c).toBe(1);
    expect(again.out).toMatch(/Pick: .*parallel/i);
  }, 60_000);

  it('ends with mode on when the recipe passes', async () => {
    await step(db, { page: 'next' });
    expect((await step(db, { page: 'parallel', recipe: PASSING, reason: 'copy spaces work here' })).code).toBe(0);
    expect((await step(db, { page: 'parallel', repair: true, project: 'p' })).code).toBe(0);
    expect((await step(db, { page: 'parallel' })).out).toContain('parallel: on');
    expect(existsSync(recipeFile(root))).toBe(true);
  }, 60_000);

  it('ends with an impossible-verdict and a kept recipe; not served again', async () => {
    const pick = await step(db, { page: 'next' });
    const id = /"task":"([^"]+)"/.exec(pick.out)?.[1];
    expect(id).toBeTruthy();
    const r = await step(db, { page: 'parallel', impossible: 'hand-backs overwrite each other', recipe: COPY_ONLY, project: 'p' });
    expect(r.code).toBe(0);
    expect(JSON.parse(readFileSync(recipeFile(root), 'utf8')).contribute).toBe(COPY_ONLY.contribute);
    expect((await step(db, { page: 'parallel' })).out).toContain('impossible here: hand-backs overwrite each other');
    await db.query(`UPDATE task SET state = 'done'`);
    expect((await step(db, { page: 'next' })).out).toMatch(/^none/m);
  }, 60_000);
});
