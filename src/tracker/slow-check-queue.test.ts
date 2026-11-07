import type { Surreal } from 'surrealdb';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskRecord } from './db/schema.ts';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { getTask, insertTask, nextLeaf } from './db/tasks.ts';
import { shortId } from './display.ts';
import { runStep } from './step.ts';

/**
 * A check learnt slow from its history is queued on a pinned snapshot of the tree: the task waits
 * deferred, the lane serves another task, and the result lands back on the task. The fake tool
 * stands in for a 20-minute suite; the slow threshold is scaled down with it (1s for 1.5s).
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const CHECK = 'sh slowtool.sh';

async function step(db: Surreal, payload: unknown): Promise<{ code: number; out: string }> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, out: out.join('\n') };
}

function git(root: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: root, stdio: 'ignore' });
}

/** Fake slow tool: sleeps, then passes only when `ready` is in the tree it runs in. */
function folder(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'harness-slow-check-')));
  git(root, 'init');
  writeFileSync(join(root, 'slowtool.sh'), 'sleep 1.5\npwd > "$HOME_MARK"\ntest -f ready\n');
  git(root, 'add', '.');
  git(root, 'commit', '-m', 'tool');
  return root;
}

const complete = (db: Surreal, task: TaskRecord) =>
  step(db, {
    page: 'complete',
    task: shortId(task.id),
    evidence: 'the fake tool passed',
    check: CHECK,
    acChecks: [{ ac: 1, checked: CHECK, result: 'exited 0 after sleeping, ready file found' }],
  });

async function waitFor(cond: () => boolean, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    if (cond()) return true;
    await new Promise(r => setTimeout(r, 100));
  }
  return cond();
}

describe('slow check queued on pinned snapshot', () => {
  let db: Surreal;
  let root: string;
  let mark: string;
  const saved = { ...process.env };

  beforeEach(async () => {
    root = folder();
    mark = join(mkdtempSync(join(tmpdir(), 'harness-slow-mark-')), 'pwd');
    process.env.GUIDE_PROJECT_ROOT = root;
    process.env.GUIDE_SLOW_CHECK_MS = '1000';
    process.env.HOME_MARK = mark;
    delete process.env.GUIDE_KEEP_FILE;
    ({ db } = await createMemDb());
  });

  afterEach(async () => {
    process.env = { ...saved };
    await db.close();
    vi.restoreAllMocks();
  });

  it('queues a learnt-slow check, frees the lane, and takes the snapshot result on re-send', async () => {
    const slow = await insertTask(db, { title: 'slow', summary: 'slow', verify: 'tool passes', acs: ['tool passes'] }, { embedding: ZERO_EMBEDDING });
    const other = await insertTask(db, { title: 'other', summary: 'other', verify: 'x', acs: ['x'] }, { embedding: ZERO_EMBEDDING });
    await step(db, { page: 'start', task: shortId(slow.id) });

    // First run is inline: no history yet. It fails (no `ready`) and teaches the duration.
    const first = await complete(db, slow);
    expect(first.out).toContain('NOT completed');
    expect((await getTask(db, slow.id))?.state).toBe('in_progress');

    writeFileSync(join(root, 'ready'), '');
    git(root, 'add', '.');
    git(root, 'commit', '-m', 'ready');

    const queued = await complete(db, slow);
    expect(queued.code).toBe(0);
    expect(queued.out).toContain('queued on pinned snapshot');
    expect((await getTask(db, slow.id))?.state).toBe('open');

    // The lane takes another task while the check runs.
    expect(shortId((await nextLeaf(db))!.id)).toBe(shortId(other.id));
    expect(await nextLeaf(db, t => t.id.toString() === other.id.toString())).toBeNull();

    // It ran in the pinned copy, not the tree.
    expect(await waitFor(() => existsSync(mark), 15_000)).toBe(true);
    expect(execFileSync('cat', [mark], { encoding: 'utf8' }).trim()).not.toBe(root);

    // Result landed: the task is served again, and re-sent complete takes it without re-running.
    expect(
      await waitFor(() => false, 0) ||
        (await (async () => {
          for (let i = 0; i < 150; i++) {
            const served = await nextLeaf(db, t => t.id.toString() === other.id.toString());
            if (served) return shortId(served.id) === shortId(slow.id);
            await new Promise(r => setTimeout(r, 100));
          }
          return false;
        })()),
    ).toBe(true);
    await step(db, { page: 'start', task: shortId(slow.id) });
    const done = await complete(db, slow);
    expect(done.out).not.toContain('NOT completed');
    expect((await getTask(db, slow.id))?.state).toBe('validating');
  }, 60_000);

  it('a fast check runs inline and the task moves on', async () => {
    writeFileSync(join(root, 'ready'), '');
    git(root, 'add', '.');
    git(root, 'commit', '-m', 'ready');
    process.env.GUIDE_SLOW_CHECK_MS = '600000';
    const task = await insertTask(db, { title: 'fast', summary: 'fast', verify: 'tool passes', acs: ['tool passes'] }, { embedding: ZERO_EMBEDDING });
    await step(db, { page: 'start', task: shortId(task.id) });
    const again = await complete(db, task);
    expect(again.out).not.toContain('queued');
    expect((await getTask(db, task.id))?.state).toBe('validating');
  }, 60_000);
});
