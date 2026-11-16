import type { Surreal } from 'surrealdb';
import { beforeEach, describe, expect, it } from 'vitest';
import { createMemDb } from '../db/engine.ts';
import { activeRecipes, needsRealTree, useRecipes } from '../checkspace.ts';
import { SEED } from './seed.ts';
import { trialRecipe } from './trial.ts';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  listRecipes,
  loadRecipes,
  markRecipeVerified,
  recentAutoRevisions,
  MACHINE,
  pinRecipe,
  recipeHistory,
  recipeStale,
  sourceFingerprint,
  projectFingerprint,
  resolveRecipe,
  rehomeRecipes,
  reviseRecipe,
} from './store.ts';

let db: Surreal;
beforeEach(async () => {
  ({ db } = await createMemDb());
});

const human = { reason: 'set by test', source: 'user' };

describe('scope', () => {
  it('nearest folder beats parent folder beats machine level', async () => {
    await reviseRecipe(db, { op: 'fakeTool', scope: MACHINE, body: 'machine', expect: 0, ...human });
    await reviseRecipe(db, { op: 'fakeTool', scope: '/w', body: 'w', expect: 0, ...human });
    await reviseRecipe(db, { op: 'fakeTool', scope: '/w/a', body: 'a', expect: 0, ...human });
    expect((await resolveRecipe(db, 'fakeTool', '/w/a/b/c'))?.body).toBe('a');
    expect((await resolveRecipe(db, 'fakeTool', '/w/ab'))?.body).toBe('w');
    expect((await resolveRecipe(db, 'fakeTool', '/elsewhere'))?.body).toBe('machine');
    expect(await resolveRecipe(db, 'nothing', '/w/a')).toBeNull();
  });
});

describe('compare-and-set', () => {
  it('second writer on the same version gets a conflict and the current version', async () => {
    await reviseRecipe(db, { op: 'fakeTool', scope: MACHINE, body: 1, expect: 0, ...human });
    const [x, y] = await Promise.all([
      reviseRecipe(db, { op: 'fakeTool', scope: MACHINE, body: 'x', expect: 1, ...human }),
      reviseRecipe(db, { op: 'fakeTool', scope: MACHINE, body: 'y', expect: 1, ...human }),
    ]);
    const outcomes = [x, y].map(r => ('conflict' in r ? 'conflict' : 'ok')).sort();
    expect(outcomes).toEqual(['conflict', 'ok']);
    const lost = 'conflict' in x ? x : y;
    expect(lost).toMatchObject({ conflict: { current: 2 } });
    expect((await resolveRecipe(db, 'fakeTool', '/'))?.version).toBe(2);
  });

  it('stale version is refused even when nobody races', async () => {
    await reviseRecipe(db, { op: 'fakeTool', scope: MACHINE, body: 1, expect: 0, ...human });
    const r = await reviseRecipe(db, { op: 'fakeTool', scope: MACHINE, body: 2, expect: 0, ...human });
    expect(r).toMatchObject({ conflict: { current: 1 } });
  });
});

describe('pin', () => {
  it('pinned op refuses automatic revision but takes a human one', async () => {
    await reviseRecipe(db, { op: 'fakeTool', scope: MACHINE, body: 1, expect: 0, ...human });
    await pinRecipe(db, 'fakeTool', MACHINE, true);
    const auto = await reviseRecipe(db, {
      op: 'fakeTool', scope: MACHINE, body: 2, expect: 1, reason: 'learnt', source: 'harness', auto: true,
    });
    expect(auto).toMatchObject({ refused: expect.stringContaining('pinned') as string });
    expect((await resolveRecipe(db, 'fakeTool', '/'))?.body).toBe(1);
    const manual = await reviseRecipe(db, { op: 'fakeTool', scope: MACHINE, body: 3, expect: 1, ...human });
    expect(manual).toMatchObject({ version: 2 });
  });
});

describe('composition', () => {
  it('refuses a cycle and names its path', async () => {
    await reviseRecipe(db, { op: 'a', scope: MACHINE, body: 0, uses: ['b'], expect: 0, ...human });
    await reviseRecipe(db, { op: 'b', scope: MACHINE, body: 0, uses: ['c'], expect: 0, ...human });
    const r = await reviseRecipe(db, { op: 'c', scope: MACHINE, body: 0, uses: ['a'], expect: 0, ...human });
    expect(r).toMatchObject({ refused: expect.stringContaining('c → a → b → c') as string });
    expect(await resolveRecipe(db, 'c', '/')).toBeNull();
  });

  it('refuses an op that uses itself', async () => {
    const r = await reviseRecipe(db, { op: 'a', scope: MACHINE, body: 0, uses: ['a'], expect: 0, ...human });
    expect(r).toMatchObject({ refused: expect.stringContaining('a → a') as string });
  });

  it('accepts a diamond', async () => {
    await reviseRecipe(db, { op: 'd', scope: MACHINE, body: 0, expect: 0, ...human });
    await reviseRecipe(db, { op: 'b', scope: MACHINE, body: 0, uses: ['d'], expect: 0, ...human });
    await reviseRecipe(db, { op: 'c', scope: MACHINE, body: 0, uses: ['d'], expect: 0, ...human });
    const r = await reviseRecipe(db, { op: 'a', scope: MACHINE, body: 0, uses: ['b', 'c'], expect: 0, ...human });
    expect(r).toMatchObject({ version: 1 });
  });
});

