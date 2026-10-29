import type { Surreal } from 'surrealdb';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskRecord } from './db/schema.ts';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { appendWorkLog, findTaskByShortId, insertTask } from './db/tasks.ts';
import { addTopicEntry, pickRuleTag } from './db/topics.ts';
import { shortId } from './display.ts';
import { runStep } from './step.ts';

/**
 * MOMENT GUIDANCE (`qd6imkbm9r5fqt4an0bn`): a rule filed under `moment/start`, `moment/progress` or
 * `moment/end` reaches a task worker at that moment only, printed in full on the page that is the
 * moment (start, progress, complete) — nothing to pick or acknowledge; the first `complete` of a
 * run stops once to show the end rules. No rule that fits the task = the page reads as it always did.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-moment-guidance-'));
const SUBJECT = 'mobile-app';

const AT_START = 'Read the design doc first';
const AT_PROGRESS = 'Name the files you touched';
const AT_END = 'Make sure all work is jj committed';
const BACKEND_END = 'Run the migration check';
const SUBJECT_END = 'Check the screen on a phone';
const SUBJECT_END_BODY = 'Both iOS and Android, portrait and landscape.';

const HARNESS_ENV = [
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_PID',
  'GUIDE_CONTEXT_FILE',
  'GUIDE_DB_DIR',
  'GUIDE_LANE',
  'GUIDE_LANE_RULES',
  'GUIDE_PROJECT_ROOT',
  'GUIDE_STEP_LOG',
  'GUIDE_TASK_ID',
  'HARNESS_WORKER',
];
const savedEnv = new Map(HARNESS_ENV.map(name => [name, process.env[name]]));

let db: Surreal;

async function step(payload: unknown): Promise<{ code: number; out: string }> {
  const lines: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    lines.push(args.map(a => String(a)).join(' '));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, out: lines.join('\n') };
}

function seedTask(fields: Partial<TaskRecord> = {}): Promise<TaskRecord> {
  return insertTask(
    db,
    {
      title: 'restyle the mobile app settings screen',
      summary: 'the settings screen of the mobile app',
      verify: 'the screen matches the design system',
      tags: [SUBJECT],
      ...fields,
    },
    { embedding: ZERO_EMBEDDING },
  );
}

/** The `STANDING CONTEXT` section of a page, empty when there is none. */
function standing(out: string): string {
  const start = out.indexOf('STANDING CONTEXT');
  if (start < 0) return '';
  const end = out.indexOf('\n\n', start);
  return out.slice(start, end < 0 ? undefined : end);
}

beforeEach(async () => {
  for (const name of HARNESS_ENV) delete process.env[name];
  process.env.GUIDE_PROJECT_ROOT = ROOT;
  ({ db } = await createMemDb());
});

