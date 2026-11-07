import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { slow } from '../test-scale.ts';

/**
 * WHAT THE BOARD'S "FINISH" ACTUALLY DOES TO THE TASK.
 *
 * The board could not close a task at all: `{"page":"state","to":"done"}` is refused for everyone
 * and redirected to `{"page":"complete"}`, which RUNS a command and demands a stated check and
 * result per acceptance criterion. That gate is not negotiable for an agent — it exists because
 * tasks were being marked done that were not (msg bgzviu86) — and a button has no checks to state,
 * so the honest options were "no finish control" or "an escape that says what it is".
 *
 * The escape is `"fromUser": true`, which only the extension host sends. This file is the half
 * that proves it did not become a loophole: an agent's payload is refused exactly as before, the
 * user's lands on `done`, and the row it leaves behind says in words that nothing was checked — so
 * no later reader, and no receipt that quotes a task's verification, can mistake it for one that
 * passed a validator.
 *
 * Both requests of a case run in ONE spawn: `GUIDE_ENGINE=mem` dies with the process, so a chain
 * is the only way a later request sees an earlier one's write (see `discard-archives.test.ts`).
 */

const CLI = join(dirname(fileURLToPath(import.meta.url)), 'cli-main.ts');

/** A spawned CLI is always the `agent` caller; a `"fromUser":true` request is the user's own
 * write, so it runs as the user through the mem-engine-only `@@AS_USER@@` token (index.ts). */
function asUser(request: string): string {
  return request.includes('"fromUser":true') ? `@@AS_USER@@${request}` : request;
}
const SPAWN_TIMEOUT_MS = slow(25_000);
const TEST_TIMEOUT_MS = slow(30_000);

const ISOLATED_ROOT = mkdtempSync(join(tmpdir(), 'harness-finish-root-'));
mkdirSync(join(ISOLATED_ROOT, '.guide'), { recursive: true });

// See `discard-archives.test.ts`: inherited, `HARNESS_WORKER` changes which refusal a task-less
// request gets, which would make this file's verdict depend on who ran the suite.
const { HARNESS_WORKER: _lane, ...PARENT_ENV } = process.env;

function writeSeed(tasks: unknown[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'harness-finish-seed-'));
  const path = join(dir, 'seed.json');
  writeFileSync(path, JSON.stringify(tasks));
  return path;
}

function step(requests: string[], seed: unknown[]) {
  return spawnSync('bun', [CLI, 'step', ...requests.map(asUser)], {
    encoding: 'utf8',
    timeout: SPAWN_TIMEOUT_MS,
    env: {
      ...PARENT_ENV,
      GUIDE_ENGINE: 'mem',
      GUIDE_PROJECT_ROOT: ISOLATED_ROOT,
      GUIDE_SEED: writeSeed(seed),
      // Finishing and reopening write `dx_notes`, which re-embeds the task. Under the full suite
      // the real model's ONNX load stretched one spawn from 2 s to 16 s, close enough to
      // SPAWN_TIMEOUT_MS that one run failed; nothing here reads a vector.
      GUIDE_EMBEDDER: 'zero',
    },
  });
}

interface DumpedTask {
  id: string;
  state: string;
  dx_notes?: string;
  work_log?: string[];
  blocked_by?: string[];
}

function task(stdout: string, sid: string): DumpedTask {
  const line = stdout.split('\n').find(l => l.startsWith('TASKS_JSON:'));
  if (!line) throw new Error(`no TASKS_JSON line in stdout:\n${stdout}`);
  const rows = JSON.parse(line.slice('TASKS_JSON:'.length)) as DumpedTask[];
  const found = rows.find(t => t.id === `task:${sid}`);
  if (!found) throw new Error(`no task:${sid} in dump:\n${stdout}`);
  return found;
}

const ONE = [
  {
    fixedId: 'tskfinish001',
    title: 'a task the user finished with their own hands',
    summary: 'the user did this one themselves',
    acs: ['something nobody ran a check for'],
  },
];