describe('history', () => {
  it('lists every version with its reason and source', async () => {
    await reviseRecipe(db, { op: 'fakeTool', scope: '/w', body: 1, expect: 0, reason: 'first', source: 'seed' });
    await reviseRecipe(db, { op: 'fakeTool', scope: '/w', body: 2, expect: 1, reason: 'second', source: 'user' });
    await reviseRecipe(db, { op: 'fakeTool', scope: '/w', body: 3, expect: 1, reason: 'stale', source: 'user' });
    const h = await recipeHistory(db, 'fakeTool', '/w');
    expect(h.map(v => [v.version, v.reason, v.source, v.body])).toEqual([
      [1, 'first', 'seed', 1],
      [2, 'second', 'user', 2],
    ]);
  });
});

describe('checkspace resolves through the store', () => {
  it('a folder recipe changes what checkspace decides; unset ops fall back to seed', async () => {
    await reviseRecipe(db, {
      op: 'realTree', scope: '/w', expect: 0, ...human,
      body: [{ re: String.raw`\bfaketool\b`, why: 'it drives fake tool' }],
    });
    try {
      useRecipes(await loadRecipes(db, '/w/sub'));
      expect(needsRealTree('faketool run')).toBe('it drives fake tool');
      expect(activeRecipes().fileList).toEqual(SEED.fileList);
      useRecipes(await loadRecipes(db, '/other'));
      expect(needsRealTree('faketool run')).toBeNull();
    } finally {
      useRecipes(SEED);
    }
  });
});

describe('list', () => {
  it('lists every op at the folder scopes with history, trust and lastVerified', async () => {
    await reviseRecipe(db, { op: 'a', scope: MACHINE, body: 1, expect: 0, reason: 'r', source: 'seed' });
    await reviseRecipe(db, { op: 'b', scope: '/w', body: 1, expect: 0, reason: 'r', source: 'task:x' });
    await reviseRecipe(db, { op: 'b', scope: '/w', body: 2, expect: 1, reason: 'r2', source: 'task:x' });
    await reviseRecipe(db, { op: 'c', scope: '/other', body: 1, expect: 0, ...human });
    const list = await listRecipes(db, '/w/sub');
    expect(list.map(r => [r.op, r.scope, r.trust, r.lastVerified, r.history.length])).toEqual([
      ['b', '/w', 'untrusted', null, 2],
      ['a', MACHINE, 'trusted', null, 1],
    ]);
    expect(await markRecipeVerified(db, 'b', '/w')).toBe(true);
    expect(await markRecipeVerified(db, 'none', '/w')).toBe(false);
    const b = (await listRecipes(db, '/w')).find(r => r.op === 'b');
    expect(b?.lastVerified).toBeInstanceOf(Date);
  });

  it('a passed trial makes an untrusted op trialled and stamps lastVerified; a failed one does not', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'list-trial-'));
    const rev = { op: 'd', scope: '/w', body: 1, expect: 0, reason: 'r', source: 'task:x' };
    await trialRecipe(db, { rev, folder: dir, probe: ['false'], trusted: false, consent: true });
    expect(await listRecipes(db, '/w')).toEqual([]);
    await trialRecipe(db, { rev, folder: dir, probe: ['true'], trusted: false, consent: true });
    const [d] = await listRecipes(db, '/w');
    expect(d.trust).toBe('trialled');
    expect(d.lastVerified).toBeInstanceOf(Date);
  });
});

describe('recent auto revisions', () => {
  it('returns only auto versions, newest first, with reason and failure flag', async () => {
    await reviseRecipe(db, { op: 'a', scope: '/w', body: 1, expect: 0, ...human });
    await reviseRecipe(db, { op: 'a', scope: '/w', body: 2, expect: 1, reason: 'tidy', source: 'harness', auto: true });
    await reviseRecipe(db, { op: 'a', scope: '/w', body: 3, expect: 2, reason: 'check broke', source: 'harness', auto: true, failed: true });
    const r = await recentAutoRevisions(db, 10);
    expect(r.map(v => [v.op, v.version, v.reason, v.failed])).toEqual([
      ['a', 3, 'check broke', true],
      ['a', 2, 'tidy', false],
    ]);
    expect(await recentAutoRevisions(db, 1)).toHaveLength(1);
  });

  it('orders same-tick versions of one op newest first', async () => {
    await reviseRecipe(db, { op: 'a', scope: '/w', body: 1, expect: 0, reason: 'one', source: 'harness', auto: true });
    await reviseRecipe(db, { op: 'a', scope: '/w', body: 2, expect: 1, reason: 'two', source: 'harness', auto: true });
    await reviseRecipe(db, { op: 'a', scope: '/w', body: 3, expect: 2, reason: 'three', source: 'harness', auto: true });
    await db.query("UPDATE recipe_version SET at = d'2026-01-01T00:00:00Z'");
    for (let i = 0; i < 5; i++) {
      expect((await recentAutoRevisions(db, 10)).map(v => v.version)).toEqual([3, 2, 1]);
    }
  });
});