afterEach(async () => {
  await db.close();
  vi.restoreAllMocks();
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

describe('each moment\'s page prints its rules in full', () => {
  beforeEach(async () => {
    await addTopicEntry(db, { tags: ['moment/start'], text: AT_START });
    await addTopicEntry(db, { tags: ['moment/progress'], text: AT_PROGRESS });
    await addTopicEntry(db, { tags: ['moment/end'], text: AT_END });
    await addTopicEntry(db, { tags: ['moment/end', 'backend'], text: BACKEND_END });
  });

  it('start prints the start rules, outside the standing brief, and no other moment', async () => {
    const task = await seedTask();
    const { code, out } = await step({ page: 'start', role: 'task', task: shortId(task.id) });
    expect(code).toBe(0);
    expect(out).toContain('USER RULES, TASK START — do each.');
    expect(out).toContain(AT_START);
    expect(out).not.toContain('"page":"moment"');
    expect(standing(out)).not.toContain('moment');
    expect(out).not.toContain('TASK END');
  });

  it('progress logs the entry and then prints the progress rules', async () => {
    const task = await seedTask({ state: 'in_progress' });
    const { code, out } = await step({ page: 'progress', task: shortId(task.id), text: 'built the form' });
    expect(code).toBe(0);
    expect(out).toContain('✓ logged progress');
    expect(out).toContain('USER RULES, EACH PROGRESS LOG — do each.');
    expect(out).toContain(AT_PROGRESS);
    expect(out).toContain('USER RULES, TASK END');
  });

  it('the moment page prints the rules that fit, multi-line ones whole, and skips other subjects', async () => {
    await addTopicEntry(db, { tags: ['moment/end', SUBJECT], text: `${SUBJECT_END}\n${SUBJECT_END_BODY}` });
    const task = await seedTask();
    const { code, out } = await step({ page: 'moment', task: shortId(task.id), at: 'end' });
    expect(code).toBe(0);
    for (const text of [AT_END, SUBJECT_END, SUBJECT_END_BODY]) expect(out).toContain(text);
    expect(out).not.toContain(BACKEND_END);
  });
});

describe('complete prints the end rules once per run, no acknowledge call', () => {
  let sid: string;
  beforeEach(async () => {
    await addTopicEntry(db, { tags: ['moment/end'], text: AT_END });
    sid = shortId((await seedTask({ state: 'in_progress' })).id);
  });

  const DONE = {
    evidence: 'screen restyled',
    check: 'node -e "process.exit(0)"',
    acChecks: [{ ac: 1, checked: 'node -e "process.exit(0)"', result: 'exit 0, restyle script ran' }],
  };

  it('first complete stops with the rules in full; the re-send goes on', async () => {
    const first = await step({ page: 'complete', task: sid, ...DONE });
    expect(first.code).toBe(1);
    expect(first.out).toContain('NOT complete yet — user end rules first.');
    expect(first.out).toContain(AT_END);
    expect(first.out).not.toContain('"page":"moment"');
    expect((await findTaskByShortId(db, sid))?.state).toBe('in_progress');
    expect((await findTaskByShortId(db, sid))?.work_log?.at(-1)).toMatch(/\[moment end\] rules shown$/);

    const again = await step({ page: 'complete', task: sid, ...DONE });
    expect(again.out).not.toContain('USER RULES');
    expect((await findTaskByShortId(db, sid))?.state).not.toBe('in_progress');
  });

  // Measured 2026-10-20: 59 refused completes in 10h, each re-sent whole (~840 output tokens).
  it('the stop names a bare re-send, and the bare re-send finishes with the payload it held', async () => {
    const first = await step({ page: 'complete', task: sid, ...DONE });
    expect(first.out).toContain(`{"page":"complete","task":"${sid}"}`);

    const again = await step({ page: 'complete', task: sid });
    expect(again.out).not.toContain('USER RULES');
    expect((await findTaskByShortId(db, sid))?.state).not.toBe('in_progress');
  });

  // A bare re-send runs the held check silently; a Bash call over 4 min outlives the 5-min cache.
  it('the re-send hint names the held check and has a long one waited on in 4-min slices', async () => {
    const { out } = await step({ page: 'complete', task: sid, ...DONE, check: 'npm test' });
    const hint = out.split('\n').find(l => l.includes('re-send bare')) ?? '';
    expect(hint).toContain('`npm test`');
    expect(out).toContain(`guide step '{"page":"complete","task":"${sid}"}' > /tmp/complete.log 2>&1 & echo $!`);
    expect(out).toContain('timeout 240 sh -c "while kill -0 <pid> 2>/dev/null; do sleep 5; done"; tail -5 /tmp/complete.log');
    expect(out).not.toContain('600000');
  });

  it('with no check held, the re-send hint asks for no wait', async () => {
    const { out } = await step({ page: 'complete', task: sid, evidence: 'screen restyled' });
    expect(out).toContain('re-send bare');
    expect(out).not.toContain('timeout 240');
    expect(out).not.toContain('600000');
  });

  it('a check that timed out names the tracker ceiling and the 4-min slice wait, never a Bash timeout', async () => {
    // The first complete of the run stops on the end rules; the timeout shows on the re-send.
    await step({ page: 'complete', task: sid, ...DONE });
    const { out } = await step({ page: 'complete', task: sid, ...DONE, check: 'sleep 3 && node -e "process.exit(0)"', timeoutMs: 1000 });
    expect(out).toContain('(timed out)');
    expect(out).toContain('"timeoutMs": <ms>');
    expect(out).toContain('timeout 240 sh -c "while kill -0 <pid> 2>/dev/null; do sleep 5; done"; tail -5 /tmp/complete.log');
    expect(out).not.toContain('Bash timeout');
    expect((await findTaskByShortId(db, sid))?.state).toBe('in_progress');
  });

  it('a full re-send replaces the held payload', async () => {
    await step({ page: 'complete', task: sid, ...DONE });
    const again = await step({ page: 'complete', task: sid, evidence: 'screen restyled', check: 'true' });
    expect(again.out).toContain('1 criterion not yet verified');
    expect((await findTaskByShortId(db, sid))?.state).toBe('in_progress');
  });

  it('with nothing held, a bare complete opens the complete page as before', async () => {
    const task = await findTaskByShortId(db, sid);
    await appendWorkLog(db, task!.id, `[${new Date().toISOString()}] [moment end] rules shown`);
    const { code, out } = await step({ page: 'complete', task: sid });
    expect(code).toBe(0);
    expect(out).toContain('Step: complete');
    expect((await findTaskByShortId(db, sid))?.state).toBe('in_progress');
  });

  it('a payload held in an earlier run is not used by a later one', async () => {
    await step({ page: 'complete', task: sid, evidence: 'screen restyled', check: 'true' });
    const task = await findTaskByShortId(db, sid);
    await db.query('UPDATE $id SET started_at = time::now() + 1s', { id: task!.id });
    await appendWorkLog(db, task!.id, `[${new Date(Date.now() + 2000).toISOString()}] [moment end] rules shown`);
    const { out } = await step({ page: 'complete', task: sid });
    expect(out).toContain('Step: complete');
    expect((await findTaskByShortId(db, sid))?.state).toBe('in_progress');
  });

  // Measured 2026-10-21: 21 refused first completes in 10h, one extra turn each.
  it('the first progress log of a run shows the end rules, and complete then goes through first time', async () => {
    const first = await step({ page: 'progress', task: sid, text: 'built the form' });
    expect(first.out).toContain('USER RULES, TASK END');
    expect(first.out).toContain(AT_END);

    const later = await step({ page: 'progress', task: sid, text: 'wired the form' });
    expect(later.out).not.toContain('TASK END');

    const done = await step({ page: 'complete', task: sid, ...DONE });
    expect(done.out).not.toContain('NOT complete yet');
    expect((await findTaskByShortId(db, sid))?.state).not.toBe('in_progress');
  });

  it('a validator\'s progress log does not show the worker\'s end rules', async () => {
    const task = await findTaskByShortId(db, sid);
    await db.query('UPDATE $id SET state = "validating"', { id: task!.id });
    const { out } = await step({ page: 'progress', task: sid, text: 'reran the check' });
    expect(out).not.toContain('TASK END');
  });

  it('end rules shown on progress in an earlier run still stop this run\'s first complete', async () => {
    await step({ page: 'progress', task: sid, text: 'built the form' });
    const task = await findTaskByShortId(db, sid);
    await db.query('UPDATE $id SET started_at = time::now() + 1s', { id: task!.id });
    const { code, out } = await step({ page: 'complete', task: sid, ...DONE });
    expect(code).toBe(1);
    expect(out).toContain('NOT complete yet');
  });

  it('rules shown in an earlier run do not count', async () => {
    const task = await findTaskByShortId(db, sid);
    await appendWorkLog(db, task!.id, '[2020-01-01T00:00:00.000Z] [moment end] rules shown');
    await db.query('UPDATE $id SET started_at = time::now()', { id: task!.id });
    const { code, out } = await step({ page: 'complete', task: sid });
    expect(code).toBe(1);
    expect(out).toContain('NOT complete yet');
  });
});

describe('moment guidance never blocks a worker it does not fit', () => {
  async function pages(): Promise<{ start: string; progress: string; complete: { code: number; out: string } }> {
    const task = await seedTask({ state: 'in_progress' });
    const sid = shortId(task.id);
    const start = (await step({ page: 'work', task: sid })).out;
    const progress = (await step({ page: 'progress', task: sid, text: 'built the form' })).out;
    const complete = await step({ page: 'complete', task: sid });
    return { start, progress, complete };
  }

  it('with no rules, no page shows moment rules and complete opens as before', async () => {
    const { start, progress, complete } = await pages();
    for (const out of [start, progress, complete.out]) expect(out).not.toContain('USER RULES');
    expect(complete.code).toBe(0);
    expect(complete.out).toContain('Step: complete');
  });

  it('a rule tagged with a subject the task does not carry is not shown and does not stop complete', async () => {
    await addTopicEntry(db, { tags: ['moment/start', 'backend'], text: AT_START });
    await addTopicEntry(db, { tags: ['moment/progress', 'backend'], text: AT_PROGRESS });
    await addTopicEntry(db, { tags: ['moment/end', 'backend'], text: AT_END });
    const { start, progress, complete } = await pages();
    for (const out of [start, progress, complete.out]) expect(out).not.toContain('USER RULES');
    expect(complete.code).toBe(0);
    expect(complete.out).toContain('Step: complete');
  });

  it('a tagless rule always applies: progress shows it', async () => {
    await addTopicEntry(db, { tags: ['moment/end'], text: AT_END });
    const { progress } = await pages();
    expect(progress).toContain(AT_END);
  });

  it('a rule tagged with a subject the task carries is shown', async () => {
    await addTopicEntry(db, { tags: ['moment/end', SUBJECT], text: AT_END });
    const { progress } = await pages();
    expect(progress).toContain(AT_END);
  });

  it('a rule scoped to another lane is not shown to a task worker', async () => {
    await addTopicEntry(db, { tags: ['moment/end', 'lane/validate'], text: AT_END });
    const { complete } = await pages();
    expect(complete.code).toBe(0);
    expect(complete.out).not.toContain('USER RULES');
  });
});

it('a moment rule is never in the standing brief, even under a subject the task carries', async () => {
  await addTopicEntry(db, { tags: ['moment/end', SUBJECT], text: AT_END });
  const task = await seedTask();
  const { out } = await step({ page: 'start', role: 'task', task: shortId(task.id) });
  expect(standing(out)).not.toContain(AT_END);
  expect(out).not.toContain('USER RULES');
});

it('only the three moments code names can be filed under', () => {
  expect(pickRuleTag('moment/end', [], {})).toEqual({ tag: 'moment/end', reused: true });
  expect(pickRuleTag('moment/lunch', [], {})).toHaveProperty('refused');
});

describe('an invalid "at" is refused with the call to send instead', () => {
  it('names the value it got and the moment it most likely meant', async () => {
    const sid = shortId((await seedTask()).id);
    const { code, out } = await step({ page: 'moment', task: sid, at: 'complete' });
    expect(code).not.toBe(0);
    expect(out).toContain('"at":"complete" is not a moment.');
    expect(out).toContain('"start" (task start), "progress" (each progress log), "end" (task end)');
    expect(out).toContain(`Send: {"page":"moment","task":"${sid}","at":"end"}`);
  });

  it('lists one call per moment when nothing fits', async () => {
    const sid = shortId((await seedTask()).id);
    const { code, out } = await step({ page: 'moment', task: sid });
    expect(code).not.toBe(0);
    expect(out).toContain('"at" missing.');
    for (const at of ['start', 'progress', 'end'])
      expect(out).toContain(`Send: {"page":"moment","task":"${sid}","at":"${at}"}`);
  });
});
