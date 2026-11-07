import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Surreal } from 'surrealdb';
import { beforeEach, describe, expect, it } from 'vitest';
import { createMemDb } from '../db/engine.ts';
import { resolveRecipe, reviseRecipe } from './store.ts';
import { reuseRecipe } from './trial.ts';

let db: Surreal;
let a: string;
let b: string;
let trialRoot: string;

function probe(code: number): string[] {
  const p = join(b, 'probe.sh');
  writeFileSync(p, `#!/bin/sh\nexit ${code}\n`);
  chmodSync(p, 0o755);
  return ['./probe.sh'];
}

beforeEach(async () => {
  ({ db } = await createMemDb());
  const base = mkdtempSync(join(tmpdir(), 'reuse-test-'));
  a = join(base, 'projA');
  b = join(base, 'projB');
  trialRoot = join(base, 'trials');
  mkdirSync(a);
  mkdirSync(b);
  await reviseRecipe(db, { op: 'fakeOp', scope: a, body: 'fromA', expect: 0, reason: 'learned in A', source: 'agent' });
});

describe('reuse across projects', () => {
  it('B does not see A recipe before reuse', async () => {
    expect(await resolveRecipe(db, 'fakeOp', b)).toBeNull();
  });

  it('A recipe resolves in B after a passing trial', async () => {
    const r = await reuseRecipe(db, { op: 'fakeOp', folder: b, probe: probe(0), trialRoot });
    expect(r).toMatchObject({ adopted: true });
    expect(await resolveRecipe(db, 'fakeOp', b)).toMatchObject({ body: 'fromA' });
  });

  it('failing trial in B leaves B without it', async () => {
    const r = await reuseRecipe(db, { op: 'fakeOp', folder: b, probe: probe(1), trialRoot });
    expect(r).toMatchObject({ adopted: false });
    expect(await resolveRecipe(db, 'fakeOp', b)).toBeNull();
  });

  it('nothing to reuse when no other project has the op', async () => {
    const r = await reuseRecipe(db, { op: 'otherOp', folder: b, probe: probe(0), trialRoot });
    expect(r).toMatchObject({ adopted: false, blocked: expect.any(String) });
  });

  it('folder-level recipe in B overrides the reused one', async () => {
    await reuseRecipe(db, { op: 'fakeOp', folder: b, probe: probe(0), trialRoot });
    await reviseRecipe(db, { op: 'fakeOp', scope: b, body: 'fromB', expect: 0, reason: 'B own', source: 'user' });
    expect(await resolveRecipe(db, 'fakeOp', b)).toMatchObject({ body: 'fromB', scope: b });
    expect(await resolveRecipe(db, 'fakeOp', a)).toMatchObject({ body: 'fromA' });
  });
});
