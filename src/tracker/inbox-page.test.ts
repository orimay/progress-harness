import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { slow } from '../test-scale.ts';

/**
 * THE USER'S HANDS ON UNTRIAGED MESSAGES — the `inbox` page behind the Tasks view's message list.
 * A waiting message is editable; one a triage run holds is not; taking it over drops the checkout,
 * keeps triage off it, and makes it editable again; releasing sends it back to the queue.
 *
 * Assertions read the `MESSAGES_JSON` dump, so a page that says the right thing while writing the
 * wrong row fails here.
 */

const CLI = join(dirname(fileURLToPath(import.meta.url)), 'cli-main.ts');

/** A spawned CLI is always the `agent` caller; a `"fromUser":true` request is the user's own
 * write, so it runs as the user through the mem-engine-only `@@AS_USER@@` token (index.ts). */
function asUser(request: string): string {
  return request.includes('"fromUser":true') ? `@@AS_USER@@${request}` : request;
}
const SPAWN_TIMEOUT_MS = slow(25_000);
const TEST_TIMEOUT_MS = slow(30_000);

const ISOLATED_ROOT = mkdtempSync(join(tmpdir(), 'harness-inbox-root-'));
mkdirSync(join(ISOLATED_ROOT, '.guide'), { recursive: true });

function step(requests: string[], seed: unknown[]) {
  const seedPath = join(mkdtempSync(join(tmpdir(), 'harness-inbox-seed-')), 'seed.json');
  writeFileSync(seedPath, JSON.stringify(seed));
  const result = spawnSync('bun', [CLI, 'step', ...requests.map(asUser)], {
    encoding: 'utf8',
    timeout: SPAWN_TIMEOUT_MS,
    env: {
      ...process.env,
      GUIDE_ENGINE: 'mem',
      GUIDE_EMBEDDER: 'zero',
      GUIDE_PROJECT_ROOT: ISOLATED_ROOT,
      GUIDE_LANE: 'test-lane',
      GUIDE_SEED: seedPath,
    },
  });
  return { status: result.status, stdout: result.stdout ?? '' };
}

interface DumpedMessage {
  id: string;
  text: string;
  triage_lane?: string;
  triage_started_at?: string;
  user_hold_at?: string;
}

function message(stdout: string, id: string): DumpedMessage | undefined {
  const line = stdout.split('\n').find(l => l.startsWith('MESSAGES_JSON:'));
  if (!line) throw new Error(`no MESSAGES_JSON line in stdout:\n${stdout}`);
  const rows = JSON.parse(line.slice('MESSAGES_JSON:'.length)) as DumpedMessage[];
  return rows.find(m => m.id === `message:${id}`);
}

const seed = (fixedMessages: unknown[]) => [
  { title: 'Seed carrier task', summary: 'carries the messages', fixedMessages },
];

const WAITING = seed([
  { id: 'user01', text: 'add a dark mode' },
  { id: 'find01', text: 'bug: foo.ts throws', finding: true },
]);
const TRIAGING = seed([{ id: 'user01', text: 'add a dark mode', triaging: true }]);

