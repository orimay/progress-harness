// oxlint-disable typescript/require-await -- same reason as ac-page.test.ts: the port is async.
import type { Surreal } from 'surrealdb';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { insertTask, nextLeaf, setTaskState } from './db/tasks.ts';
import { shortId } from './display.ts';
import { runStep } from './step.ts';

/**
 * `research` — a parent spawns research records that run beside it: never served, never pending
 * children, never blocking `complete`, capped and deduped.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-research-root-'));

async function step(db: Surreal, payload: unknown): Promise<{ code: number; out: string }> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  const err = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  err.mockRestore();
  return { code, out: out.join('\n') };
}

const FINISH = {
  evidence: 'did it',
  check: 'node -e "process.exit(0)"',
  acChecks: [
    {
      ac: 1,
      checked: 'node -e "process.exit(0)"',
      result: 'exit 0, one test passed',
      reachedFrom: 'src/extension/index.ts activate → code under test',
    },
  ],
};
const idOf = (out: string): string => /research (r\w+)/.exec(out)?.[1] ?? '';

describe('research page', () => {
  let db: Surreal;

  beforeEach(async () => {
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    ({ db } = await createMemDb());
  });

  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
  });

  const seed = async (title = 'Parent') => {
    const task = await insertTask(db, { title, summary: title }, { embedding: ZERO_EMBEDDING });
    await setTaskState(db, task.id, 'in_progress');
    return shortId(task.id);
  };
  const spawn = (task: string, question: string) =>
    step(db, {
      page: 'research',
      task,
      question,
      context: 'file a.ts holds X',
      skills: ['simplify'],
    });

  it('spawns a record and reads it back by id and in the list', async () => {
    const sid = await seed();
    const made = await spawn(sid, 'How does X work?');
    expect(made.code).toBe(0);
    const rid = idOf(made.out);
    expect(rid).not.toBe('');
    const one = await step(db, { page: 'research', task: sid, id: rid });
    expect(one.code).toBe(0);
    expect(one.out).toContain('How does X work?');
    expect(one.out).toContain('file a.ts holds X');
    expect(one.out).toContain('simplify');
    expect(one.out).toContain('running');
    const list = await step(db, { page: 'research', task: sid });
    expect(list.out).toContain(rid);
  });

  it('refuses a spawn with no question', async () => {
    const sid = await seed();
    expect((await step(db, { page: 'research', task: sid, context: 'c' })).code).toBe(1);
  });

  it('returns the running record for the same question instead of a second one', async () => {
    const sid = await seed();
    const a = idOf((await spawn(sid, 'Same?')).out);
    const b = await spawn(sid, '  same? ');
    expect(b.code).toBe(0);
    expect(idOf(b.out)).toBe(a);
    expect(b.out).toMatch(/already running/i);
    const list = await step(db, { page: 'research', task: sid });
    expect(list.out).toContain('1 research record');
  });

  it('refuses a 4th running record on one parent, with a reason', async () => {
    const sid = await seed();
    for (const q of ['q1', 'q2', 'q3']) expect((await spawn(sid, q)).code).toBe(0);
    const fourth = await spawn(sid, 'q4');
    expect(fourth.code).toBe(1);
    expect(fourth.out).toMatch(/3 running/);
  });

  it('refuses past the per-run total even when earlier ones finished', async () => {
    const sid = await seed();
    for (const q of ['a', 'b', 'c', 'd', 'e']) {
      const made = await spawn(sid, q);
      expect(made.code).toBe(0);
      expect(
        (await step(db, { page: 'research', task: sid, id: idOf(made.out), answer: 'done' })).code,
      ).toBe(0);
    }
    const sixth = await spawn(sid, 'f');
    expect(sixth.code).toBe(1);
    expect(sixth.out).toMatch(/this run/);
  });

  it('refuses past the global running cap across parents', async () => {
    let refused: { code: number; out: string } | undefined;
    for (let p = 0; p < 4 && !refused; p++) {
      const sid = await seed(`P${p}`);
      for (const q of ['x', 'y']) {
        const r = await spawn(sid, q);
        if (r.code !== 0) refused = r;
      }
    }
    expect(refused?.code).toBe(1);
    expect(refused?.out).toMatch(/tracker-wide/);
  });

  it('is never served by the router and never blocks complete', async () => {
    const sid = await seed();
    await spawn(sid, 'q');
    const leaf = await nextLeaf(db);
    expect(leaf === null || shortId(leaf.id) === sid).toBe(true);
    const done = await step(db, { page: 'complete', files: [], task: sid, ...FINISH });
    expect(done.code).toBe(0);
  });

  it('warns on complete about an answered result never read, not about a read one', async () => {
    const sid = await seed();
    const unread = idOf((await spawn(sid, 'unread one')).out);
    const read = idOf((await spawn(sid, 'read one')).out);
    await step(db, { page: 'research', task: sid, id: unread, answer: 'A1' });
    await step(db, { page: 'research', task: sid, id: read, answer: 'A2' });
    const shown = await step(db, { page: 'research', task: sid, id: read });
    expect(shown.out).toContain('A2');
    const done = await step(db, { page: 'complete', files: [], task: sid, ...FINISH });
    expect(done.code).toBe(0);
    expect(done.out).toMatch(new RegExp(`unread.*${unread}`, 'i'));
    expect(done.out).not.toContain(read);
  });

  it('marks running records abandoned when the parent completes', async () => {
    const sid = await seed();
    const rid = idOf((await spawn(sid, 'q')).out);
    await step(db, { page: 'complete', files: [], task: sid, ...FINISH });
    const one = await step(db, { page: 'research', task: sid, id: rid });
    expect(one.out).toContain('abandoned');
  });

  it('marks running records abandoned when the parent is stopped, and keeps finished ones', async () => {
    const sid = await seed();
    const running = idOf((await spawn(sid, 'q1')).out);
    const failed = idOf((await spawn(sid, 'q2')).out);
    await step(db, { page: 'research', task: sid, id: failed, failed: 'hung', timedOut: true });
    await step(db, { page: 'state', task: sid, to: 'open' });
    expect((await step(db, { page: 'research', task: sid, id: running })).out).toContain(
      'abandoned',
    );
    expect((await step(db, { page: 'research', task: sid, id: failed })).out).toContain(
      'timed-out',
    );
  });
});