describe('the page the Finish button sends', () => {
  it(
    'lands on done — not validating, because there is no worker claim to re-check',
    () => {
      const result = step(
        ['{"page":"state","task":"tskfinish001","to":"done","fromUser":true}'],
        ONE,
      );
      expect(result.status).toBe(0);
      expect(task(result.stdout ?? '', 'tskfinish001').state).toBe('done');
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'writes down that nothing was checked, where a reader of the task will find it',
    () => {
      const result = step(
        ['{"page":"state","task":"tskfinish001","to":"done","fromUser":true}'],
        ONE,
      );
      const closed = task(result.stdout ?? '', 'tskfinish001');
      // `lastVerificationStamp` reads dx_notes for a line starting `Verified:` — so this is the
      // line every receipt quoting this task's verification will print back.
      expect(closed.dx_notes).toContain('Verified: NOT VERIFIED HERE');
      expect(closed.dx_notes).toContain('No check was executed');
      expect(closed.work_log?.some(l => l.startsWith('[user] marked done'))).toBe(true);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'still refuses an agent sending the same word without the flag',
    () => {
      const result = step(['{"page":"state","task":"tskfinish001","to":"done"}'], ONE);
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('cannot be marked done from here');
      expect(result.stdout).toContain('{"page":"complete"');
      expect(task(result.stdout ?? '', 'tskfinish001').state).toBe('open');
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'refuses a task whose question the user has not answered',
    () => {
      const result = step(['{"page":"state","task":"tskfinish002","to":"done","fromUser":true}'], [
        {
          fixedId: 'tskfinish002',
          title: 'a task waiting on a decision',
          summary: 'waiting on a decision',
          questions: [{ id: 'qaskusr', ask: 'which of the two did you want?' }],
        },
      ]);
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('unanswered question(s)');
      expect(task(result.stdout ?? '', 'tskfinish002').state).not.toBe('done');
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'marks every subtask done with it, at any depth, each stamped as the user\'s ruling',
    () => {
      const result = step(['{"page":"state","task":"tskfinish003","to":"done","fromUser":true}'], [
        { fixedId: 'tskfinish003', title: 'the umbrella', summary: 'the umbrella' },
        { fixedId: 'tskfinish004', title: 'a child', summary: 'a child', parentIndex: 0 },
        { fixedId: 'tskfinish007', title: 'a grandchild', summary: 'a grandchild', parentIndex: 1 },
        {
          fixedId: 'tskfinish008',
          title: 'a great-grandchild',
          summary: 'a great-grandchild',
          parentIndex: 2,
        },
      ]);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('3 subtask(s) marked done with it');
      const stdout = result.stdout ?? '';
      for (const sid of ['tskfinish003', 'tskfinish004', 'tskfinish007', 'tskfinish008']) {
        const row = task(stdout, sid);
        expect(row.state).toBe('done');
        expect(row.dx_notes).toContain('Verified: NOT VERIFIED HERE');
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'refuses a parent while a subtask below it waits on an unanswered question',
    () => {
      const result = step(['{"page":"state","task":"tskfinish009","to":"done","fromUser":true}'], [
        { fixedId: 'tskfinish009', title: 'the umbrella', summary: 'the umbrella' },
        { fixedId: 'tskfinish010', title: 'a child', summary: 'a child', parentIndex: 0 },
        {
          fixedId: 'tskfinish011',
          title: 'a grandchild waiting on a decision',
          summary: 'waiting',
          parentIndex: 1,
          questions: [{ id: 'qdeep01', ask: 'which one?' }],
        },
      ]);
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('subtask(s) with unanswered questions');
      expect(result.stdout).toContain('tskfinish011');
      const stdout = result.stdout ?? '';
      for (const sid of ['tskfinish009', 'tskfinish010', 'tskfinish011'])
        expect(task(stdout, sid).state).not.toBe('done');
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'frees whatever was waiting on it, the same way a worker completion does',
    () => {
      const result = step(['{"page":"state","task":"tskfinish005","to":"done","fromUser":true}'], [
        { fixedId: 'tskfinish005', title: 'the blocker', summary: 'the blocker' },
        {
          fixedId: 'tskfinish006',
          title: 'the dependent',
          summary: 'the dependent',
          blockedByIndexes: [0],
        },
      ]);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('unblocked');
      // The edge stays, so reopening the blocker blocks the dependent again.
      expect(task(result.stdout ?? '', 'tskfinish006').blocked_by ?? []).toEqual([
        'task:tskfinish005',
      ]);
    },
    TEST_TIMEOUT_MS,
  );
});

describe('finishing a task a worker is still on', () => {
  // User message eilx7yzoamo39sj8d801: "I must be able to mark task done even if it's being worked
  // on". The lane stops the worker when the row leaves in_progress (task-supervisor.test.ts); these
  // pin the other half — what that worker can still send in the seconds before it exits.
  const LIVE = [
    {
      fixedId: 'tskfinish007',
      title: 'a task a worker is running right now',
      summary: 'being worked',
      state: 'in_progress',
      verify: 'something the worker was going to prove',
      acs: ['something the worker was going to prove'],
    },
  ];
  const FINISH = '{"page":"state","task":"tskfinish007","to":"done","fromUser":true}';

  it(
    'lands on done while the task is in progress',
    () => {
      const result = step([FINISH], LIVE);
      expect(result.status).toBe(0);
      expect(task(result.stdout ?? '', 'tskfinish007').state).toBe('done');
    },
    TEST_TIMEOUT_MS,
  );

  for (const write of [
    '{"page":"start","task":"tskfinish007","qualityReview":"polished"}',
    '{"page":"state","task":"tskfinish007","to":"in-progress"}',
    '{"page":"state","task":"tskfinish007","to":"open"}',
    '{"page":"state","task":"tskfinish007","to":"feedback"}',
  ])
    it(
      `refuses the worker's ${write} afterwards, and the task stays done`,
      () => {
        const result = step([FINISH, write], LIVE);
        expect(result.status).toBe(1);
        expect(result.stdout).toContain('was marked done by the user');
        expect(task(result.stdout ?? '', 'tskfinish007').state).toBe('done');
      },
      TEST_TIMEOUT_MS,
    );
});

describe('the pages the Park and Reopen buttons send', () => {
  it(
    'parks onto a state the router will not serve, and brings it back',
    () => {
      const parked = step(['{"page":"state","task":"tskfinish001","to":"feedback"}', '{"page":"start"}'], ONE);
      // Exit 1 is the ANSWER: a `start` with nothing servable is a refusal page, which is the
      // claim the Park control makes — no worker is given it until you reopen it.
      expect(parked.status).toBe(1);
      expect(task(parked.stdout ?? '', 'tskfinish001').state).toBe('feedback');
      expect(parked.stdout).toContain('no open leaf to start');

      const back = step(
        [
          '{"page":"state","task":"tskfinish001","to":"feedback"}',
          '{"page":"state","task":"tskfinish001","to":"open"}',
        ],
        ONE,
      );
      expect(back.status).toBe(0);
      expect(task(back.stdout ?? '', 'tskfinish001').state).toBe('open');
    },
    // Two spawns, each allowed SPAWN_TIMEOUT_MS: under full-suite load the pair outran a
    // one-spawn budget (35 s against 30 s) while neither spawn hit its own cap.
    2 * SPAWN_TIMEOUT_MS + 5_000,
  );

  it(
    'reopening a user-finished task clears the stale claim it was closed on',
    () => {
      const result = step(
        [
          '{"page":"state","task":"tskfinish001","to":"done","fromUser":true}',
          // The board's Reopen — an agent may not move a user-closed task (see above).
          '{"page":"state","task":"tskfinish001","to":"open","fromUser":true}',
        ],
        ONE,
      );
      expect(result.status).toBe(0);
      const reopened = task(result.stdout ?? '', 'tskfinish001');
      expect(reopened.state).toBe('open');
      expect(reopened.dx_notes).toContain('Reopened for rework');
    },
    TEST_TIMEOUT_MS,
  );
});
