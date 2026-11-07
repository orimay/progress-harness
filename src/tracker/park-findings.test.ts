import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { slow } from '../test-scale.ts';

/**
 * PARKED FINDINGS — Claude messages. A worker files something unrelated to its task with `park`;
 * it waits out of the triage queue until the user approves it (`findings`), unless the user
 * turned autoaccept on. The user's capture policy is shown to the triage run that judges it.
 *
 * Assertions read the `MESSAGES_JSON` dump as well as the words, so a page that says the right
 * thing while writing the wrong row fails here.
 */

const CLI = join(dirname(fileURLToPath(import.meta.url)), 'cli-main.ts');

/** A spawned CLI is always the `agent` caller; a `"fromUser":true` request is the user's own
 * write, so it runs as the user through the mem-engine-only `@@AS_USER@@` token (index.ts). */
function asUser(request: string): string {
  return request.includes('"fromUser":true') ? `@@AS_USER@@${request}` : request;
}
const SPAWN_TIMEOUT_MS = slow(25_000);
const TEST_TIMEOUT_MS = slow(30_000);

const ISOLATED_ROOT = mkdtempSync(join(tmpdir(), 'harness-park-root-'));
mkdirSync(join(ISOLATED_ROOT, '.guide'), { recursive: true });

// See `discard-archives.test.ts`: inherited, `HARNESS_WORKER=validate` hits the validate lane's
// hard stop on `{"role":"triage"}`, so the approved finding is never served and this file goes red
// only for the validator.
const { HARNESS_WORKER: _lane, ...PARENT_ENV } = process.env;

function step(requests: string[], seed?: unknown[]) {
  let seedPath: string | undefined;
  if (seed) {
    seedPath = join(mkdtempSync(join(tmpdir(), 'harness-park-seed-')), 'seed.json');
    writeFileSync(seedPath, JSON.stringify(seed));
  }
  const result = spawnSync('bun', [CLI, 'step', ...requests.map(asUser)], {
    encoding: 'utf8',
    timeout: SPAWN_TIMEOUT_MS,
    env: {
      ...PARENT_ENV,
      GUIDE_ENGINE: 'mem',
      GUIDE_EMBEDDER: 'zero',
      GUIDE_PROJECT_ROOT: ISOLATED_ROOT,
      ...(seedPath ? { GUIDE_SEED: seedPath } : {}),
    },
  });
  return { status: result.status, stdout: result.stdout ?? '' };
}

interface DumpedMessage {
  id: string;
  author?: string;
  approved_at?: string;
  finding_held_at?: string;
  processed_at?: string;
  addressed_at?: string;
  triage_started_at?: string;
  user_hold_at?: string;
  text?: string;
  verdict_by?: string;
  verdict_reason?: string;
}

function messages(stdout: string): DumpedMessage[] {
  const line = stdout.split('\n').find(l => l.startsWith('MESSAGES_JSON:'));
  if (!line) throw new Error(`no MESSAGES_JSON line in stdout:\n${stdout}`);
  return JSON.parse(line.slice('MESSAGES_JSON:'.length)) as DumpedMessage[];
}

const PARKED = [
  {
    title: 'Seed carrier task',
    summary: 'carries the parked finding',
    fixedMessages: [{ id: 'find01', text: 'improvement: rename foo in x.ts', finding: true }],
  },
];

