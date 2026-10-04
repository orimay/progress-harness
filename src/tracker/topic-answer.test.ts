import type { Surreal } from 'surrealdb';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskRecord } from './db/schema.ts';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { isUnresolved } from './db/schema.ts';
import { findTaskByShortId, insertTask } from './db/tasks.ts';
import { addTopicEntry, findTopicAnswer, TRIGGER_TAGS } from './db/topics.ts';
import { shortId } from './display.ts';
import { runStep } from './step.ts';

/**
 * ANSWERING A WORKER'S QUESTION OUT OF THE TOPIC INDEX (`1gc633sb3kqs3gvwici4`).
 *
 * The half of the user's ask that the store, the tagging and the injection all stop short of: "if
 * this answers the LLM's question, it goes ahead and autoanswers (maybe even before placing a
 * question, so the task worker progress is not interrupted)".
 *
 * A parked question is expensive in exactly two ways, and both are pinned here: it freezes its
 * task (the `task_questions_state` event flips it to 'questions' and clears `started_at`), and it
 * lands in front of the USER. A question the standing context already answers must cost neither —
 * so what these tests assert is never only "the page printed the rule", it is that the task is
 * STILL in_progress and that `{"page":"questions"}`, the user's queue, does not list it.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-topic-answer-'));

const UI_TAG = 'mobile-app/ui';
const UI_TEXT = 'We strive for the best UI/UX/DX/AX ever possible';
const PROSE_TAG = 'tracker/prose';
const PROSE_TEXT = 'Every word earns its place.';

/** Names the tag's whole subject (mobile, app, ui), so it clears the bar with no embedder —
 *  which is what a worker asking about the screen it was sent to build actually writes. */
const COVERED_ASK =
  'Should the mobile app settings UI ship a plain select, or the accessible listbox the design system implies?';
/** Shares nothing with either tag's subject: the index carries context, none of it about this. */
const UNCOVERED_ASK = 'Which Postgres migration tool should we adopt for the daemon store?';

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

async function seedTask(fields: Partial<TaskRecord> = {}): Promise<TaskRecord> {
  return insertTask(
    db,
    {
      title: 'restyle the mobile app settings screen',
      summary: 'the settings screen of the mobile app',
      verify: 'the screen matches the design system',
      ...fields,
    },
    { embedding: ZERO_EMBEDDING },
  );
}

/** The task as the DB holds it now — state included, which is the assertion that matters most
 *  here: a park would have flipped it to 'questions' behind the page's back. */
async function reread(task: TaskRecord): Promise<TaskRecord> {
  const row = await findTaskByShortId(db, shortId(task.id));
  if (!row) throw new Error('task vanished');
  return row;
}

beforeEach(async () => {
  process.env.GUIDE_PROJECT_ROOT = ROOT;
  ({ db } = await createMemDb());
});

afterEach(async () => {
  await db.close();
  vi.restoreAllMocks();
});

