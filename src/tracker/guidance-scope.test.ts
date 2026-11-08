import type { Surreal } from 'surrealdb';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskRecord } from './db/schema.ts';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { captureGuidance, insertMessage } from './db/messages.ts';
import { findTaskByShortId, insertTask } from './db/tasks.ts';
import {
  addTopicEntry,
  LANE_TAGS,
  listTopicEntriesFromSource,
  MOMENT_TAGS,
  regenerateGuidance,
  TRIGGER_TAGS,
} from './db/topics.ts';
import { shortId } from './display.ts';
import { runStep } from './step.ts';

/**
 * CONTEXT-SCOPED GUIDANCE (`blvhg7kkl1q1lzgumd24`): an entry reaches a worker only when its scope
 * matches the worker's lane and moment. One entry per scope, each with words no other entry has,
 * so every assertion reads as "this brief holds exactly these".
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-guidance-scope-'));

const SUBJECT = 'mobile-app/ui';
const EVERYWHERE = 'Everywhere rule: write plain words.';
const TASK_LANE = 'Task-lane rule: commit nothing yourself.';
const VALIDATE_LANE = 'Validate-lane rule: rerun every check you are shown.';
const TRIAGE_LANE = 'Triage-lane rule: file criteria before anything else.';
const SUBJECT_ONLY = 'Subject rule: the mobile app uses the design system.';
const SUBJECT_VALIDATE = 'Subject validate rule: screenshot the mobile app screen as text.';
const ON_QUESTION = 'Question rule: on any database choice, pick SQLite.';

const ALL = [EVERYWHERE, TASK_LANE, VALIDATE_LANE, TRIAGE_LANE, SUBJECT_ONLY, SUBJECT_VALIDATE, ON_QUESTION];

let db: Surreal;

/** What a harness worker exports that the pages read: the run measures its own fixture, not the
 *  session it was started from. */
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

/** Which of the seeded rules the page's STANDING CONTEXT section briefs, in seed order. The rest
 *  of a page may list the index's tags (the triage filing catalogue) — that is not a brief. */
function holds(out: string): string[] {
  const start = out.indexOf('STANDING CONTEXT');
  if (start < 0) return [];
  const end = out.indexOf('\n\n', start);
  const section = out.slice(start, end < 0 ? undefined : end);
  return ALL.filter(text => section.includes(text));
}

beforeEach(async () => {
  for (const name of HARNESS_ENV) delete process.env[name];
  process.env.GUIDE_PROJECT_ROOT = ROOT;
  ({ db } = await createMemDb());
  await addTopicEntry(db, { tags: ['all-work'], text: EVERYWHERE });
  await addTopicEntry(db, { tags: ['lane/task'], text: TASK_LANE });
  await addTopicEntry(db, { tags: ['lane/validate'], text: VALIDATE_LANE });
  await addTopicEntry(db, { tags: ['lane/triage'], text: TRIAGE_LANE });
  await addTopicEntry(db, { tags: [SUBJECT], text: SUBJECT_ONLY });
  await addTopicEntry(db, { tags: [SUBJECT, 'lane/validate'], text: SUBJECT_VALIDATE });
  await addTopicEntry(db, { tags: ['question'], text: ON_QUESTION });
});

