import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Surreal } from 'surrealdb';
import { beforeEach, describe, expect, it } from 'vitest';
import { createMemDb } from '../db/engine.ts';
import { MACHINE, resolveRecipe, reviseRecipe } from './store.ts';
import { reapTrials, recipeTrials, trialRecipe } from './trial.ts';

let db: Surreal;
let folder: string;
let trialRoot: string;
const SECRET = 'sk-ant-api03-PLANTEDsecretVALUE1234567890';

/** A fake tool in the folder: prints what it sees, exits with `code`. */
function fakeTool(name: string, code: number, extra = ''): string[] {
  const path = join(folder, name);
  writeFileSync(path, `#!/bin/sh\necho "cwd=$(pwd)"\n${extra}\nexit ${code}\n`);
  chmodSync(path, 0o755);
  return [`./${name}`];
}

beforeEach(async () => {
  ({ db } = await createMemDb());
  const base = mkdtempSync(join(tmpdir(), 'trial-test-'));
  folder = join(base, 'tree');
  trialRoot = join(base, 'trials');
  mkdirSync(folder);
  writeFileSync(join(folder, 'marker.txt'), 'real');
  await reviseRecipe(db, { op: 'fakeOp', scope: MACHINE, body: 'v1', expect: 0, reason: 'r', source: 'user' });
});

const rev = (body: unknown, source = 'user') => ({
  op: 'fakeOp', scope: MACHINE, body, expect: 1, reason: 'try', source,
});

describe('trial', () => {
  it('failing trial leaves prior version active', async () => {
    const r = await trialRecipe(db, { rev: rev('v2'), folder, probe: fakeTool('t.sh', 3), trusted: true, trialRoot });
    expect(r).toMatchObject({ adopted: false });
    expect((await resolveRecipe(db, 'fakeOp', '/'))).toMatchObject({ body: 'v1', version: 1 });
  });

  it('passing trial adopts, and runs in a copy, not the tree', async () => {
    const probe = fakeTool('t.sh', 0, 'echo changed > marker.txt');
    const r = await trialRecipe(db, { rev: rev('v2'), folder, probe, trusted: true, trialRoot });
    expect(r).toMatchObject({ adopted: true, version: 2 });
    expect((await resolveRecipe(db, 'fakeOp', '/'))?.body).toBe('v2');
    expect(readFileSync(join(folder, 'marker.txt'), 'utf8')).toBe('real');
    expect(r.output).not.toContain(`cwd=${folder}\n`);
  });

  it('untrusted recipe is blocked without consent, runs with it', async () => {
    const probe = fakeTool('t.sh', 0, 'touch ran');
    const blocked = await trialRecipe(db, { rev: rev('v2', 'web'), folder, probe, trusted: false, trialRoot });
    expect(blocked).toMatchObject({ adopted: false, blocked: expect.any(String) });
    expect((await resolveRecipe(db, 'fakeOp', '/'))?.body).toBe('v1');
    expect(await recipeTrials(db, 'fakeOp')).toHaveLength(0);
    const ok = await trialRecipe(db, { rev: rev('v2', 'web'), folder, probe, trusted: false, consent: true, trialRoot });
    expect(ok).toMatchObject({ adopted: true });
  });

  it('planted secret is absent from stored output and stored recipe', async () => {
    const probe = fakeTool('t.sh', 1, `echo "API_KEY=${SECRET}"\necho "Authorization: Bearer ${SECRET}"`);
    const r = await trialRecipe(db, { rev: rev({ cmd: ['x', `--token=${SECRET}`] }), folder, probe, trusted: true, trialRoot });
    const stored = JSON.stringify(await recipeTrials(db, 'fakeOp'));
    expect(stored).toContain('cwd=');
    expect(stored).not.toContain(SECRET);
    expect(r.output).not.toContain(SECRET);
    const ok = await trialRecipe(db, { rev: rev({ cmd: ['x', `--token=${SECRET}`] }), folder, probe: fakeTool('u.sh', 0), trusted: true, trialRoot });
    expect(ok.adopted).toBe(true);
    expect(JSON.stringify(await resolveRecipe(db, 'fakeOp', '/'))).not.toContain(SECRET);
  });

  it('trial copy is gone after the run, pass or fail', async () => {
    await trialRecipe(db, { rev: rev('v2'), folder, probe: fakeTool('t.sh', 1), trusted: true, trialRoot });
    await trialRecipe(db, { rev: rev('v2'), folder, probe: fakeTool('u.sh', 0), trusted: true, trialRoot });
    expect(existsSync(trialRoot) ? readdirSync(trialRoot) : []).toEqual([]);
  });

  it('orphans of dead runs are reaped, live ones kept', async () => {
    const dead = spawn('true');
    await new Promise(res => dead.on('exit', res));
    mkdirSync(join(trialRoot, `${dead.pid}-orphan`), { recursive: true });
    mkdirSync(join(trialRoot, `${process.pid}-live`), { recursive: true });
    expect(reapTrials(trialRoot)).toBe(1);
    expect(readdirSync(trialRoot)).toEqual([`${process.pid}-live`]);
  });
});