describe('a question the carried topic already answers', () => {
  it('answers it from the entry instead of parking it, and hands the worker the words verbatim', async () => {
    await addTopicEntry(db, { tags: [UI_TAG], text: UI_TEXT });
    const task = await seedTask({ tags: [UI_TAG], state: 'in_progress' });
    const sid = shortId(task.id);

    const { code, out } = await step({
      ask: COVERED_ASK,
      page: 'question',
      role: 'task',
      summary: 'plain select or accessible listbox',
      task: sid,
      verify: 'the picker is decided',
    });

    expect(code).toBe(0);
    expect(out).toContain('ANSWERED FROM THE INDEX');
    expect(out).toContain(UI_TEXT);
    expect(out).toContain(UI_TAG);
  });

  it('leaves the task in_progress — the worker is not interrupted and keeps its lane', async () => {
    await addTopicEntry(db, { tags: [UI_TAG], text: UI_TEXT });
    const task = await seedTask({ tags: [UI_TAG], state: 'in_progress' });

    await step({ ask: COVERED_ASK, page: 'question', role: 'task', task: shortId(task.id) });

    const after = await reread(task);
    expect(after.state).toBe('in_progress');
    expect((after.questions ?? []).filter(isUnresolved)).toHaveLength(0);
  });

  it('never surfaces it to the user — the tracker-wide question queue stays empty', async () => {
    await addTopicEntry(db, { tags: [UI_TAG], text: UI_TEXT });
    const task = await seedTask({ tags: [UI_TAG], state: 'in_progress' });

    await step({ ask: COVERED_ASK, page: 'question', role: 'task', task: shortId(task.id) });

    const { out } = await step({ page: 'questions' });
    expect(out).toContain('nothing is parked');
    expect(out).not.toContain(COVERED_ASK);
  });

  it('records the answer on the task as a settlement, naming the entry that determined it', async () => {
    const { entry } = await addTopicEntry(db, { tags: [UI_TAG], text: UI_TEXT });
    const task = await seedTask({ tags: [UI_TAG], state: 'in_progress' });

    await step({ ask: COVERED_ASK, page: 'question', role: 'task', task: shortId(task.id) });

    const [question] = (await reread(task)).questions ?? [];
    expect(question.ask).toBe(COVERED_ASK);
    // VERBATIM: the settlement holds the index's own words, not a paraphrase of them.
    expect(question.settled).toBe(UI_TEXT);
    expect(question.settled_by).toContain(shortId(entry.id));
    expect(question.settled_by).toContain(UI_TAG);
    // Never the user's words — `answer` stays empty so a later real answer can override in place.
    expect(question.answer).toBeUndefined();
  });

  it('answers out of the closest carried topic, not whichever one comes first', async () => {
    await addTopicEntry(db, { tags: [PROSE_TAG], text: PROSE_TEXT });
    await addTopicEntry(db, { tags: [UI_TAG], text: UI_TEXT });
    const task = await seedTask({ tags: [PROSE_TAG, UI_TAG], state: 'in_progress' });

    await step({ ask: COVERED_ASK, page: 'question', role: 'task', task: shortId(task.id) });

    const [question] = (await reread(task)).questions ?? [];
    expect(question.settled).toBe(UI_TEXT);
  });
});

describe('before the question is asked at all', () => {
  it('shows the carried context while the worker is still composing the ask', async () => {
    await addTopicEntry(db, { tags: [UI_TAG], text: UI_TEXT });
    const task = await seedTask({ tags: [UI_TAG], state: 'in_progress' });

    // The form a worker lands on when it sends `question` before it has written the ask.
    const { out } = await step({ page: 'question', task: shortId(task.id) });
    expect(out).toContain(UI_TEXT);
    expect(out).toContain('read against your ask before user is');
  });

  it('says nothing extra on a task the index carries nothing for', async () => {
    await addTopicEntry(db, { tags: [UI_TAG], text: UI_TEXT });
    const task = await seedTask({ state: 'in_progress', tags: ['triage/done'] });

    const { out } = await step({ page: 'question', task: shortId(task.id) });
    expect(out).not.toContain(UI_TEXT);
    expect(out).not.toContain('standing context');
  });
});