afterEach(async () => {
  await db.close();
  vi.restoreAllMocks();
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

describe('which guidance each brief includes', () => {
  it('a task worker gets everywhere, its lane, and its subject — no other lane, no question-moment rule', async () => {
    const task = await seedTask();
    const { code, out } = await step({ page: 'start', role: 'task', task: shortId(task.id) });
    expect(code).toBe(0);
    expect(holds(out)).toEqual([EVERYWHERE, TASK_LANE, SUBJECT_ONLY]);
  });

  it('a validator gets everywhere, its lane, its subject, and the subject rule scoped to validators', async () => {
    const task = await seedTask({ state: 'validating' });
    const { out } = await step({ page: 'start', role: 'validate', task: shortId(task.id) });
    expect(holds(out)).toEqual([EVERYWHERE, VALIDATE_LANE, SUBJECT_ONLY, SUBJECT_VALIDATE]);
  });

  it('a triage worker gets everywhere and its lane', async () => {
    await insertMessage(db, 'rename the settings screen');
    const { out } = await step({ role: 'triage' });
    expect(holds(out)).toEqual([EVERYWHERE, TRIAGE_LANE]);
  });
});

describe('guidance scoped to the question moment', () => {
  it('settles a question it answers, and the question names the entry that answered it', async () => {
    const { entry } = await addTopicEntry(db, {
      tags: ['question', 'lane/task'],
      text: 'Question task rule: never add a dependency without asking.',
    });
    const task = await seedTask({ state: 'in_progress' });

    const { code, out } = await step({
      ask: 'May I add lodash as a dependency?',
      page: 'question',
      role: 'task',
      task: shortId(task.id),
      topicId: shortId(entry.id),
    });

    expect(code).toBe(0);
    expect(out).toContain('ANSWERED FROM THE INDEX');
    const after = await findTaskByShortId(db, shortId(task.id));
    expect(after?.state).toBe('in_progress');
    const [question] = after?.questions ?? [];
    expect(question.settled).toBe('Question task rule: never add a dependency without asking.');
    expect(question.settled_by).toContain(shortId(entry.id));
  });

  it('refuses an entry scoped to another lane', async () => {
    const { entry } = await addTopicEntry(db, {
      tags: ['question', 'lane/validate'],
      text: 'Question validate rule: reject when unsure.',
    });
    const task = await seedTask({ state: 'in_progress' });

    const { code } = await step({
      ask: 'Should I reject?',
      page: 'question',
      role: 'task',
      task: shortId(task.id),
      topicId: shortId(entry.id),
    });

    expect(code).toBe(1);
    expect((await findTaskByShortId(db, shortId(task.id)))?.questions ?? []).toHaveLength(0);
  });
});

describe('scope picked on the Guidance tab', () => {
  it('is added to every entry triage files from the message, and survives a regenerate', async () => {
    const message = await captureGuidance(db, 'validators rerun every check', ['lane/validate']);
    const sid = shortId(message.id);
    const page = await step({ page: 'triage', message: sid, role: 'triage' });
    expect(page.out).toContain('"lane/validate"');

    await step({
      page: 'triage',
      message: sid,
      role: 'triage',
      acs: [],
      no_work: true,
      reason: 'standing guidance, filed to the topic index',
      rule: { tags: ['checks'], text: 'Rerun every check\nValidators rerun every check they are shown.', rule: 'Rerun every check.' },
    });
    const [filed] = await listTopicEntriesFromSource(db, message.id);
    expect(filed.tags).toEqual(expect.arrayContaining(['checks', 'lane/validate']));

    const again = await regenerateGuidance(db, message.id, 'validators rerun every check, twice');
    expect(again.guidance_scope).toEqual(['lane/validate']);
  });

  // Message 8jk03w4gd5ukhzf606km: guidance that reads like work got a task and
  // no entry, so no validator was ever told. Closing it now needs the entry, and validators get it.
  it('reaches the validator brief even when triage also files the work it reads into it', async () => {
    const REVIEW = 'Review with the code-review skill\nRun the code-review skill, its darcs commands translated to fossil.';
    const message = await captureGuidance(db, 'use the code-review skill adapted for fossil', ['lane/validate']);
    const sid = shortId(message.id);
    await step({ page: 'triage', message: sid, role: 'triage', acs: ['A fossil review skill exists'] });
    await step({ page: 'triage', message: sid, role: 'triage', ac: 1, triage: 'extract', ask: 'Build a fossil review skill', verify: 'skill file exists', summary: 'Build a fossil review skill', confirm: true });
    expect((await step({ page: 'triage', message: sid, role: 'triage', triage: 'done' })).code).not.toBe(0);
    const done = await step({ page: 'triage', message: sid, role: 'triage', triage: 'done', rule: { tags: ['code-review'], text: REVIEW, rule: 'Review with the code-review skill.' } });
    expect(done.code, done.out).toBe(0);

    const task = await seedTask({ state: 'validating', tags: ['ui'] });
    const brief = (await step({ page: 'start', role: 'validate', task: shortId(task.id) })).out;
    expect(brief.slice(brief.indexOf('STANDING CONTEXT'))).toContain('Review with the code-review skill');
  });
});

describe('placement left to the agent on the Guidance tab (kcse1tkmi1d6bj44eor1)', () => {
  /** The placement prompt alone: from its heading to the filing call. */
  const placement = (out: string) => {
    const from = out.indexOf('PLACEMENT');
    return from < 0 ? '' : out.slice(from, out.indexOf('Send every entry', from));
  };

  it('shows the filing agent a placement prompt covering every kind of placement', async () => {
    const message = await captureGuidance(db, 'commit before finishing; validators rerun checks', [], true);
    const prompt = placement((await step({ page: 'triage', message: shortId(message.id), role: 'triage' })).out);
    expect(prompt).not.toBe('');
    for (const tag of [...TRIGGER_TAGS, ...LANE_TAGS, ...MOMENT_TAGS]) expect(prompt).toContain(`"${tag}"`);
    expect(prompt).toMatch(/subject tag/i);
    expect(prompt).toMatch(/\.guide/);
  });

  it('is not shown when the user did not leave placement to the agent', async () => {
    for (const scope of [[], ['lane/validate']]) {
      const message = await captureGuidance(db, 'validators rerun every check', scope);
      expect(placement((await step({ page: 'triage', message: shortId(message.id), role: 'triage' })).out)).toBe('');
    }
  });

  it('files the scope tags the agent picked, and a regenerate keeps placement with the agent', async () => {
    const message = await captureGuidance(db, 'commit your work before finishing', [], true);
    await step({
      page: 'triage',
      message: shortId(message.id),
      role: 'triage',
      acs: [],
      no_work: true,
      reason: 'guidance filed',
      rule: { tags: ['moment/end'], text: 'Commit your work before completing\nCommit what this run changed.', rule: 'Commit first.' },
    });
    const [filed] = await listTopicEntriesFromSource(db, message.id);
    expect(filed.tags).toEqual(['moment/end']);

    const again = await regenerateGuidance(db, message.id, 'commit your work before finishing, always');
    expect(placement((await step({ page: 'triage', message: shortId(again.id), role: 'triage' })).out)).not.toBe('');
  });
});

describe('moment rules land on the moment scope (at9608tsqu7dvy6c9eo9)', () => {
  const START_RULE = 'Commit leftover work before starting\nAt start, commit what earlier runs left.';
  const END_RULE = 'Commit your work before completing\nBefore complete, commit what this run changed.';
  const triageRule = async (message: string, rule: object) =>
    step({ page: 'triage', message, role: 'triage', acs: [], no_work: true, reason: 'guidance filed', rule });

  it('the triage page tells "before starting" / "before completing" rules to take one moment tag', async () => {
    const message = await captureGuidance(db, 'commit leftovers before starting, commit your work before completing');
    const page = await step({ page: 'triage', message: shortId(message.id), role: 'triage' });
    expect(page.out).toContain('"Before starting" rule is "moment/start", "before completing" is "moment/end"');
  });

  it('refuses "moment" + "start" and files nothing; "moment/start" and "moment/end" are filed as sent', async () => {
    const message = await captureGuidance(db, 'commit leftovers before starting, commit your work before completing');
    const sid = shortId(message.id);

    const split = await triageRule(sid, [{ tags: ['moment', 'start'], text: START_RULE, rule: 'Commit first.' }]);
    expect(split.code).not.toBe(0);
    expect(split.out).toContain('"moment/start"');
    expect(split.out).toContain('"moment/end"');
    expect(await listTopicEntriesFromSource(db, message.id)).toEqual([]);

    const ended = await triageRule(sid, [{ tags: ['end'], text: END_RULE, rule: 'Commit first.' }]);
    expect(ended.code).not.toBe(0);
    expect(ended.out).toContain('scope the rule "moment/end"');

    expect(
      (
        await triageRule(sid, [
          { tags: ['moment/start'], text: START_RULE, rule: 'Commit first.' },
          { tags: ['moment/end'], text: END_RULE, rule: 'Commit first.' },
        ])
      ).code,
    ).toBe(0);
    const filed = await listTopicEntriesFromSource(db, message.id);
    expect(filed.map(e => e.tags)).toEqual([['moment/start'], ['moment/end']]);
  });

  it('the topic page refuses "moment" + "end" too', async () => {
    const page = await step({ page: 'topic', tags: ['moment', 'end'], text: END_RULE, rule: 'Commit first.' });
    expect(page.code).not.toBe(0);
    expect(page.out).toContain('"moment/start"');
    expect(page.out).toContain('"moment/end"');
    expect((await step({ page: 'topic', tag: 'end' })).out).toContain('nothing is filed under "end"');
  });
});
