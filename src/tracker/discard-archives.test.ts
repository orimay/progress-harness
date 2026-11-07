import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { slow } from '../test-scale.ts';

/**
 * WHAT THE BOARD'S "DISCARD" ACTUALLY DOES TO THE TASK.
 *
 * USER RULING, 2026-09-21 (task ldc6lx9zrguiyvkbdo3i): the capture door stops guessing which
 * verbatim repeat meant nothing ("if you inserted same log twice, your fault") and the user gets a
 * control to throw the resulting work item away instead. The button is proven where it is built
 * (`src/webview/task-discard.test.ts`); what it SENDS is the existing `state` page with
 * `"to":"archive"`, and this is the half that proves the page keeps the two promises the
 * confirmation dialog makes to the user — no worker is ever given it, and nothing is destroyed.
 *
 * Both requests of a case run in ONE spawn: `GUIDE_ENGINE=mem` dies with the process, so a chain
 * is the only way a later request sees an earlier one's write (see `triage-non-head.test.ts`).
 */

const CLI = join(dirname(fileURLToPath(import.meta.url)), 'cli-main.ts');
const SPAWN_TIMEOUT_MS = slow(25_000);
const TEST_TIMEOUT_MS = slow(30_000);

/** An empty project folder, so the spawned CLI never adopts the developer's real repo/transcript. */
const ISOLATED_ROOT = mkdtempSync(join(tmpdir(), 'harness-discard-root-'));
mkdirSync(join(ISOLATED_ROOT, '.guide'), { recursive: true });

/**
 * The parent environment WITHOUT the lane role — pinned out for the same reason as the root above.
 *
 * `harnessRole()` (`step.ts`) reads `HARNESS_WORKER`, and under `validate` a task-less `start` is
 * the validate lane's hard stop, which exits 0 — not the "no open leaf" refusal that exits 1 and is
 * what the first case below asserts. Inherited, that made this file's verdict depend on WHO ran the
 * suite: green for a task worker and for a developer at a shell, red for the validate worker
 * running the very same `npm test`. `scripts/run-tests.mjs` strips it for the whole suite too; this
 * keeps the file honest when it is run directly.
 */
const { HARNESS_WORKER: _lane, ...PARENT_ENV } = process.env;

function writeSeed(tasks: unknown[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'harness-discard-seed-'));
  const path = join(dir, 'seed.json');
  writeFileSync(path, JSON.stringify(tasks));
  return path;
}

function step(requests: string[], seed: unknown[]) {
  return spawnSync('bun', [CLI, 'step', ...requests], {
    encoding: 'utf8',
    timeout: SPAWN_TIMEOUT_MS,
    env: {
      ...PARENT_ENV,
      GUIDE_ENGINE: 'mem',
      GUIDE_EMBEDDER: 'zero',
      GUIDE_PROJECT_ROOT: ISOLATED_ROOT,
      GUIDE_SEED: writeSeed(seed),
    },
  });
}

interface DumpedTask {
  id: string;
  state: string;
  title: string;
  work_log?: string[];
}

function task(stdout: string, sid: string): DumpedTask {
  const line = stdout.split('\n').find(l => l.startsWith('TASKS_JSON:'));
  if (!line) throw new Error(`no TASKS_JSON line in stdout:\n${stdout}`);
  const rows = JSON.parse(line.slice('TASKS_JSON:'.length)) as DumpedTask[];
  const found = rows.find(t => t.id === `task:${sid}`);
  if (!found) throw new Error(`no task:${sid} in dump:\n${stdout}`);
  return found;
}

/** The case the ruling came from: the same long paste filed twice, so the second task is junk. */
const JUNK = [
  {
    fixedId: 'tskjunk0001',
    title: 'junk task filed twice by a double paste',
    summary: 'junk',
    work_log: ['[finding] the work log the user is promised is kept'],
  },
];

describe('the page the Discard button sends', () => {
  it(
    'archives the task and leaves no open leaf for a worker to be given',
    () => {
      const result = step(
        ['{"page":"state","task":"tskjunk0001","to":"archive"}', '{"page":"start"}'],
        JUNK,
      );

      // Exit 1 is the ANSWER here, not a failure: the chain's status is the LAST request's, and a
      // `start` with nothing to serve is a refusal page. That it refuses is the point.
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('✓ tskjunk0001 "junk" → archive.');
      expect(task(result.stdout ?? '', 'tskjunk0001').state).toBe('archived');
      // The dialog says "out of every lane, and no worker will be given it" — this is that claim,
      // asked of selection itself rather than of the state word.
      expect(result.stdout).toContain('no open leaf to start');
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'destroys nothing — the row and its work log survive, and it reopens',
    () => {
      const result = step(
        [
          '{"page":"state","task":"tskjunk0001","to":"archive"}',
          '{"page":"state","task":"tskjunk0001","to":"open"}',
        ],
        JUNK,
      );

      expect(result.status).toBe(0);
      const reopened = task(result.stdout ?? '', 'tskjunk0001');
      expect(reopened.state).toBe('open');
      expect(reopened.title).toBe('junk task filed twice by a double paste');
      expect(reopened.work_log).toEqual(['[finding] the work log the user is promised is kept']);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'discards every subtask with it, at any depth, and leaves a done one done',
    () => {
      const result = step(
        ['{"page":"state","task":"tskdtree001","to":"archive"}'],
        [
          { fixedId: 'tskdtree001', title: 'the umbrella', summary: 'umbrella' },
          { fixedId: 'tskdtree002', title: 'a child', summary: 'child', parentIndex: 0 },
          { fixedId: 'tskdtree003', title: 'a grandchild', summary: 'grandchild', parentIndex: 1 },
          {
            fixedId: 'tskdtree004',
            title: 'a great-grandchild',
            summary: 'great-grandchild',
            parentIndex: 2,
          },
          {
            fixedId: 'tskdtree005',
            title: 'a finished child',
            summary: 'finished',
            parentIndex: 0,
            state: 'done',
          },
        ],
      );

      expect(result.status).toBe(0);
      expect(result.stdout).toContain('3 subtask(s) discarded with it');
      const stdout = result.stdout ?? '';
      for (const sid of ['tskdtree001', 'tskdtree002', 'tskdtree003', 'tskdtree004'])
        expect(task(stdout, sid).state).toBe('archived');
      expect(task(stdout, 'tskdtree005').state).toBe('done');
    },
    TEST_TIMEOUT_MS,
  );
});