describe('a question the index does not cover', () => {
  it('refuses the park and puts the carried context in front of the worker first', async () => {
    await addTopicEntry(db, { tags: [UI_TAG], text: UI_TEXT });
    const task = await seedTask({ tags: [UI_TAG], state: 'in_progress' });

    const { code, out } = await step({
      ask: UNCOVERED_ASK,
      page: 'question',
      role: 'task',
      task: shortId(task.id),
    });

    expect(code).toBe(0);
    expect(out).toContain('NOT parked');
    expect(out).toContain(UI_TEXT);
    expect(out).toContain('"escalate":true');
    // Nothing written: the task is untouched, so neither branch can strand it.
    const after = await reread(task);
    expect(after.state).toBe('in_progress');
    expect(after.questions ?? []).toHaveLength(0);
  });

  it('lets the worker answer from an entry it names itself, still without the user', async () => {
    const { entry } = await addTopicEntry(db, { tags: [UI_TAG], text: UI_TEXT });
    const task = await seedTask({ tags: [UI_TAG], state: 'in_progress' });

    const { out } = await step({
      ask: UNCOVERED_ASK,
      page: 'question',
      role: 'task',
      task: shortId(task.id),
      topicId: shortId(entry.id),
    });

    expect(out).toContain('ANSWERED FROM THE INDEX');
    const after = await reread(task);
    expect(after.state).toBe('in_progress');
    expect((after.questions ?? [])[0].settled).toBe(UI_TEXT);
  });

  it('refuses an entry filed under a subject the task does not carry', async () => {
    const { entry } = await addTopicEntry(db, { tags: [PROSE_TAG], text: PROSE_TEXT });
    await addTopicEntry(db, { tags: [UI_TAG], text: UI_TEXT });
    const task = await seedTask({ tags: [UI_TAG], state: 'in_progress' });

    const { code, out } = await step({
      ask: UNCOVERED_ASK,
      page: 'question',
      role: 'task',
      task: shortId(task.id),
      topicId: shortId(entry.id),
    });

    expect(code).toBe(1);
    expect(out).toContain('does not carry');
    expect((await reread(task)).questions ?? []).toHaveLength(0);
  });

  it('parks it for the user once the worker says the context does not answer it', async () => {
    await addTopicEntry(db, { tags: [UI_TAG], text: UI_TEXT });
    const task = await seedTask({ tags: [UI_TAG], state: 'in_progress' });
    const sid = shortId(task.id);

    const { out } = await step({
      ask: UNCOVERED_ASK,
      escalate: true,
      page: 'question',
      role: 'task',
      summary: 'which migration tool',
      task: sid,
      verify: 'the tool is chosen',
    });

    expect(out).toContain('parked');
    expect((await reread(task)).state).toBe('questions');
    const queue = await step({ page: 'questions' });
    expect(queue.out).toContain(UNCOVERED_ASK);
  });
});

describe('the tasks the index has nothing for', () => {
  it('parks exactly as before when the task carries no indexed tag', async () => {
    await addTopicEntry(db, { tags: [UI_TAG], text: UI_TEXT });
    const task = await seedTask({ state: 'in_progress', tags: ['triage/done'] });

    const { out } = await step({
      ask: COVERED_ASK,
      page: 'question',
      role: 'task',
      task: shortId(task.id),
    });

    expect(out).toContain('parked');
    expect(out).not.toContain('ANSWERED FROM THE INDEX');
    expect((await reread(task)).state).toBe('questions');
  });
});

describe('an entry under the `question` trigger tag', () => {
  const QUESTION_TEXT = 'We strive for the best UI/UX/DX/AX possible';

  it('is offered on a question from a task that does not carry the tag', async () => {
    await addTopicEntry(db, { tags: ['question'], text: QUESTION_TEXT });
    const task = await seedTask({ state: 'in_progress', tags: ['triage/done'] });

    const { out } = await step({
      ask: UNCOVERED_ASK,
      page: 'question',
      role: 'task',
      task: shortId(task.id),
    });

    expect(out).toContain('NOT parked');
    expect(out).toContain(QUESTION_TEXT);
    expect((await reread(task)).state).toBe('in_progress');
  });

  it('settles the question when the worker answers from it, and the task keeps its lane', async () => {
    const { entry } = await addTopicEntry(db, { tags: ['question'], text: QUESTION_TEXT });
    const task = await seedTask({ state: 'in_progress' });

    const { code, out } = await step({
      ask: UNCOVERED_ASK,
      page: 'question',
      role: 'task',
      task: shortId(task.id),
      topicId: shortId(entry.id),
    });

    expect(code).toBe(0);
    expect(out).toContain('ANSWERED FROM THE INDEX');
    const after = await reread(task);
    expect(after.state).toBe('in_progress');
    const [question] = after.questions ?? [];
    expect(question.settled).toBe(QUESTION_TEXT);
    expect(question.settled_by).toContain('question');
  });

  it('is not auto-settled just because the ask says "question"', async () => {
    await addTopicEntry(db, { tags: ['question'], text: QUESTION_TEXT });
    expect(
      await findTopicAnswer(db, ['question'], 'One question: which migration tool?', {
        semantic: false,
      }),
    ).toBeUndefined();
  });

  it('is named in the topic help', async () => {
    const { out } = await step({ help: 'topic' });
    for (const tag of TRIGGER_TAGS) expect(out).toContain(`"${tag}"`);
    expect(out).toContain('TRIGGER TAGS');
  });
});

