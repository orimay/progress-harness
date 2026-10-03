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
 * `moment/end` reaches a task worker at that moment only. The page shows tags, the worker picks
 * tags, then rules to read in full, then acknowledges (user note dx0744bd); `complete` waits for
 * the `end` acknowledgement. No rule that fits the task = the page reads as it always did.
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

describe('each moment shows a tag menu, not rule text', () => {
  beforeEach(async () => {
    await addTopicEntry(db, { tags: ['moment/start'], text: AT_START });
    await addTopicEntry(db, { tags: ['moment/progress'], text: AT_PROGRESS });
    await addTopicEntry(db, { tags: ['moment/end'], text: AT_END });
    await addTopicEntry(db, { tags: ['moment/end', 'backend'], text: BACKEND_END });
  });

  it('start shows the start menu, outside the standing brief, and no other moment', async () => {
    const task = await seedTask();
    const { code, out } = await step({ page: 'start', role: 'task', task: shortId(task.id) });
    expect(code).toBe(0);
    expect(out).toContain('USER RULES, TASK START — 1 always apply.');
    expect(out).toContain('"page":"moment"');
    expect(out).toContain('"at":"start"');
    expect(out).not.toContain(AT_START);
    expect(standing(out)).not.toContain('moment');
    expect(out).not.toContain('TASK END');
  });

  it('progress logs the entry and then shows the progress menu', async () => {
    const task = await seedTask({ state: 'in_progress' });
    const { code, out } = await step({ page: 'progress', task: shortId(task.id), text: 'built the form' });
    expect(code).toBe(0);
    expect(out).toContain('✓ logged progress');
    expect(out).toContain('USER RULES, EACH PROGRESS LOG — 1 always apply.');
    expect(out).not.toContain(AT_PROGRESS);
    expect(out).not.toContain('TASK END');
  });

  it('the menu lists tags holding rules and marks the task\'s own', async () => {
    await addTopicEntry(db, { tags: ['moment/end', SUBJECT], text: SUBJECT_END });
    const task = await seedTask();
    const { code, out } = await step({ page: 'moment', task: shortId(task.id), at: 'end' });
    expect(code).toBe(0);
    expect(out).toContain('USER RULES, TASK END — 1 always apply. Tags with rules (* = on this task): backend, mobile-app*.');
    for (const text of [AT_END, BACKEND_END, SUBJECT_END]) expect(out).not.toContain(text);
  });
});

describe('pick tags, then topics, then acknowledge', () => {
  let sid: string;
  beforeEach(async () => {
    await addTopicEntry(db, { tags: ['moment/end'], text: AT_END });
    await addTopicEntry(db, { tags: ['moment/end', 'backend'], text: BACKEND_END });
    await addTopicEntry(db, { tags: ['moment/end', SUBJECT], text: `${SUBJECT_END}\n${SUBJECT_END_BODY}` });
    sid = shortId((await seedTask({ state: 'in_progress' })).id);
  });

  it('picked tags list titles of their rules and the always-apply ones, no body', async () => {
    const { code, out } = await step({ page: 'moment', task: sid, at: 'end', tags: [SUBJECT] });
    expect(code).toBe(0);
    expect(out).toContain(AT_END);
    expect(out).toContain(`${SUBJECT_END} (+more)`);
    expect(out).not.toContain(SUBJECT_END_BODY);
    expect(out).not.toContain(BACKEND_END);
    expect(out).toContain('"done":true');
  });

  it('picked topics print in full, only those', async () => {
    const listed = (await step({ page: 'moment', task: sid, at: 'end', tags: [SUBJECT] })).out;
    const id = /\[(t[0-9a-z]+)\] Check the screen/.exec(listed)?.[1];
    expect(id).toBeDefined();
    const { code, out } = await step({ page: 'moment', task: sid, at: 'end', tags: [SUBJECT], topicIds: [id] });
    expect(code).toBe(0);
    expect(out).toContain(SUBJECT_END_BODY);
    expect(out).not.toContain(AT_END);
  });

  it('a tag holding no rule for the moment is refused', async () => {
    const { code, out } = await step({ page: 'moment', task: sid, at: 'end', tags: ['nope'] });
    expect(code).toBe(1);
    expect(out).toContain('no end rules under "nope"');
  });

  it('complete is refused with the menu until done is recorded, then goes on', async () => {
    const payload = { page: 'complete', task: sid, evidence: 'screen restyled', check: 'true' };
    const first = await step(payload);
    expect(first.code).toBe(1);
    expect(first.out).toContain('NOT complete yet — user end rules not addressed this run.');
    expect(first.out).toContain('USER RULES, TASK END');
    expect(first.out).not.toContain(AT_END);
    expect((await findTaskByShortId(db, sid))?.state).toBe('in_progress');

    const done = await step({ page: 'moment', task: sid, at: 'end', tags: [], done: true });
    expect(done.code).toBe(0);
    expect(done.out).toContain('TASK END rules addressed — logged.');
    expect((await findTaskByShortId(db, sid))?.work_log?.at(-1)).toMatch(/\[moment end\] addressed: tags none; read none$/);

    const again = await step({ page: 'complete', task: sid });
    expect(again.code).toBe(0);
    expect(again.out).toContain('Step: complete');
    expect(again.out).not.toContain('USER RULES');
  });

  it('an acknowledgement from an earlier run does not count', async () => {
    const task = await findTaskByShortId(db, sid);
    await appendWorkLog(db, task!.id, '[2020-01-01T00:00:00.000Z] [moment end] addressed: tags none; read none');
    await db.query('UPDATE $id SET started_at = time::now()', { id: task!.id });
    const { code, out } = await step({ page: 'complete', task: sid });
    expect(code).toBe(1);
    expect(out).toContain('NOT complete yet');
  });
});

it('no tags picked and no always-apply rule: the pick itself is the acknowledgement', async () => {
  await addTopicEntry(db, { tags: ['moment/end', SUBJECT], text: SUBJECT_END });
  const sid = shortId((await seedTask({ state: 'in_progress' })).id);
  const pick = await step({ page: 'moment', task: sid, at: 'end', tags: [] });
  expect(pick.code).toBe(0);
  expect(pick.out).toContain('TASK END rules addressed — logged.');
  expect((await step({ page: 'complete', task: sid })).out).toContain('Step: complete');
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

  it('a tagless rule always applies: complete stops for it', async () => {
    await addTopicEntry(db, { tags: ['moment/end'], text: AT_END });
    const { complete } = await pages();
    expect(complete.code).toBe(1);
    expect(complete.out).toContain('1 always apply');
  });

  it('a rule tagged with a subject the task carries stops complete', async () => {
    await addTopicEntry(db, { tags: ['moment/end', SUBJECT], text: AT_END });
    const { complete } = await pages();
    expect(complete.code).toBe(1);
    expect(complete.out).toContain('mobile-app*');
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
  expect(pickRuleTag('moment/end', [])).toEqual({ tag: 'moment/end', reused: true });
  expect(pickRuleTag('moment/lunch', [])).toHaveProperty('refused');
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