describe('inbox page', () => {
  it(
    'lists user messages and Claude findings with where each stands',
    () => {
      const result = step(['{"page":"inbox"}'], WAITING);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('msg:user01  [user · waiting]  add a dark mode');
      expect(result.stdout).toContain('msg:find01  [claude · waiting]  bug: foo.ts throws');
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'edits a waiting message',
    () => {
      const result = step(
        ['{"page":"inbox","edit":"user01","text":"add a dark and a light mode","fromUser":true}'],
        WAITING,
      );
      expect(result.stdout).toContain('✓ edited msg:user01');
      expect(message(result.stdout, 'user01')?.text).toBe('add a dark and a light mode');
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'refuses an agent the write',
    () => {
      const result = step(['{"page":"inbox","edit":"user01","text":"changed"}'], WAITING);
      expect(result.stdout).toContain("USER's moves");
      expect(message(result.stdout, 'user01')?.text).toBe('add a dark mode');
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'edits a message a triage run holds in one request, and queues it again with the new words',
    () => {
      // The user was told "Take it over first" — a step the page can take itself (2026-10-02).
      const result = step(
        ['{"page":"inbox"}', '{"page":"inbox","edit":"user01","text":"changed","fromUser":true}'],
        TRIAGING,
      );
      expect(result.stdout).toContain('msg:user01  [user · triaging]');
      expect(result.stdout).toContain('✓ edited msg:user01 — took it from triage run');
      expect(result.stdout).not.toContain('Take it over first');
      const row = message(result.stdout, 'user01');
      expect(row?.text).toBe('changed');
      expect(row?.user_hold_at).toBeUndefined();
      expect(row?.triage_started_at).toBeUndefined();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'take over drops the checkout, keeps triage off it, and unblocks the edit',
    () => {
      const result = step(
        [
          '{"page":"inbox","takeover":"user01","fromUser":true}',
          '{"page":"inbox","edit":"user01","text":"changed","fromUser":true}',
          '{"page":"triage","message":"user01"}',
        ],
        TRIAGING,
      );
      expect(result.stdout).toContain('✓ took msg:user01 over from triage');
      expect(result.stdout).toContain('msg:user01  [user · held]');
      expect(result.stdout).toContain('✓ edited msg:user01');
      const row = message(result.stdout, 'user01');
      expect(row?.text).toBe('changed');
      expect(row?.user_hold_at).toBeDefined();
      expect(row?.triage_lane).toBeUndefined();
      expect(row?.triage_started_at).toBeUndefined();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'release sends it back to the triage queue',
    () => {
      const result = step(
        [
          '{"page":"inbox","takeover":"user01","fromUser":true}',
          '{"page":"inbox","release":"user01","fromUser":true}',
        ],
        TRIAGING,
      );
      expect(result.stdout).toContain('✓ released msg:user01 — back in triage queue');
      expect(message(result.stdout, 'user01')?.user_hold_at).toBeUndefined();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'delete without confirm previews and removes nothing',
    () => {
      const result = step(['{"page":"inbox","delete":"user01","fromUser":true}'], WAITING);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain('msg:user01 will be removed from triage queue for good');
      expect(result.stdout).toContain('Nothing is removed yet.');
      expect(result.stdout).toContain('"delete":"user01","confirm":true');
      expect(message(result.stdout, 'user01')?.text).toBe('add a dark mode');
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'delete with confirm removes the message from the queue',
    () => {
      const result = step(
        ['{"page":"inbox","delete":"user01","confirm":true,"fromUser":true}', '{"page":"inbox"}'],
        WAITING,
      );
      expect(result.stdout).toContain('✓ deleted msg:user01.');
      expect(result.stdout).not.toContain('msg:user01  [');
      expect(message(result.stdout, 'user01')).toBeUndefined();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'refuses an agent the delete',
    () => {
      const result = step(['{"page":"inbox","delete":"user01","confirm":true}'], WAITING);
      expect(result.stdout).toContain("USER's moves");
      expect(message(result.stdout, 'user01')?.text).toBe('add a dark mode');
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'deletes a message a triage run holds in one request, with or without an explicit take over',
    () => {
      const direct = step(
        ['{"page":"inbox","delete":"user01","confirm":true,"fromUser":true}'],
        TRIAGING,
      );
      expect(direct.stdout).toContain('✓ deleted msg:user01.');
      expect(direct.stdout).not.toContain('Take it over first');
      expect(message(direct.stdout, 'user01')).toBeUndefined();

      const taken = step(
        [
          '{"page":"inbox","takeover":"user01","fromUser":true}',
          '{"page":"inbox","delete":"user01","confirm":true,"fromUser":true}',
        ],
        TRIAGING,
      );
      expect(taken.stdout).toContain('✓ deleted msg:user01.');
      expect(message(taken.stdout, 'user01')).toBeUndefined();
    },
    TEST_TIMEOUT_MS,
  );
});