describe('findTopicAnswer', () => {
  it('reads only the tags the task carries, never the rest of the index', async () => {
    await addTopicEntry(db, { tags: [UI_TAG], text: UI_TEXT });

    expect(await findTopicAnswer(db, [PROSE_TAG], COVERED_ASK)).toBeUndefined();
    expect((await findTopicAnswer(db, [UI_TAG], COVERED_ASK))?.entry.text).toBe(UI_TEXT);
  });

  it('returns nothing rather than a weak match when no entry clears the bar', async () => {
    await addTopicEntry(db, { tags: [UI_TAG], text: UI_TEXT });

    expect(await findTopicAnswer(db, [UI_TAG], UNCOVERED_ASK)).toBeUndefined();
  });

  it('scores against the ASK, not the task — a task can carry a subject its question is not about', async () => {
    await addTopicEntry(db, { tags: [PROSE_TAG], text: PROSE_TEXT });

    // The task is about the mobile app UI; this question is about prose, and the prose topic
    // is the one that answers it.
    const found = await findTopicAnswer(db, [PROSE_TAG], 'Is this tracker prose too long?');
    expect(found?.entry.text).toBe(PROSE_TEXT);
  });

  it('never settles from a one-word tag the ask merely mentions (task 9ptvq7 lost 2 of 4 questions so)', async () => {
    await addTopicEntry(db, {
      tags: ['tracker'],
      text: 'Size token-waste work by its measured share before building it',
    });

    // Every question in this repo names `tracker`, here only inside a file path.
    const ask =
      'Should standing context print each entry in full (src/tracker/step.ts:13041-13053), or titles only?';
    expect(await findTopicAnswer(db, ['tracker'], ask, { semantic: false })).toBeUndefined();
  });

  it('keeps four parallel parks on one task as four open questions', async () => {
    await addTopicEntry(db, {
      tags: ['tracker'],
      text: 'Size token-waste work by its measured share before building it',
    });
    const task = await seedTask({ tags: ['tracker'], state: 'in_progress' });
    const asks = [
      'Skills ruling and measurement in the tracker (src/extension/agent-runtime.ts:965-984)?',
      'Context caps 100K soft / 160K hard for tracker workers (src/extension/context-cap.ts:22-26)?',
      'MCP asks follow the account order (src/extension/mcp-hub.ts:5) — keep it in the tracker?',
      'Standing context prints each entry in full (src/tracker/step.ts:13041-13053) — keep it?',
    ];

    await Promise.all(
      asks.map(ask =>
        step({ ask, escalate: true, page: 'question', role: 'task', task: shortId(task.id) }),
      ),
    );

    const open = ((await reread(task)).questions ?? []).filter(isUnresolved);
    expect(open.map(q => q.ask).sort()).toEqual([...asks].sort());
    const { out } = await step({ page: 'questions' });
    for (const ask of asks) expect(out).toContain(ask.slice(0, 40));
  });
});
