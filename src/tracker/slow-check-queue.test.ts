import type { Surreal } from 'surrealdb';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskRecord } from './db/schema.ts';
import { slow } from '../test-scale.ts';
import { ArgvKind } from './argv.ts';
import { slowCheckRows } from './checkspace.ts';
import { createMemDb } from './db/engine.ts';
import { getTask, insertTask, nextLeaf } from './db/tasks.ts';
import { shortId } from './display.ts';
import { SEED } from './recipes/seed.ts';
import { judgeSlowChecks, runStep } from './step.ts';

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

function vcs(root: string, ...args: string[]): void {
  execFileSync(SEED.vcs.name, ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd: root,
    stdio: 'ignore',
  });
}

/** Fake slow tool: sleeps, then passes only when `ready` is in the tree it runs in. */
function folder(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'harness-slow-check-')));
  vcs(root, 'init');
  writeFileSync(
    join(root, 'slowtool.sh'),
    'echo run >> "$HOME_MARK.count"\nwhile [ -f "$HOME_MARK.hold" ]; do sleep 0.1; done\nsleep 1.5\npwd > "$HOME_MARK"\necho tool-said-no-ready\ntest -f ready\n',
  );
  vcs(root, 'add', '.');
  vcs(root, 'commit', '-m', 'tool');
  return root;
}

const complete = (db: Surreal, task: TaskRecord) =>
  step(db, {
    page: 'complete',
    files: [],
    task: shortId(task.id),
    evidence: 'the fake tool passed',
    check: CHECK,
    acChecks: [
      {
        ac: 1,
        checked: CHECK,
        result: 'exited 0 after sleeping, ready file found',
        reachedFrom: 'src/extension/index.ts activate → code under test',
      },
    ],
  });

/** Every distinct `state: reason` the board row showed, in order. */
let seen: string[] = [];
function look(root: string): void {
  for (const r of slowCheckRows(root)) {
    const line = `${r.state}: ${r.reason}`;
    if (seen.at(-1) !== line) seen.push(line);
  }
}

async function judgeUntil(db: Surreal, cond: () => Promise<boolean>): Promise<boolean> {
  for (let i = 0, end = Date.now() + slow(20_000); i < 200 || Date.now() < end; i++) {
    look(process.env.GUIDE_PROJECT_ROOT!);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await judgeSlowChecks(db);
    log.mockRestore();
    look(process.env.GUIDE_PROJECT_ROOT!);
    if (await cond()) return true;
    await new Promise(r => setTimeout(r, 100));
  }
  return false;
}