describe('park: an agent files a finding', () => {
  it(
    'writes an agent-authored message that waits for approval and does not reach triage',
    () => {
      const result = step([
        '{"page":"park","text":"npm test fails in apps/client foo.test.ts","kind":"failing-test"}',
        '{"role":"triage"}',
      ]);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('waiting for user to approve it');
      expect(result.stdout).not.toContain('"page":"triage"');
      const [parked] = messages(result.stdout);
      expect(parked?.author).toBe('agent');
      expect(parked?.approved_at).toBeUndefined();
      expect(parked?.triage_started_at).toBeUndefined();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'refuses a kind outside the vocabulary and writes nothing',
    () => {
      const result = step(['{"page":"park","text":"something","kind":"nit"}']);
      expect(result.stdout).toContain('unknown "kind"');
      expect(messages(result.stdout)).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'with autoaccept on, is approved on arrival and served to triage',
    () => {
      const result = step([
        '{"page":"findings","autoaccept":true,"fromUser":true}',
        '{"page":"park","text":"bug: crash on empty list in y.ts","kind":"bug"}',
        '{"role":"triage"}',
      ]);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('autoaccept is on, so it is queued for triage');
      expect(result.stdout).toContain('This is FINDING agent parked');
      const [parked] = messages(result.stdout);
      expect(parked?.approved_at).toBeDefined();
      expect(parked?.triage_started_at).toBeDefined();
    },
    TEST_TIMEOUT_MS,
  );
});

describe('findings: the user approves, dismisses and sets policy', () => {
  it(
    'refuses an approval that does not come from the user',
    () => {
      const result = step(['{"page":"findings","approve":["find01"]}'], PARKED);
      expect(result.stdout).toContain("USER's decisions");
      expect(messages(result.stdout)[0]?.approved_at).toBeUndefined();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'lists the waiting finding, and an approval sends it to triage with the policy shown',
    () => {
      const result = step(
        [
          '{"page":"findings"}',
          '{"page":"findings","approve":["msg:find01"],"policy":"Fix bugs; ignore improvements.","fromUser":true}',
          '{"role":"triage"}',
        ],
        PARKED,
      );
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('1 finding(s) waiting for approval');
      expect(result.stdout).toContain('✓ approved msg:find01');
      expect(result.stdout).toContain('STEP {"page":"triage","message":"find01"');
      expect(result.stdout).toContain('Fix bugs; ignore improvements.');
      const [finding] = messages(result.stdout);
      expect(finding?.approved_at).toBeDefined();
      expect(finding?.triage_started_at).toBeDefined();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'a dismissal takes it out of the queue with a user verdict',
    () => {
      const result = step(
        [
          '{"page":"findings","dismiss":["find01"],"reason":"not worth it","fromUser":true}',
          '{"role":"triage"}',
        ],
        PARKED,
      );
      expect(result.stdout).toContain('✓ dismissed msg:find01');
      const [finding] = messages(result.stdout);
      expect(finding?.processed_at).toBeDefined();
      expect(finding?.addressed_at).toBeDefined();
      expect(finding?.verdict_by).toBe('user');
      expect(finding?.verdict_reason).toBe('not worth it');
      expect(finding?.approved_at).toBeUndefined();
    },
    TEST_TIMEOUT_MS,
  );
});

describe('findings: the user takes an approval back, or holds a finding', () => {
  it(
    'a disapproval takes an approved finding out of the triage queue and back to waiting',
    () => {
      const result = step(
        [
          '{"page":"findings","approve":["find01"],"fromUser":true}',
          '{"page":"findings","disapprove":["find01"],"fromUser":true}',
          '{"role":"triage"}',
        ],
        PARKED,
      );
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('✓ disapproved msg:find01');
      expect(result.stdout).toContain('1 finding(s) waiting for approval');
      expect(result.stdout).not.toContain('"page":"triage","message":"find01"');
      const [finding] = messages(result.stdout);
      expect(finding?.approved_at).toBeUndefined();
      expect(finding?.processed_at).toBeUndefined();
      expect(finding?.triage_started_at).toBeUndefined();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'refuses to disapprove a finding a triage run already holds',
    () => {
      const result = step(
        [
          '{"page":"findings","approve":["find01"],"fromUser":true}',
          '{"role":"triage"}',
          '{"page":"findings","disapprove":["find01"],"fromUser":true}',
        ],
        PARKED,
      );
      expect(result.stdout).toContain('triage already has it — unchanged');
      expect(messages(result.stdout)[0]?.approved_at).toBeDefined();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'editing an approved finding a triage run holds keeps it approved, with the new words, in one call',
    () => {
      const result = step(
        [
          '{"page":"findings","approve":["find01"],"fromUser":true}',
          '{"role":"triage"}',
          '{"page":"findings","edit":"find01","text":"improvement: rename foo to bar in x.ts","fromUser":true}',
        ],
        PARKED,
      );
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('✓ edited msg:find01 — still approved');
      expect(result.stdout).not.toMatch(/disapprove/);
      const [finding] = messages(result.stdout);
      expect(finding?.text).toBe('improvement: rename foo to bar in x.ts');
      expect(finding?.approved_at).toBeDefined();
      expect(finding?.processed_at).toBeUndefined();
      expect(finding?.triage_started_at).toBeUndefined();
      expect(finding?.user_hold_at).toBeUndefined();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'a held finding is neither waiting, queued for triage, nor dismissed — until released',
    () => {
      const result = step(
        [
          '{"page":"findings","hold":["find01"],"fromUser":true}',
          '{"role":"triage"}',
        ],
        PARKED,
      );
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('✓ held msg:find01');
      expect(result.stdout).toContain('No findings waiting for approval.');
      expect(result.stdout).toContain('1 finding(s) on hold');
      expect(result.stdout).not.toContain('"page":"triage","message":"find01"');
      const [finding] = messages(result.stdout);
      expect(finding?.finding_held_at).toBeDefined();
      expect(finding?.approved_at).toBeUndefined();
      expect(finding?.processed_at).toBeUndefined();

      const released = step(
        [
          '{"page":"findings","hold":["find01"],"fromUser":true}',
          '{"page":"findings","unhold":["find01"],"fromUser":true}',
        ],
        PARKED,
      );
      expect(released.stdout).toContain('✓ released msg:find01 from hold');
      expect(released.stdout).toContain('1 finding(s) waiting for approval');
      expect(messages(released.stdout)[0]?.finding_held_at).toBeUndefined();
    },
    TEST_TIMEOUT_MS * 2,
  );

  it(
    'a held finding can still be approved, and the hold goes with it',
    () => {
      const result = step(
        [
          '{"page":"findings","hold":["find01"],"fromUser":true}',
          '{"page":"findings","approve":["find01"],"fromUser":true}',
        ],
        PARKED,
      );
      expect(result.stdout).toContain('✓ approved msg:find01');
      const [finding] = messages(result.stdout);
      expect(finding?.approved_at).toBeDefined();
      expect(finding?.finding_held_at).toBeUndefined();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'refuses a hold that does not come from the user',
    () => {
      const result = step(['{"page":"findings","hold":["find01"]}'], PARKED);
      expect(result.stdout).toContain("USER's decisions");
      expect(messages(result.stdout)[0]?.finding_held_at).toBeUndefined();
    },
    TEST_TIMEOUT_MS,
  );
});
