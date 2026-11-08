import type { Surreal } from 'surrealdb';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArgvKind } from './argv.ts';
import { CLI, type Caller } from './cli-env.ts';
import { createMemDb } from './db/engine.ts';
import { completeTask, insertTask } from './db/tasks.ts';
import { runStep } from './step.ts';

/**
 * A standing ruling filed through `discovery` became a plain context row: linked task by task,
 * and expired once no task cited it. Ruling-shaped discovery is refused toward the topic page;
 * a row the USER wrote never starts an orphan countdown.
 */

const ROOT = mkdtempSync(join(tmpdir(), 'harness-discovery-ruling-'));

async function step(db: Surreal, caller: Caller, payload: unknown) {
  const out: string[] = [];
  const spy = (...args: unknown[]) => void out.push(args.map(String).join(' '));
  const log = vi.spyOn(console, 'log').mockImplementation(spy);
  const error = vi.spyOn(console, 'error').mockImplementation(spy);
  const prev = CLI.caller;
  CLI.caller = caller;
  try {
    const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
    return { code, out: out.join('\n') };
  } finally {
    CLI.caller = prev;
    log.mockRestore();
    error.mockRestore();
  }
}

async function contextRows(db: Surreal) {
  const [rows] = await db.query<[{ text: string; counter?: number | null }[]]>(
    'SELECT text, counter FROM context',
  );
  return rows ?? [];
}

describe('ruling-shaped discovery', () => {
  let db: Surreal;
  beforeEach(async () => {
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
  });
  afterEach(async () => {
    await db.close();
  });

  it('a plain finding still lands as a context row', async () => {
    const r = await step(db, 'agent', { page: 'discovery', text: 'the cache key omits the tag' });
    expect(r.out).toContain('saved to shared context');
    expect((await contextRows(db)).map(c => c.text)).toEqual(['the cache key omits the tag']);
  });

  it.each([
    { text: 'never load the machine', ruling: true },
    { text: 'USER RULING 2026-11-01: never load the machine on purpose' },
    { text: 'Standing rule: tests are black-box only' },
  ])('refuses %j toward the topic page, storing nothing', async extra => {
    const r = await step(db, 'agent', { page: 'discovery', ...extra });
    expect(r.out).toContain('{"page":"topic"');
    expect(r.out).not.toContain('saved to shared context');
    expect(await contextRows(db)).toEqual([]);
  });

  it('a word like "rules" inside a finding is not a ruling', async () => {
    const r = await step(db, 'agent', { page: 'discovery', text: 'lint rules skip generated files' });
    expect(r.out).toContain('saved to shared context');
  });
});

describe('user-written context rows', () => {
  let db: Surreal;
  beforeEach(async () => {
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
  });
  afterEach(async () => {
    await db.close();
  });

  it('never start an orphan countdown; agent rows do', async () => {
    await step(db, 'user', { page: 'discovery', text: 'user wrote this row' });
    await step(db, 'agent', { page: 'discovery', text: 'agent wrote this row' });
    const task = await insertTask(
      db,
      { title: 'root', summary: 'root', verify: 'done' },
      { embedding: new Array<number>(384).fill(0) },
    );
    await completeTask(db, task.id);
    await completeTask(db, task.id);
    const byText = Object.fromEntries((await contextRows(db)).map(c => [c.text, c.counter ?? null]));
    expect(byText['user wrote this row']).toBeNull();
    expect(typeof byText['agent wrote this row']).toBe('number');
  });
});