async function waitFor(cond: () => boolean, ms: number): Promise<boolean> {
  for (const end = Date.now() + slow(ms); Date.now() < end; ) {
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
    seen = [];
  });

  afterEach(async () => {
    process.env = { ...saved };
    await db.close();
    vi.restoreAllMocks();
  });

  it(
    'queues a learnt-slow check, frees the lane, and takes the snapshot result on re-send',
    async () => {
      const slow = await insertTask(
        db,
        { title: 'slow', summary: 'slow', verify: 'tool passes', acs: ['tool passes'] },
        { embedding: ZERO_EMBEDDING },
      );
      const other = await insertTask(
        db,
        { title: 'other', summary: 'other', verify: 'x', acs: ['x'] },
        { embedding: ZERO_EMBEDDING },
      );
      await step(db, { page: 'start', task: shortId(slow.id) });

      // First run is inline: no history yet. It fails (no `ready`) and teaches the duration.
      const first = await complete(db, slow);
      expect(first.out).toContain('NOT completed');
      expect((await getTask(db, slow.id))?.state).toBe('in_progress');

      writeFileSync(join(root, 'ready'), '');
      vcs(root, 'add', '.');
      vcs(root, 'commit', '-m', 'ready');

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

      // The harness judges the landed result: the task completes with no worker re-sending.
      expect(
        await judgeUntil(db, async () => (await getTask(db, slow.id))?.state === 'validating'),
      ).toBe(true);
      // The board row: one per check, reason renewed at each decision, verdict kept after settling.
      expect(seen[0]).toMatch(
        /^running: marked slow \(last run \d+(\.\d)?s ≥ 1s\), queued on pinned snapshot$/,
      );
      expect(seen.at(-1)).toMatch(/^passed: passed in pinned snapshot, run took \d+(\.\d)?s$/);
      const rows = slowCheckRows(root);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ task: slow.id.toString(), cmd: CHECK, state: 'passed' });
      expect(Date.parse(rows[0]!.queuedAt)).toBeLessThanOrEqual(Date.parse(rows[0]!.at));
      // The run's own time, not queue-to-verdict (which counts the wait for a judge, and sleep).
      expect(rows[0]!.runMs).toBeGreaterThan(0);
      expect(rows[0]!.runMs!).toBeLessThanOrEqual(
        Date.parse(rows[0]!.at) - Date.parse(rows[0]!.queuedAt),
      );
    },
    slow(60_000),
  );

  async function queueReady(): Promise<TaskRecord> {
    const task = await insertTask(
      db,
      { title: 'moved', summary: 'moved', verify: 'tool passes', acs: ['tool passes'] },
      { embedding: ZERO_EMBEDDING },
    );
    await step(db, { page: 'start', task: shortId(task.id) });
    expect((await complete(db, task)).out).toContain('NOT completed'); // inline, teaches duration
    writeFileSync(join(root, 'ready'), '');
    vcs(root, 'add', '.');
    vcs(root, 'commit', '-m', 'ready');
    expect((await complete(db, task)).out).toContain('queued on pinned snapshot');
    return task;
  }

  /** Another lane commits while the check runs: the tree no longer matches the pinned snapshot. */
  function treeMoves(): void {
    writeFileSync(join(root, 'other-lane'), 'x');
    vcs(root, 'add', '.');
    vcs(root, 'commit', '-m', 'other lane');
  }

  it(
    'a passed check completes its task even when the tree moved after queueing',
    async () => {
      const task = await queueReady();
      treeMoves();
      expect(
        await judgeUntil(db, async () => (await getTask(db, task.id))?.state === 'validating'),
      ).toBe(true);
      expect(runs()).toBe(2); // one inline, one queued — never queued again
    },
    slow(60_000),
  );

  it(
    'a validator verdict on a tree that moved since the stamp re-runs the check, never reuses the old pass',
    async () => {
      const task = await queueReady();
      expect(
        await judgeUntil(db, async () => (await getTask(db, task.id))?.state === 'validating'),
      ).toBe(true);
      // Another lane breaks the work after the builder's stamp.
      vcs(root, 'rm', '-q', 'ready');
      vcs(root, 'commit', '-m', 'other lane removes ready');
      const verdict = await step(db, {
        page: 'complete',
        files: [],
        task: shortId(task.id),
        request: 'tool passes → ran it on the current tree',
        evidence: 'the fake tool passed',
        check: CHECK,
        acChecks: [
          {
            ac: 1,
            checked: CHECK,
            result: 'exited 0 after sleeping, ready file found',
            reachedFrom: 'src/extension/index.ts activate → code under test',
            accepted: 'ran the tool → it passed',
            acceptedBy: 'run',
          },
        ],
      });
      expect(verdict.out).toContain('NOT completed');
      expect((await getTask(db, task.id))?.state).toBe('validating');
      expect(runs()).toBe(3);
    },
    slow(60_000),
  );

  it(
    'a re-sent complete after a pass completes from the stored result, not a new queue',
    async () => {
      const task = await queueReady();
      const pinned = join(root, '.guide', 'checkspace', 'pinned');
      const file = (ext: string) =>
        execFileSync('sh', ['-c', `ls "${pinned}"/*${ext} 2>/dev/null || true`], {
          encoding: 'utf8',
        }).trim();
      expect(await waitFor(() => file('.result.json') !== '', 15_000)).toBe(true);
      // The judge settled the pass, but the task was left in progress (as on the live board).
      const job = file('.job.json');
      writeFileSync(
        job,
        JSON.stringify({ ...JSON.parse(readFileSync(job, 'utf8')), state: 'passed' }),
      );
      treeMoves();
      await step(db, { page: 'start', task: shortId(task.id) });
      expect((await getTask(db, task.id))?.state).toBe('in_progress');
      const again = await complete(db, task);
      expect(again.out).not.toContain('queued on pinned snapshot');
      expect((await getTask(db, task.id))?.state).toBe('validating');
      expect(runs()).toBe(2);
    },
    slow(60_000),
  );

  async function queueFailing(): Promise<TaskRecord> {
    const task = await insertTask(
      db,
      { title: 'red', summary: 'red', verify: 'tool passes', acs: ['tool passes'] },
      { embedding: ZERO_EMBEDDING },
    );
    await step(db, { page: 'start', task: shortId(task.id) });
    expect((await complete(db, task)).out).toContain('NOT completed'); // inline, teaches duration
    expect((await complete(db, task)).out).toContain('queued on pinned snapshot');
    return task;
  }

  const runs = () =>
    existsSync(`${mark}.count`)
      ? readFileSync(`${mark}.count`, 'utf8').trim().split('\n').length
      : 0;

  it(
    'a check failing twice reopens the task with its output, after exactly one retry',
    async () => {
      const task = await queueFailing();
      const dependent = await insertTask(
        db,
        { title: 'dep', summary: 'dep', verify: 'x', acs: ['x'] },
        { embedding: ZERO_EMBEDDING },
      );
      await step(db, { page: 'depends', task: shortId(dependent.id), on: [shortId(task.id)] });
      // While judging, the task stays deferred and is not served.
      expect(await nextLeaf(db)).toBeNull();
      expect(await judgeUntil(db, async () => !(await getTask(db, task.id))?.deferred_on)).toBe(
        true,
      );
      const after = (await getTask(db, task.id))!;
      expect(after.state).not.toBe('validating');
      expect(after.state).not.toBe('done');
      const log = (after.work_log ?? []).join('\n');
      expect(log).toContain('FAILED twice');
      expect(log).toContain('tool-said-no-ready');
      expect(runs()).toBe(3); // one inline, two queued
      expect(seen.map(l => l.split(':')[0])).toEqual(['running', 'retrying', 'reopened']);
      expect(seen[1]).toMatch(/^retrying: failed \(exit 1\), retrying once$/);
      expect(seen[2]).toMatch(/^reopened: failed twice \(exit 1\), task reopened with output$/);
      expect(slowCheckRows(root)).toHaveLength(1);
      expect(shortId((await nextLeaf(db))!.id)).toBe(shortId(task.id));
    },
    slow(60_000),
  );

  it(
    'a queued check whose process died is run again by the next judge, and the queue is kept on disk',
    async () => {
      writeFileSync(join(root, 'ready'), '');
      vcs(root, 'add', '.');
      vcs(root, 'commit', '-m', 'ready');
      const task = await insertTask(
        db,
        { title: 'r', summary: 'r', verify: 'tool passes', acs: ['tool passes'] },
        { embedding: ZERO_EMBEDDING },
      );
      await step(db, { page: 'start', task: shortId(task.id) });
      process.env.GUIDE_SLOW_CHECK_MS = String(600_000);
      rmSync(join(root, 'ready'));
      vcs(root, 'commit', '-am', 'unready');
      expect((await complete(db, task)).out).toContain('NOT completed');
      process.env.GUIDE_SLOW_CHECK_MS = '1000';
      writeFileSync(join(root, 'ready'), '');
      vcs(root, 'add', '.');
      vcs(root, 'commit', '-m', 'ready again');
      // Held until killed, so a starved machine cannot let it finish first.
      writeFileSync(`${process.env.HOME_MARK}.hold`, '');
      expect((await complete(db, task)).out).toContain('queued on pinned snapshot');
      // Harness restart: the run is killed before it reports.
      const pinned = join(root, '.guide');
      const running = execFileSync('sh', ['-c', `find "${pinned}" -name '*.running'`], {
        encoding: 'utf8',
      })
        .split('\n')
        .filter(Boolean)
        .filter(f => readFileSync(f, 'utf8').trim() !== '');
      expect(running.length).toBeGreaterThan(0);
      for (const f of running) {
        const pid = Number(readFileSync(f, 'utf8'));
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          process.kill(pid, 'SIGKILL');
        }
      }
      rmSync(`${process.env.HOME_MARK}.hold`);
      await new Promise(r => setTimeout(r, 300));
      expect(
        await judgeUntil(db, async () => (await getTask(db, task.id))?.state === 'validating'),
      ).toBe(true);
      expect(seen).toContain('running: run was lost (process gone), started again');
    },
    slow(60_000),
  );

  it(
    'a fast check runs inline and the task moves on',
    async () => {
      writeFileSync(join(root, 'ready'), '');
      vcs(root, 'add', '.');
      vcs(root, 'commit', '-m', 'ready');
      process.env.GUIDE_SLOW_CHECK_MS = String(600_000);
      const task = await insertTask(
        db,
        { title: 'fast', summary: 'fast', verify: 'tool passes', acs: ['tool passes'] },
        { embedding: ZERO_EMBEDDING },
      );
      await step(db, { page: 'start', task: shortId(task.id) });
      const again = await complete(db, task);
      expect(again.out).not.toContain('queued');
      expect((await getTask(db, task.id))?.state).toBe('validating');
      expect(slowCheckRows(root)).toEqual([]);
    },
    slow(60_000),
  );
});
