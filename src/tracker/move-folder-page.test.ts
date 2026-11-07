import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { slow } from '../test-scale.ts';

/**
 * THE `move-folder` PAGE, driven through the CLI on the mem engine. The two-store copy itself is
 * proven in `db/folder-move.test.ts`; this file proves the page: its refusals, its preview that
 * writes nothing, and that one confirmed call takes the task AND the message it was filed from out
 * of this folder together. (On the mem engine the target is a throwaway store, so what is read
 * back here is the source side.)
 */

const CLI = join(dirname(fileURLToPath(import.meta.url)), 'cli-main.ts');
const SPAWN_TIMEOUT_MS = slow(25_000);
const TEST_TIMEOUT_MS = slow(30_000);

const HERE = mkdtempSync(join(tmpdir(), 'harness-move-folder-here-'));
mkdirSync(join(HERE, '.guide'), { recursive: true });
const OTHER = mkdtempSync(join(tmpdir(), 'harness-move-folder-other-'));
mkdirSync(join(OTHER, '.guide'), { recursive: true });
const NO_TRACKER = mkdtempSync(join(tmpdir(), 'harness-move-folder-bare-'));

const { HARNESS_WORKER: _lane, ...PARENT_ENV } = process.env;

const SEED = [
  {
    fixedId: 'mvtask000001',
    title: 'build the thing',
    summary: 'build the thing',
    state: 'open',
    messageTexts: ['please build the thing'],
  },
  {
    fixedId: 'mvlone000001',
    title: 'carries a loose message',
    summary: 'carries a loose message',
    state: 'done',
    fixedMessages: [{ id: 'mvmsg0000001', text: 'a message no task was filed from', processed: true }],
  },
  { fixedId: 'mvstays00001', title: 'stays here', summary: 'stays here', state: 'open' },
  {
    fixedId: 'mvtria000001',
    title: 'carries a message in triage',
    summary: 'carries a message in triage',
    state: 'done',
    fixedMessages: [{ id: 'mvtrimsg0001', text: 'a message triage is reading', triaging: true }],
  },
  {
    fixedId: 'mvheld000001',
    title: 'being worked',
    summary: 'being worked',
    state: 'in_progress',
  },
];

/** A spawned CLI is the `agent` caller; `asUser` runs the requests as the user's own dashboard
 *  through the mem-engine-only `@@AS_USER@@` token (index.ts). */
function step(requests: object[], asUser = false, seed: object[] = SEED) {
  const seedPath = join(mkdtempSync(join(tmpdir(), 'harness-move-folder-seed-')), 'seed.json');
  writeFileSync(seedPath, JSON.stringify(seed));
  const argv = requests.map(r => `${asUser ? '@@AS_USER@@' : ''}${JSON.stringify(r)}`);
  const result = spawnSync('bun', [CLI, 'step', ...argv], {
    encoding: 'utf8',
    timeout: SPAWN_TIMEOUT_MS,
    env: { ...PARENT_ENV, GUIDE_ENGINE: 'mem', GUIDE_EMBEDDER: 'zero', GUIDE_PROJECT_ROOT: HERE, GUIDE_SEED: seedPath },
  });
  return { status: result.status, stdout: result.stdout ?? '' };
}

type Dumped = { id: string; transferred?: { ac: number; folder: string; copy: string }[]; transferred_at?: string };

function dumped(stdout: string, tag: 'MESSAGES_JSON' | 'TASKS_JSON'): Dumped[] {
  const line = stdout.split('\n').reverse().find(l => l.startsWith(`${tag}:`));
  return line ? (JSON.parse(line.slice(tag.length + 1)) as Dumped[]) : [];
}

/** Two tasks filed from ONE message, each covering one of its criteria. */
const SHARED_ACS = ['login page renders', 'export writes a csv file'];
const SHARED_SEED = [
  {
    fixedId: 'mvlogin00001',
    title: 'login page',
    summary: 'login page',
    state: 'open',
    acs: [SHARED_ACS[0]],
    fixedMessages: [{ id: 'mvshared0001', text: 'login and export', processed: true, linked: true, acs: SHARED_ACS }],
  },
  {
    fixedId: 'mvexport0001',
    title: 'csv export',
    summary: 'csv export',
    state: 'open',
    acs: [SHARED_ACS[1]],
    fixedMessages: [{ id: 'mvshared0001', text: 'login and export', linked: true }],
  },
];

