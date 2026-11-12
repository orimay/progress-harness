import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { slow } from '../test-scale.ts';

/**
 * FOLLOW-UPS STAY ON THE USER'S MESSAGE. A worker files follow-up work for its task with
 * `capture` + `"followUpOf"`: the new task carries every message the originating task carries,
 * so the message's fulfillment board lists it and is not served while it is unfinished.
 * Without the link (message u0zefopomnuoztg5z8vw) the board read `all tasks done` while the
 * follow-ups that built the user's feature were still open.
 */

const CLI = join(dirname(fileURLToPath(import.meta.url)), 'cli-main.ts');
const SPAWN_TIMEOUT_MS = slow(25_000);
const TEST_TIMEOUT_MS = slow(30_000);

const ISOLATED_ROOT = mkdtempSync(join(tmpdir(), 'harness-follow-up-root-'));
mkdirSync(join(ISOLATED_ROOT, '.guide'), { recursive: true });

// See `park-findings.test.ts`: an inherited `HARNESS_WORKER` lane changes what the router serves.
const { HARNESS_WORKER: _lane, ...PARENT_ENV } = process.env;

const SEED = [
  {
    title: 'Build the feature the user asked for',
    summary: 'originating task',
    fixedId: 'origin01',
    state: 'done',
    fixedMessages: [{ id: 'featx01', text: 'Please build feature X', linked: true }],
  },
];

function step(requests: string[]) {
  const seedPath = join(mkdtempSync(join(tmpdir(), 'harness-follow-up-seed-')), 'seed.json');
  writeFileSync(seedPath, JSON.stringify(SEED));
  const result = spawnSync('bun', [CLI, 'step', ...requests], {
    encoding: 'utf8',
    timeout: SPAWN_TIMEOUT_MS,
    env: {
      ...PARENT_ENV,
      GUIDE_ENGINE: 'mem',
      GUIDE_EMBEDDER: 'zero',
      GUIDE_PROJECT_ROOT: ISOLATED_ROOT,
      GUIDE_SEED: seedPath,
    },
  });
  return { status: result.status, stdout: result.stdout ?? '' };
}

interface DumpedTask {
  id: string;
  title: string;
  messages?: string[];
}

function tasks(stdout: string): DumpedTask[] {
  const line = stdout.split('\n').find(l => l.startsWith('TASKS_JSON:'));
  if (!line) throw new Error(`no TASKS_JSON line in stdout:\n${stdout}`);
  return JSON.parse(line.slice('TASKS_JSON:'.length)) as DumpedTask[];
}

function capture(extra: Record<string, unknown>): string {
  return JSON.stringify({
    page: 'capture',
    ask: 'Wire the feature into the dashboard',
    verify: 'The dashboard shows feature X',
    summary: 'Follow-up: dashboard wiring for feature X',
    confirm: true,
    ignoreDuplicates: true,
    ...extra,
  });
}

const PROBE = '{"page":"fulfillment","probe":true}';
const FOLLOW_UP = 'Wire the feature into the dashboard';

describe('capture "followUpOf": a follow-up stays linked to the originating message', () => {
  it(
    'links the follow-up to every message of the originating task, and fulfillment waits for it',
    () => {
      const { status, stdout } = step([capture({ followUpOf: 'origin01' }), PROBE]);
      expect(status).toBe(0);
      const all = tasks(stdout);
      const origin = all.find(t => t.id === 'task:origin01');
      const followUp = all.find(t => t.title === FOLLOW_UP);
      expect(origin?.messages?.length).toBe(1);
      expect(followUp?.messages).toEqual(origin?.messages);
      expect(stdout).toContain('Follow-up of origin01 — linked to msg:');
      expect(stdout).not.toContain('all tasks done');
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'lists the unfinished follow-up on the board read by id, without "all tasks done"',
    () => {
      const { status, stdout } = step([
        capture({ followUpOf: 'origin01' }),
        '{"page":"fulfillment","message":"featx01","probe":true}',
      ]);
      expect(status).toBe(0);
      const followUp = tasks(stdout).find(t => t.title === FOLLOW_UP);
      const board = stdout.slice(stdout.indexOf('Step: fulfillment'));
      expect(board).toContain('Step: fulfillment — 1 linked task unfinished.');
      expect(board).not.toContain('all tasks done');
      expect(board).toContain(followUp!.id.replace(/^task:⟨?|⟩$/g, ''));
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'without "followUpOf" the task links to nothing and the message is addressed',
    () => {
      const { status, stdout } = step([capture({}), PROBE]);
      expect(status).toBe(0);
      expect(tasks(stdout).find(t => t.title === FOLLOW_UP)?.messages ?? []).toEqual([]);
      // Origin done and nothing unfinished linked: the message is addressed by the machine.
      expect(stdout).not.toContain('linked task unfinished');
    },
    TEST_TIMEOUT_MS,
  );
});
