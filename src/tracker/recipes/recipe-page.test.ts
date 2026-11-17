import type { Surreal } from 'surrealdb';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArgvKind } from '../argv.ts';
import { createMemDb } from '../db/engine.ts';
import { runStep } from '../step.ts';

/** `recipe` and `learn` pages, driven only through `step`, read back only through `step`. */

let db: Surreal;
let root: string;

async function step(payload: unknown): Promise<{ code: number; out: string }> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, out: out.join('\n') };
}

function tool(name: string, code: number): string[] {
  writeFileSync(join(root, name), `#!/bin/sh\nexit ${code}\n`);
  chmodSync(join(root, name), 0o755);
  return [`./${name}`];
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'recipe-page-'));
  process.env.GUIDE_PROJECT_ROOT = root;
  ({ db } = await createMemDb());
});
afterEach(async () => {
  await db.close();
  vi.restoreAllMocks();
});

const read = async (op = 'fakeOp') => (await step({ page: 'recipe', op })).out;

describe('recipe page without op', () => {
  it('lists stored ops so agent can pick one', async () => {
    await step({ page: 'learn', op: 'fakeOp', recipe: 'v1', reason: 'r', trial: tool('ok.sh', 0) });
    const r = await step({ page: 'recipe' });
    expect(r.out).toContain('fakeOp');
    expect(r.out).toContain('"op"');
  });

  it('empty store still points at learn', async () => {
    const r = await step({ page: 'recipe' });
    expect(r.out).toMatch(/learn/);
  });
});

describe('learn page', () => {
  it('records a new op through a passing trial; read shows it', async () => {
    const r = await step({ page: 'learn', op: 'fakeOp', recipe: { cmd: ['a'] }, reason: 'found x', trial: tool('ok.sh', 0) });
    expect(r.code).toBe(0);
    const out = await read();
    expect(out).toContain('version 1');
    expect(out).toContain('"cmd":["a"]');
  });

  it('failing trial writes nothing', async () => {
    const r = await step({ page: 'learn', op: 'fakeOp', recipe: 'v1', reason: 'r', trial: tool('bad.sh', 2) });
    expect(r.code).not.toBe(0);
    expect(await read()).toMatch(/no recipe/i);
  });

  it('refuses an op that already exists, points at recipe', async () => {
    await step({ page: 'learn', op: 'fakeOp', recipe: 'v1', reason: 'r', trial: tool('ok.sh', 0) });
    const r = await step({ page: 'learn', op: 'fakeOp', recipe: 'v2', reason: 'r', trial: tool('ok.sh', 0) });
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('"page":"recipe"');
    expect(await read()).toContain('"v1"');
  });

  it('refuses without a trial', async () => {
    const r = await step({ page: 'learn', op: 'fakeOp', recipe: 'v1', reason: 'r' });
    expect(r.code).not.toBe(0);
    expect(await read()).toMatch(/no recipe/i);
  });
});

describe('recipe page', () => {
  beforeEach(async () => {
    await step({ page: 'learn', op: 'fakeOp', recipe: 'v1', reason: 'first', trial: tool('ok.sh', 0) });
  });

  it('revise with current version goes through trial', async () => {
    const r = await step({ page: 'recipe', op: 'fakeOp', recipe: 'v2', expect: 1, reason: 'better', trial: tool('ok.sh', 0) });
    expect(r.code).toBe(0);
    const out = await read();
    expect(out).toContain('version 2');
    expect(out).toContain('"v2"');
  });

  it('revise without current version is refused', async () => {
    const r = await step({ page: 'recipe', op: 'fakeOp', recipe: 'v2', reason: 'better', trial: tool('ok.sh', 0) });
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('expect');
    expect(await read()).not.toContain('"v2"');
  });

  it('revise with stale version is refused, names current', async () => {
    const r = await step({ page: 'recipe', op: 'fakeOp', recipe: 'v2', expect: 0, reason: 'b', trial: tool('ok.sh', 0) });
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('1');
    expect(await read()).not.toContain('"v2"');
  });

  it('failing trial keeps prior version', async () => {
    const r = await step({ page: 'recipe', op: 'fakeOp', recipe: 'v2', expect: 1, reason: 'b', trial: tool('bad.sh', 1) });
    expect(r.code).not.toBe(0);
    expect(await read()).not.toContain('version 2');
  });

  it('pin shows on read, unpin clears it', async () => {
    expect((await step({ page: 'recipe', op: 'fakeOp', pin: true })).code).toBe(0);
    expect(await read()).toContain('pinned');
    expect((await step({ page: 'recipe', op: 'fakeOp', pin: false })).code).toBe(0);
    expect(await read()).not.toContain('pinned');
  });

  it('pin on unknown op is refused', async () => {
    expect((await step({ page: 'recipe', op: 'nope', pin: true })).code).not.toBe(0);
  });

  it('revert brings an old body back as new version', async () => {
    await step({ page: 'recipe', op: 'fakeOp', recipe: 'v2', expect: 1, reason: 'b', trial: tool('ok.sh', 0) });
    const r = await step({ page: 'recipe', op: 'fakeOp', revert: 1, expect: 2, reason: 'v2 broke', trial: tool('ok.sh', 0) });
    expect(r.code).toBe(0);
    const out = await read();
    expect(out).toContain('version 3');
    expect(out).toMatch(/current: "v1"|body: "v1"/);
  });

  // USER, 2026-11-10: guides get merged, split and retired; nothing may be lost.
  it('retire hides the op, keeps its history, and a later learn starts it again', async () => {
    const r = await step({ page: 'recipe', op: 'fakeOp', retire: true, expect: 1, reason: 'merged into otherOp' });
    expect(r.code).toBe(0);
    expect(await read()).toMatch(/no recipe/i);
    expect(await read()).toContain('retired');
    expect(await read()).toContain('"v1"');
    expect((await step({ page: 'learn', op: 'fakeOp', recipe: 'v3', reason: 'split back out', trial: tool('ok.sh', 0) })).code).toBe(0);
    const out = await read();
    expect(out).toContain('version 3');
    expect(out).toContain('"v3"');
  });

  it('retire needs the current version and a reason', async () => {
    expect((await step({ page: 'recipe', op: 'fakeOp', retire: true, reason: 'x' })).code).not.toBe(0);
    expect((await step({ page: 'recipe', op: 'fakeOp', retire: true, expect: 1 })).code).not.toBe(0);
    expect(await read()).toContain('version 1');
  });

  it('revert to missing version is refused', async () => {
    const r = await step({ page: 'recipe', op: 'fakeOp', revert: 9, expect: 1, reason: 'x', trial: tool('ok.sh', 0) });
    expect(r.code).not.toBe(0);
    expect(await read()).toContain('version 1');
  });
});

describe('help all', () => {
  it('lists recipe and learn', async () => {
    const { out } = await step({ help: 'all' });
    expect(out).toMatch(/^\s*recipe\s+\S/m);
    expect(out).toMatch(/^\s*learn\s+\S/m);
  });
});