describe('the move-folder page', () => {
  it(
    'refuses a finding whose parent stays behind, naming both and the way on',
    () => {
      const seed = [
        { fixedId: 'mvticket0001', title: 'the ticket', summary: 'the ticket', state: 'open' },
        { fixedId: 'mvfind000001', title: 'a finding', summary: 'a finding', state: 'open', finding: true, parentIndex: 0 },
      ];
      const { status, stdout } = step([{ page: 'move-folder', task: 'mvfind000001', folder: OTHER }], false, seed);
      expect(status).toBe(1);
      expect(stdout).toContain('mvfind000001');
      expect(stdout).toContain('mvticket0001');
      expect(stdout).toContain('would land at root');
      expect(stdout).toContain('Fix: move parent mvticket0001 instead');
      expect(stdout).toContain('Nothing moved.');
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'previews what would move, and writes nothing without confirm',
    () => {
      const { status, stdout } = step([
        { page: 'move-folder', task: 'mvtask000001', folder: OTHER },
      ]);
      expect(status).toBe(0);
      expect(stdout).toContain('task mvtask000001');
      expect(stdout).toContain('please build the thing');
      expect(stdout).toContain('Nothing is moved yet.');
      expect(dumped(stdout, 'MESSAGES_JSON')).toHaveLength(3);
      expect(dumped(stdout, 'TASKS_JSON').map(t => t.id)).toContain('task:mvtask000001');
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'moves the task and its message out of this folder in one confirmed call',
    () => {
      const { status, stdout } = step([
        { page: 'move-folder', task: 'mvtask000001', folder: OTHER, confirm: true },
      ]);
      expect(status).toBe(0);
      expect(stdout).toContain('✓ moved 1 task(s) and 1 message(s)');
      const tasks = dumped(stdout, 'TASKS_JSON').map(t => t.id);
      expect(tasks).not.toContain('task:mvtask000001');
      expect(tasks).toContain('task:mvstays00001');
      // Only the loose seeded messages are left: the task's own message went with it.
      expect(dumped(stdout, 'MESSAGES_JSON').map(m => m.id)).toEqual([
        'message:mvmsg0000001',
        'message:mvtrimsg0001',
      ]);
    },
    TEST_TIMEOUT_MS,
  );

  // The message→task cascade is proven across two real stores in db/folder-move.test.ts; the seed
  // cannot pin the id of a LINKED message, so this checks the page's "message" door on its own.
  it(
    'moves only the named task when its message is shared, and splits the message',
    () => {
      const { status, stdout } = step(
        [{ page: 'move-folder', task: 'mvlogin00001', folder: OTHER, confirm: true }],
        false,
        SHARED_SEED,
      );
      expect(status).toBe(0);
      expect(stdout).toContain('✓ moved 1 task(s) and 0 message(s)');
      expect(stdout).toMatch(/msg:mvshared0001 split: copy msg:\S+ takes AC 1;/);
      expect(dumped(stdout, 'TASKS_JSON').map(t => t.id)).toEqual(['task:mvexport0001']);
      const [original] = dumped(stdout, 'MESSAGES_JSON');
      expect(original?.id).toBe('message:mvshared0001');
      expect(original?.transferred?.map(t => [t.ac, t.folder])).toEqual([[1, OTHER]]);
      expect(original?.transferred_at).toBeUndefined();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'the last task to leave a shared message takes the message whole',
    () => {
      const { status, stdout } = step(
        [
          { page: 'move-folder', task: 'mvlogin00001', folder: OTHER, confirm: true },
          { page: 'move-folder', task: 'mvexport0001', folder: OTHER, confirm: true },
        ],
        false,
        SHARED_SEED,
      );
      expect(status).toBe(0);
      expect(dumped(stdout, 'TASKS_JSON')).toEqual([]);
      const ids = dumped(stdout, 'MESSAGES_JSON').map(m => m.id);
      // The last task to leave takes the message whole: nothing here links it any more.
      expect(ids).not.toContain('message:mvshared0001');
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'moves a message named by id',
    () => {
      const { status, stdout } = step([
        { page: 'move-folder', message: 'mvmsg0000001', folder: OTHER, confirm: true },
      ]);
      expect(status).toBe(0);
      expect(stdout).toContain('✓ moved 0 task(s) and 1 message(s)');
      expect(dumped(stdout, 'MESSAGES_JSON').map(m => m.id)).not.toContain('message:mvmsg0000001');
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "the user's move takes a message off the triage run reading it, in one call",
    () => {
      const { status, stdout } = step(
        [{ page: 'move-folder', message: 'mvtrimsg0001', folder: OTHER, confirm: true }],
        true,
      );
      expect(status).toBe(0);
      expect(stdout).toContain('✓ moved 0 task(s) and 1 message(s)');
      expect(stdout).not.toMatch(/take message over/i);
      expect(dumped(stdout, 'MESSAGES_JSON').map(m => m.id)).not.toContain('message:mvtrimsg0001');
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "the user's move takes a task off the worker running it, in one call",
    () => {
      const { status, stdout } = step(
        [{ page: 'move-folder', task: 'mvheld000001', folder: OTHER, confirm: true }],
        true,
      );
      expect(status).toBe(0);
      expect(stdout).toContain('✓ moved 1 task(s) and 0 message(s)');
      expect(stdout).not.toMatch(/being worked right now|stop that worker/i);
      expect(dumped(stdout, 'TASKS_JSON').map(t => t.id)).not.toContain('task:mvheld000001');
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "an agent's move refuses a message a triage run is reading",
    () => {
      const { status, stdout } = step([
        { page: 'move-folder', message: 'mvtrimsg0001', folder: OTHER, confirm: true },
      ]);
      expect(status).toBe(1);
      expect(stdout).toContain('being triaged right now');
      expect(dumped(stdout, 'MESSAGES_JSON').map(m => m.id)).toContain('message:mvtrimsg0001');
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "refuses a folder with no tracker, this folder, and an agent's move of a task a worker holds",
    () => {
      const bare = step([{ page: 'move-folder', task: 'mvtask000001', folder: NO_TRACKER }]);
      expect(bare.status).toBe(1);
      expect(bare.stdout).toContain('holds no tracker');

      const same = step([{ page: 'move-folder', task: 'mvtask000001', folder: HERE }]);
      expect(same.status).toBe(1);
      expect(same.stdout).toContain('is this folder already');

      const held = step([
        { page: 'move-folder', task: 'mvheld000001', folder: OTHER, confirm: true },
      ]);
      expect(held.status).toBe(1);
      expect(held.stdout).toContain('being worked right now');
      expect(dumped(held.stdout, 'TASKS_JSON').map(t => t.id)).toContain('task:mvheld000001');
    },
    TEST_TIMEOUT_MS,
  );
});
