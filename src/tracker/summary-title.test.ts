import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { insertMessage } from './db/messages.ts';
import { shortId } from './db/schema.ts';
import { listAllTasks } from './db/tasks.ts';
import { runStep } from './step.ts';
import { slow } from '../test-scale.ts';

/**
 * A task's `summary` is its short one-line title (USER REPORT, msg ibuhz1qi3gg43918u7ha): the
 * board paints it as the card heading, so a multi-paragraph summary became a wall of bold text.
 * Every filing page refuses one over 220 chars or with a line break, before writing anything.
 */

const CLI = join(dirname(fileURLToPath(import.meta.url)), 'cli-main.ts');
const SPAWN_TIMEOUT_MS = slow(25_000);
const TEST_TIMEOUT_MS = slow(30_000);

const ISOLATED_ROOT = mkdtempSync(join(tmpdir(), 'harness-summary-title-root-'));
mkdirSync(join(ISOLATED_ROOT, '.guide'), { recursive: true });

const { HARNESS_WORKER: _lane, ...PARENT_ENV } = process.env;

const SEED = [{ title: 'Existing parent task body', summary: 'Existing parent', fixedId: 'parent01', state: 'open' }];

function step(requests: string[]) {
  const seedPath = join(mkdtempSync(join(tmpdir(), 'harness-summary-title-seed-')), 'seed.json');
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
  summary?: string;
}

function tasks(stdout: string): DumpedTask[] {
  const line = stdout.split('\n').find(l => l.startsWith('TASKS_JSON:'));
  if (!line) throw new Error(`no TASKS_JSON line in stdout:\n${stdout}`);
  return JSON.parse(line.slice('TASKS_JSON:'.length)) as DumpedTask[];
}

const ASK = 'Wire the feature into the dashboard';
const LONG = 'x'.repeat(221);
const MULTI_LINE = 'Audit the focus assistant\n\nThen list every gap';

function capture(summary: string): string {
  return JSON.stringify({
    page: 'capture',
    ask: ASK,
    verify: 'The dashboard shows feature X',
    summary,
    confirm: true,
    ignoreDuplicates: true,
  });
}

function expectRefused(stdout: string, reason: string) {
  expect(stdout).toContain(`"summary" ${reason}. Nothing was written.`);
  expect(stdout).toContain('"summary" is the short one-line title');
  expect(stdout).toContain('Put the long text in "ask" — the task body');
}

