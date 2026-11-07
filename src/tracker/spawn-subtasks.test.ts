import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { slow } from '../test-scale.ts';

/**
 * SPAWNED TASKS ARE SUBTASKS (message x294ur8hy8qk3do9dtji). Every path a running task files work
 * through — extend, split, capture "followUpOf" — creates the new task under it. A finding parked
 * during that task creates nothing until triage, which files it under that task as a finding
 * (later rulings, messages h2enhrpjtm2m3ijqyd5z and c3xp4jj7hy6nyjo94ot6).
 */

const CLI = join(dirname(fileURLToPath(import.meta.url)), 'cli-main.ts');
const SPAWN_TIMEOUT_MS = slow(25_000);
const TEST_TIMEOUT_MS = slow(30_000);

const ISOLATED_ROOT = mkdtempSync(join(tmpdir(), 'harness-spawn-root-'));
mkdirSync(join(ISOLATED_ROOT, '.guide'), { recursive: true });

// See `park-findings.test.ts`: an inherited `HARNESS_WORKER` lane changes what the router serves.
const { HARNESS_WORKER: _lane, ...PARENT_ENV } = process.env;

const SEED = [
  {
    title: 'Running task',
    summary: 'the spawning task',
    fixedId: 'spawner01',
    state: 'in_progress',
    fixedMessages: [
      { id: 'askmsg01', text: 'Please build feature X', linked: true },
      { id: 'bugmsg01', text: 'bug: foo crashes in x.ts', finding: true, foundDuring: true },
    ],
  },
  {
    title: 'Finished task',
    summary: 'already accepted',
    fixedId: 'finished01',
    state: 'done',
  },
];

function step(requests: string[]) {
  const seedPath = join(mkdtempSync(join(tmpdir(), 'harness-spawn-seed-')), 'seed.json');
  writeFileSync(seedPath, JSON.stringify(SEED));
  const asUser = (r: string) => (r.includes('"fromUser":true') ? `@@AS_USER@@${r}` : r);
  const result = spawnSync('bun', [CLI, 'step', ...requests.map(asUser)], {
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
  state: string;
  parent?: string;
}

function tasks(stdout: string): DumpedTask[] {
  const line = stdout.split('\n').find(l => l.startsWith('TASKS_JSON:'));
  if (!line) throw new Error(`no TASKS_JSON line in stdout:\n${stdout}`);
  return JSON.parse(line.slice('TASKS_JSON:'.length)) as DumpedTask[];
}

function byTitle(stdout: string, title: string): DumpedTask {
  const found = tasks(stdout).find(t => t.title === title);
  if (!found) throw new Error(`no task "${title}" in:\n${stdout}`);
  return found;
}

function capture(extra: Record<string, unknown>): string {
  return JSON.stringify({
    page: 'capture',
    ask: 'Wire the feature into the dashboard',
    verify: 'The dashboard shows feature X',
    summary: 'Follow-up: dashboard wiring',
    confirm: true,
    ignoreDuplicates: true,
    ...extra,
  });
}

describe('a task spawned by a running task is its subtask', () => {
  it(
    'extend files the new task under the spawning task',
    () => {
      const { status, stdout } = step([
        '{"page":"extend","task":"spawner01","ask":"Extended piece","verify":"piece done"}',
      ]);
      expect(status).toBe(0);
      expect(byTitle(stdout, 'Extended piece').parent).toBe('task:spawner01');
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'split files every part under the spawning task',
    () => {
      const { status, stdout } = step([
        '{"page":"split","task":"spawner01","researchGate":"no","parts":[{"title":"Part one","verify":"one done"},{"title":"Part two","verify":"two done"}]}',
      ]);
      expect(status).toBe(0);
      expect(byTitle(stdout, 'Part one').parent).toBe('task:spawner01');
      expect(byTitle(stdout, 'Part two').parent).toBe('task:spawner01');
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'capture "followUpOf" a running task files the follow-up under it, and says so',
    () => {
      const { status, stdout } = step([capture({ followUpOf: 'spawner01' })]);
      expect(status).toBe(0);
      expect(byTitle(stdout, 'Wire the feature into the dashboard').parent).toBe('task:spawner01');
      expect(stdout).toContain('Filed as subtask of spawner01.');
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'capture "followUpOf" a finished task stays top-level and leaves that task done',
    () => {
      const { status, stdout } = step([capture({ followUpOf: 'finished01' })]);
      expect(status).toBe(0);
      expect(byTitle(stdout, 'Wire the feature into the dashboard').parent).toBeUndefined();
      expect(byTitle(stdout, 'Finished task').state).toBe('done');
    },
    TEST_TIMEOUT_MS,
  );
});

describe('a finding becomes a subtask only through triage', () => {
  it(
    'park of kind bug during a task creates no task under it',
    () => {
      const { status, stdout } = step([
        '{"page":"park","task":"spawner01","kind":"bug","text":"bug: bar leaks in y.ts"}',
      ]);
      expect(status).toBe(0);
      expect(tasks(stdout).filter(t => t.parent === 'task:spawner01')).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'the task triage files for a bug found during a running task is filed under it',
    () => {
      const { status, stdout } = step([
        '{"page":"findings","approve":["bugmsg01"],"fromUser":true}',
        '{"page":"triage","message":"bugmsg01","acs":["foo no longer crashes"],"role":"triage"}',
        '{"page":"triage","message":"bugmsg01","ac":1,"triage":"extract","ask":"Fix foo crash","verify":"foo runs","summary":"foo crash fix","confirm":true,"duplicateAction":"create","role":"triage"}',
      ]);
      expect(status).toBe(0);
      expect(stdout).toContain('parked while working on task spawner01');
      expect(byTitle(stdout, 'Fix foo crash').parent).toBe('task:spawner01');
    },
    TEST_TIMEOUT_MS,
  );
});
