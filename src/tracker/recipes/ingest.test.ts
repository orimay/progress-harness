import type { Surreal } from 'surrealdb';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArgvKind } from '../argv.ts';
import { CLI } from '../cli-env.ts';
import { createMemDb } from '../db/engine.ts';
import { runStep } from '../step.ts';

/** `ingest` page: pasted docs link or note → trialled proposals, applied only on user approval. */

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
  writeFileSync(join(root, name), `#!/bin/sh\n[ -f marker ] || exit 9\nexit ${code}\n`);
  chmodSync(join(root, name), 0o755);
  return [`./${name}`];
}

/** The user's own dashboard call: the tracker derives `fromUser` from the caller. */
async function asUser(payload: unknown) {
  CLI.caller = 'user';
  try {
    return await step(payload);
  } finally {
    CLI.caller = 'agent';
  }
}

const read = async (op: string) => (await step({ page: 'recipe', op })).out;
const idOf = (out: string, op: string) => new RegExp(`\\[(\\w+)\\][^\\n]*"${op}"`).exec(out)?.[1];

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'ingest-page-'));
  writeFileSync(join(root, 'marker'), '');
  process.env.GUIDE_PROJECT_ROOT = root;
  ({ db } = await createMemDb());
});
afterEach(async () => {
  await db.close();
  vi.restoreAllMocks();
});

const paste = (proposals: unknown[]) =>
  step({ page: 'ingest', source: 'https://docs.example.com/testing', proposals });

describe('ingest page', () => {
  it('pasted docs link yields trialled proposals awaiting approval; nothing applied', async () => {
    const r = await paste([
      { op: 'opA', recipe: { cmd: ['a'] }, reason: 'docs say a', trial: tool('ok.sh', 0) },
      { op: 'opB', recipe: 'b', reason: 'docs say b', trial: tool('bad.sh', 3) },
    ]);
    expect(r.code).toBe(0);
    const list = (await step({ page: 'ingest' })).out;
    expect(list).toMatch(/awaiting-approval[^\n]*"opA"|"opA"[^\n]*awaiting-approval/);
    expect(list).toMatch(/trial-failed[^\n]*"opB"|"opB"[^\n]*trial-failed/);
    expect(list).toContain('https://docs.example.com/testing');
    expect(await read('opA')).toMatch(/no recipe/i);
    expect(await read('opB')).toMatch(/no recipe/i);
  });

  it('pasted note works the same as a link', async () => {
    const r = await step({ page: 'ingest', source: 'note: run it with --ci', proposals: [{ op: 'opN', recipe: 'n', reason: 'r', trial: tool('ok.sh', 0) }] });
    expect(r.code).toBe(0);
    expect((await step({ page: 'ingest' })).out).toMatch(/awaiting-approval/);
  });

  it('agent cannot approve; user approval applies it', async () => {
    await paste([{ op: 'opA', recipe: { cmd: ['a'] }, reason: 'docs', trial: tool('ok.sh', 0) }]);
    const id = idOf((await step({ page: 'ingest' })).out, 'opA');
    expect(id).toBeTruthy();
    expect((await step({ page: 'ingest', approve: id })).code).not.toBe(0);
    expect((await step({ page: 'ingest', approve: id, fromUser: true })).code).not.toBe(0);
    expect(await read('opA')).toMatch(/no recipe/i);
    const user = await asUser({ page: 'ingest', approve: id });
    expect(user.code).toBe(0);
    expect(await read('opA')).toContain('"cmd":["a"]');
    expect((await step({ page: 'ingest' })).out).toMatch(/applied/);
  });

  it('failed-trial proposal cannot be approved; dismissed one stays unapplied', async () => {
    await paste([
      { op: 'opB', recipe: 'b', reason: 'r', trial: tool('bad.sh', 3) },
      { op: 'opC', recipe: 'c', reason: 'r', trial: tool('ok.sh', 0) },
    ]);
    const list = (await step({ page: 'ingest' })).out;
    const b = await asUser({ page: 'ingest', approve: idOf(list, 'opB') });
    expect(b.code).not.toBe(0);
    expect(await read('opB')).toMatch(/no recipe/i);
    const d = await asUser({ page: 'ingest', dismiss: idOf(list, 'opC') });
    expect(d.code).toBe(0);
    expect(await asUser({ page: 'ingest', approve: idOf(list, 'opC') })).toMatchObject({ code: 1 });
    expect(await read('opC')).toMatch(/no recipe/i);
  });

  it('refuses missing source, empty proposals, proposal without trial', async () => {
    expect((await step({ page: 'ingest', proposals: [{ op: 'x', recipe: 1, reason: 'r', trial: ['true'] }] })).code).not.toBe(0);
    expect((await paste([])).code).not.toBe(0);
    expect((await paste([{ op: 'x', recipe: 1, reason: 'r' }])).code).not.toBe(0);
    expect(await read('x')).toMatch(/no recipe/i);
  });
});
