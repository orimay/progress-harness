import type { Surreal } from 'surrealdb';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskRecord } from './db/schema.ts';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { insertTask } from './db/tasks.ts';
import { shortId } from './display.ts';
import { runStep } from './step.ts';

/**
 * A worker logged at 01:45, worked 13 more minutes and completed at 01:58; the validator had no log
 * of that stretch (msg:rebiwfoz1vcjox1kug1n). `complete` refuses work left out of the log, and the
 * validator's pages show the log with its stamps and how long before done the last entry was.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-complete-log-gap-root-'));
const MIN = 60_000;

async function step(db: Surreal, payload: unknown): Promise<{ code: number; out: string }> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, out: out.join('\n') };
}

function complete(sid: string) {
  return {
    page: 'complete',
    files: [],
    task: sid,
    evidence: 'report written, check run',
    check: 'node -e "process.exit(0)"',
    acChecks: [
      {
        ac: 1,
        checked: 'grep -n "lead" src/report.md',
        result: 'line 4: the lead statement',
        reachedFrom: 'src/extension/index.ts activate → code under test',
        exception: 1,
      },
      {
        ac: 2,
        checked: 'node -e "process.exit(0)"',
        result: 'exit 0, nothing printed',
        reachedFrom: 'src/extension/index.ts activate → code under test',
      },
    ],
  };
}

async function stateOf(db: Surreal, id: TaskRecord['id']): Promise<string | undefined> {
  const [rows] = await db.query<[TaskRecord[]]>('SELECT state FROM $id', { id });
  return rows?.[0]?.state;
}

describe('complete after work left out of the progress log', () => {
  let db: Surreal;
  let id: TaskRecord['id'];
  let sid: string;
  let savedRoot: string | undefined;
  let now: number;

  beforeEach(async () => {
    savedRoot = process.env.GUIDE_PROJECT_ROOT;
    process.env.GUIDE_PROJECT_ROOT = ROOT;
    // `progress` marks each line with the lane from HARNESS_WORKER; pin it so the shell does not decide.
    vi.stubEnv('HARNESS_WORKER', 'task');
    ({ db } = await createMemDb());
    const task = await insertTask(
      db,
      {
        title: 'ship the report',
        summary: 'ship the report',
        verify: 'the report is written and its check exits 0',
        acs: ['the report leads with its finding', 'the check exits 0'],
      },
      { embedding: ZERO_EMBEDDING },
    );
    id = task.id;
    sid = shortId(task.id);
    now = Date.now();
    vi.useFakeTimers({ toFake: ['Date'], now });
    expect((await step(db, { page: 'start', task: sid })).code).toBe(0);
    expect((await step(db, { page: 'progress', task: sid, text: 'wrote the report' })).code).toBe(
      0,
    );
  });

  afterEach(async () => {
    vi.useRealTimers();
    await db.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (savedRoot === undefined) delete process.env.GUIDE_PROJECT_ROOT;
    else process.env.GUIDE_PROJECT_ROOT = savedRoot;
  });

  it('is refused 13 silent minutes after the last log, telling the worker to log first', async () => {
    vi.setSystemTime(now + 13 * MIN);
    const { code, out } = await step(db, complete(sid));
    expect(code).not.toBe(0);
    expect(out).toContain('13 min since last progress log');
    expect(out).toContain(
      `Log it first, then re-send complete: {"page":"progress","task":"${sid}"`,
    );
    expect(await stateOf(db, id)).toBe('in_progress');
  });

  it('completes once the stretch is logged', async () => {
    vi.setSystemTime(now + 13 * MIN);
    expect(
      (await step(db, { page: 'progress', task: sid, text: 'ran the check, all green' })).code,
    ).toBe(0);
    const { code } = await step(db, complete(sid));
    expect(code).toBe(0);
    expect(await stateOf(db, id)).toBe('validating');
  });

  it.each(['start', 'show', 'work'])(
    'shows the validator, on the %s page, the stamped log and the gap from its last entry to done',
    async page => {
      const loggedAt = new Date(now + 2 * MIN).toISOString();
      vi.setSystemTime(now + 2 * MIN);
      expect(
        (await step(db, { page: 'progress', task: sid, text: 'ran the check, all green' })).code,
      ).toBe(0);
      vi.setSystemTime(now + 9 * MIN);
      expect((await step(db, complete(sid))).code).toBe(0);

      const { code, out } = await step(db, { page, task: sid });
      expect(code).toBe(0);
      expect(out).toContain(`[${new Date(now).toISOString()}] [task] wrote the report`);
      expect(out).toContain(`[${loggedAt}] [task] ran the check, all green`);
      expect(out).toContain(
        `sent: ${new Date(now + 9 * MIN).toISOString()} — 7 min after last log entry [${loggedAt}]`,
      );
    },
  );
});