describe('staleness', () => {
  const learned = [{ re: 'faketool', why: 'learned' }];
  async function trialled(fingerprint: string) {
    const dir = mkdtempSync(join(tmpdir(), 'stale-'));
    const rev = { op: 'realTree', scope: '/w', body: learned, expect: 0, reason: 'r', source: 'task:x' };
    const r = await trialRecipe(db, { rev, folder: dir, probe: ['true'], trusted: false, consent: true, fingerprint });
    expect(r.adopted).toBe(true);
  }

  it('fingerprint change flags the recipe stale and loadRecipes falls back to the seed until re-trialled', async () => {
    await trialled('fp-1');
    expect(await recipeStale(db, 'realTree', '/w', 'fp-2')).toBe(true);
    expect((await loadRecipes(db, '/w', 'fp-2')).realTree).toEqual(SEED.realTree);
    await markRecipeVerified(db, 'realTree', '/w', 'fp-2');
    expect(await recipeStale(db, 'realTree', '/w', 'fp-2')).toBe(false);
    expect((await loadRecipes(db, '/w', 'fp-2')).realTree).toEqual(learned);
  });

  it('unchanged fingerprint is not flagged', async () => {
    await trialled('fp-1');
    expect(await recipeStale(db, 'realTree', '/w', 'fp-1')).toBe(false);
    expect((await loadRecipes(db, '/w', 'fp-1')).realTree).toEqual(learned);
  });


  it('wired: a trial stamps the folder fingerprint itself; editing a top-level config file makes the step loader use the seed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'stale-wired-'));
    writeFileSync(join(dir, 'config.json'), '{"a":1}');
    writeFileSync(join(dir, 'notes.md'), 'x');
    const rev = { op: 'realTree', scope: dir, body: learned, expect: 0, reason: 'r', source: 'task:x' };
    expect((await trialRecipe(db, { rev, folder: dir, probe: ['true'], trusted: false, consent: true })).adopted).toBe(true);
    expect((await loadRecipes(db, dir, projectFingerprint(dir))).realTree).toEqual(learned);
    writeFileSync(join(dir, 'notes.md'), 'prose edit');
    expect(await recipeStale(db, 'realTree', dir, projectFingerprint(dir))).toBe(false);
    writeFileSync(join(dir, 'config.json'), '{"a":2}');
    expect(await recipeStale(db, 'realTree', dir, projectFingerprint(dir))).toBe(true);
    expect((await loadRecipes(db, dir, projectFingerprint(dir))).realTree).toEqual(SEED.realTree);
  });
  it('sourceFingerprint changes with a source file or tool version, not otherwise', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fp-'));
    writeFileSync(join(dir, 'lock'), 'a');
    const a = sourceFingerprint(dir, ['lock', 'missing'], ['tool 1']);
    expect(sourceFingerprint(dir, ['lock', 'missing'], ['tool 1'])).toBe(a);
    expect(sourceFingerprint(dir, ['lock', 'missing'], ['tool 2'])).not.toBe(a);
    writeFileSync(join(dir, 'lock'), 'b');
    expect(sourceFingerprint(dir, ['lock', 'missing'], ['tool 1'])).not.toBe(a);
  });
});

describe('folder move', () => {
  it('a moved project keeps its recipes, versions and trials', async () => {
    await rehomeRecipes(db, '/old/p');
    await reviseRecipe(db, { op: 'fakeTool', scope: '/old/p', body: 'p', expect: 0, ...human });
    await reviseRecipe(db, { op: 'fakeTool', scope: '/old/p/sub', body: 'sub', expect: 0, ...human });
    await reviseRecipe(db, { op: 'fakeTool', scope: '/old/px', body: 'other', expect: 0, ...human });
    await db.query("CREATE recipe_trial CONTENT { op: 'fakeTool', scope: '/old/p', adopted: true, at: time::now() }");
    await rehomeRecipes(db, '/new/p');
    expect((await resolveRecipe(db, 'fakeTool', '/new/p'))?.body).toBe('p');
    expect((await resolveRecipe(db, 'fakeTool', '/new/p/sub'))?.body).toBe('sub');
    expect(await resolveRecipe(db, 'fakeTool', '/old/p')).toBeNull();
    expect((await resolveRecipe(db, 'fakeTool', '/old/px'))?.body).toBe('other');
    expect((await recipeHistory(db, 'fakeTool', '/new/p')).length).toBe(1);
    const [trials] = await db.query<[unknown[]]>("SELECT * FROM recipe_trial WHERE scope = '/new/p'");
    expect(trials.length).toBe(1);
    expect((await reviseRecipe(db, { op: 'fakeTool', scope: '/new/p', body: 'p2', expect: 1, ...human }))).toEqual({ version: 2 });
  });
});