describe('filing pages refuse a prose summary', () => {
  it(
    'capture refuses a summary over 220 chars and writes nothing',
    () => {
      const { stdout } = step([capture(LONG)]);
      expectRefused(stdout, 'is 221 chars (max 220)');
      expect(tasks(stdout).find(t => t.title === ASK)).toBeUndefined();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'capture refuses a summary with a line break and writes nothing',
    () => {
      const { stdout } = step([capture(MULTI_LINE)]);
      expectRefused(stdout, 'has a line break');
      expect(tasks(stdout).find(t => t.title === ASK)).toBeUndefined();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'capture files a summary of exactly 220 chars',
    () => {
      const { stdout } = step([capture('y'.repeat(220))]);
      expect(tasks(stdout).find(t => t.title === ASK)?.summary).toBe('y'.repeat(220));
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'revise refuses a long summary and keeps the old one',
    () => {
      const { stdout } = step([JSON.stringify({ page: 'revise', task: 'parent01', summary: LONG })]);
      expectRefused(stdout, 'is 221 chars (max 220)');
      expect(tasks(stdout).find(t => t.id === 'task:parent01')?.summary).toBe('Existing parent');
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'extend refuses a multi-line summary and creates no child',
    () => {
      const { stdout } = step([
        JSON.stringify({ page: 'extend', task: 'parent01', ask: ASK, verify: 'done', summary: MULTI_LINE }),
      ]);
      expectRefused(stdout, 'has a line break');
      expect(tasks(stdout).find(t => t.title === ASK)).toBeUndefined();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'split refuses a part with a long summary and creates no part',
    () => {
      const { stdout } = step([
        JSON.stringify({
          page: 'split',
          task: 'parent01',
          parts: [
            { title: 'Part one', verify: 'one done', summary: 'Part one' },
            { title: 'Part two', verify: 'two done', summary: LONG },
          ],
        }),
      ]);
      expectRefused(stdout, 'is 221 chars (max 220)');
      expect(tasks(stdout).find(t => t.title === 'Part one')).toBeUndefined();
    },
    TEST_TIMEOUT_MS,
  );
});

const LONG_ASK = 'z'.repeat(300);

function expectFallbackRefused(stdout: string, field: string) {
  expect(stdout).toContain(
    `No "summary" sent, so the card heading falls back to "${field}", which is 300 chars (max 220). Nothing was written.`,
  );
  expect(stdout).toContain('"summary" is the short one-line title');
}

describe('a long body is refused as the fallback heading when no summary is sent', () => {
  it(
    'extend refuses a 300-char ask and creates no child',
    () => {
      const { stdout } = step([JSON.stringify({ page: 'extend', task: 'parent01', ask: LONG_ASK, verify: 'done' })]);
      expectFallbackRefused(stdout, 'ask');
      expect(tasks(stdout).find(t => t.title === LONG_ASK)).toBeUndefined();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "split's research gate refuses a 300-char ask and creates no research subtask",
    () => {
      const { stdout } = step([
        JSON.stringify({ page: 'split', task: 'parent01', researchGate: 'yes', ask: LONG_ASK, verify: 'researched' }),
      ]);
      expectFallbackRefused(stdout, 'ask');
      expect(tasks(stdout).find(t => t.title === LONG_ASK)).toBeUndefined();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'split refuses a part with a 300-char title and creates no part',
    () => {
      const { stdout } = step([
        JSON.stringify({
          page: 'split',
          task: 'parent01',
          parts: [
            { title: 'Part one', verify: 'one done' },
            { title: LONG_ASK, verify: 'two done' },
          ],
        }),
      ]);
      expectFallbackRefused(stdout, 'title');
      expect(tasks(stdout).find(t => t.title === 'Part one')).toBeUndefined();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'extend files a long ask when a short summary is sent',
    () => {
      const { stdout } = step([
        JSON.stringify({ page: 'extend', task: 'parent01', ask: LONG_ASK, verify: 'done', summary: 'Short title' }),
      ]);
      expect(tasks(stdout).find(t => t.title === LONG_ASK)?.summary).toBe('Short title');
    },
    TEST_TIMEOUT_MS,
  );
});

describe('triage extract refuses a prose summary', () => {
  it('writes no task and states the same rule', async () => {
    const saved = process.env.GUIDE_PROJECT_ROOT;
    process.env.GUIDE_PROJECT_ROOT = ISOLATED_ROOT;
    const { db } = await createMemDb();
    try {
      const lines: string[] = [];
      const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
        lines.push(args.map(a => String(a)).join(' '));
      });
      const send = (payload: unknown) => runStep(db, JSON.stringify(payload), ArgvKind.requests);
      const msgSid = shortId((await insertMessage(db, 'titles are walls of bold text')).id);
      await send({ page: 'triage', message: msgSid, role: 'triage', acs: ['Card titles stay one short line'] });
      const code = await send({
        page: 'triage',
        message: msgSid,
        role: 'triage',
        ac: 1,
        triage: 'extract',
        ask: ASK,
        verify: 'done',
        summary: MULTI_LINE,
        confirm: true,
      });
      log.mockRestore();
      expect(code).not.toBe(0);
      expectRefused(lines.join('\n'), 'has a line break');
      expect(await listAllTasks(db)).toEqual([]);
    } finally {
      await db.close();
      if (saved === undefined) delete process.env.GUIDE_PROJECT_ROOT;
      else process.env.GUIDE_PROJECT_ROOT = saved;
    }
  }, TEST_TIMEOUT_MS);
});
