import type { Surreal } from 'surrealdb';
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { insertTask } from './db/tasks.ts';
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
    expect((await step(db, { page: 'parallel', repair: true })).code).toBe(0);
    expect((await step(db, { page: 'parallel' })).out).toContain('parallel: on');
    expect(existsSync(recipeFile(root))).toBe(true);
  }, 60_000);

  it('ends with an impossible-verdict and a kept recipe; not served again', async () => {
    const pick = await step(db, { page: 'next' });
    const id = /"task":"([^"]+)"/.exec(pick.out)?.[1];
    expect(id).toBeTruthy();
    const r = await step(db, { page: 'parallel', impossible: 'hand-backs overwrite each other', recipe: COPY_ONLY });
    expect(r.code).toBe(0);
    expect(JSON.parse(readFileSync(recipeFile(root), 'utf8')).contribute).toBe(COPY_ONLY.contribute);
    expect((await step(db, { page: 'parallel' })).out).toContain('impossible here: hand-backs overwrite each other');
    await db.query(`UPDATE task SET state = 'done'`);
    expect((await step(db, { page: 'next' })).out).toMatch(/^none/m);
  }, 60_000);

  it('is filed while a worker holds an in-progress task, and the check is recorded', async () => {
    await insertTask(db, { title: 'busy', summary: 'busy', tags: ['x'] }, { embedding: Array.from({ length: 384 }, () => 0) });
    await db.query(`UPDATE task SET state = 'in_progress'`);
    await step(db, { role: 'task' });
    const st = JSON.parse(readFileSync(join(root, '.guide', 'parallel-state.json'), 'utf8'));
    expect(st.researchCheck.outcome).toBe(`filed ${st.researchTask}`);
    const [rows] = await db.query<[{ summary: string }[]]>('SELECT summary FROM type::record($id)', { id: st.researchTask });
    expect(rows[0]?.summary).toMatch(/parallel lanes/);
    await step(db, { role: 'task' });
    expect(JSON.parse(readFileSync(join(root, '.guide', 'parallel-state.json'), 'utf8')).researchCheck.outcome).toMatch(/^research live task:/);
  }, 60_000);
});

describe('parallel research task home', () => {
  it('lands in the harness tracker, not the project backlog, and is not refiled', async () => {
    const { ensureParallelResearch } = await import('./parallel-page.ts');
    const root = mkdtempSync(join(tmpdir(), 'parallel-project-'));
    mkdirSync(join(root, '.guide'));
    const harnessRoot = mkdtempSync(join(tmpdir(), 'parallel-harness-'));
    mkdirSync(join(harnessRoot, '.guide'));
    const { db: project } = await createMemDb();
    const { db: harness } = await createMemDb();
    const opener = { root: harnessRoot, open: async () => new Proxy(harness, { get: (t, k) => (k === 'close' ? async () => undefined : Reflect.get(t, k)) }) };
    await ensureParallelResearch(project, root, opener);
    await ensureParallelResearch(project, root, opener);
    const count = async (d: Surreal) => (await d.query<[{ c: number }[]]>('SELECT count() AS c FROM task GROUP ALL'))[0][0]?.c ?? 0;
    expect(await count(project)).toBe(0);
    expect(await count(harness)).toBe(1);
    const [rows] = await harness.query<[{ summary: string; title: string }[]]>('SELECT summary, title FROM task');
    expect(rows[0]?.title).toContain(root);
    const st = JSON.parse(readFileSync(join(root, '.guide', 'parallel-state.json'), 'utf8'));
    expect(st.researchCheck.outcome).toMatch(/^research live task:/);
    await project.close();
    await harness.close();
  }, 60_000);

  it('a live research task filed in the project tracker is not refiled in the harness', async () => {
    const { ensureParallelResearch } = await import('./parallel-page.ts');
    const root = mkdtempSync(join(tmpdir(), 'parallel-project-'));
    mkdirSync(join(root, '.guide'));
    const harnessRoot = mkdtempSync(join(tmpdir(), 'parallel-harness-'));
    mkdirSync(join(harnessRoot, '.guide'));
    const { db: project } = await createMemDb();
    const { db: harness } = await createMemDb();
    await ensureParallelResearch(project, root, null);
    const opener = { root: harnessRoot, open: async () => new Proxy(harness, { get: (t, k) => (k === 'close' ? async () => undefined : Reflect.get(t, k)) }) };
    await ensureParallelResearch(project, root, opener);
    const count = async (d: Surreal) => (await d.query<[{ c: number }[]]>('SELECT count() AS c FROM task GROUP ALL'))[0][0]?.c ?? 0;
    expect(await count(project)).toBe(1);
    expect(await count(harness)).toBe(0);
    await project.close();
    await harness.close();
  }, 60_000);
});
