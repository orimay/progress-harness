import type { Surreal } from 'surrealdb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskRecord } from './db/schema.ts';
import { ArgvKind } from './argv.ts';
import { createMemDb } from './db/engine.ts';
import { findQuestionById, insertTask } from './db/tasks.ts';
import { shortId } from './display.ts';
import { runStep } from './step.ts';

/**
 * QUESTION -> TASK NAVIGATION, WHICH ONLY EVER RAN THE OTHER WAY.
 *
 * Questions are embedded ON a task, so every route into one used to require the task first:
 * `questionsBlock` renders a task you already named, and all five `question` verbs plus `answer`
 * take `task` AND `question`. Nothing enumerated them tracker-wide — `counts` reported a number
 * and stopped — so holding just a question id (the user quoting one back, an orchestrator that
 * logged one) was a dead end, and the only global read was a raw HTTP /sql query against the
 * daemon.
 *
 * The three things these specs hold down, one per acceptance criterion of `rjs3f1jm56569dnblghj`:
 *   1. the listing names every unresolved question AND its owning task's short-id and title;
 *   2. a question id ALONE resolves to that task, with the FULL ask printed (not the clamped
 *      preview the list shows — a reader reaching this form wants the whole thing);
 *   3. the payload each entry prints is ready to SEND, asserted by feeding the printed line
 *      straight back into `runStep` rather than by matching its text — the same round-trip
 *      standard `step.test.ts` holds `pageExample` to, and the only kind of assertion that fails
 *      when a field is renamed out from under the printed JSON.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);

async function step(db: Surreal, payload: unknown): Promise<{ code: number; out: string }> {
  const lines: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    lines.push(args.map(a => String(a)).join(' '));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, out: lines.join('\n') };
}

async function seedTask(db: Surreal, title: string): Promise<TaskRecord> {
  return insertTask(
    db,
    { title, summary: title, verify: 'the row says so' },
    { embedding: ZERO_EMBEDDING },
  );
}

/** Park a question the way a worker does, and hand back the id every surface addresses it by. */
async function park(db: Surreal, task: TaskRecord, ask: string, verify: string): Promise<string> {
  await step(db, { page: 'question', task: shortId(task.id), ask, verify, summary: 'decide' });
  const [rows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id: task.id });
  const questions = rows?.[0]?.questions ?? [];
  const parked = questions[questions.length - 1];
  if (!parked) throw new Error(`question was not parked on ${shortId(task.id)}`);
  return parked.id;
}

/** The JSON object printed after a `<label>:` on one of the listing's lines — what a caller
 *  copy-pastes. Parsed, never string-matched, so a spec asserting it is asserting the real
 *  payload. */
function payloadAfter(out: string, label: string): Record<string, unknown> {
  const line = out.split('\n').find(l => l.trim().startsWith(`${label}:`));
  if (!line) throw new Error(`no "${label}:" line in output:\n${out}`);
  const json = line.slice(line.indexOf('{'));
  return JSON.parse(json) as Record<string, unknown>;
}

describe('questions page', () => {
  let db: Surreal;

  beforeEach(async () => {
    ({ db } = await createMemDb());
  });
  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
  });

  it('lists every unresolved question with its owning task short-id and title', async () => {
    const alpha = await seedTask(db, 'Rework the schedule editor');
    const beta = await seedTask(db, 'Second-account support');
    const qAlpha = await park(db, alpha, 'Roll forward or back?', 'the user picks one');
    const qBeta = await park(db, beta, 'Which folder did you use?', 'the user names it');

    const { code, out } = await step(db, { page: 'questions' });

    expect(code).toBe(0);
    expect(out).toContain('STEP {"page":"questions"}');
    expect(out).toContain('2 unresolved question(s) across the tracker');
    for (const [qid, task] of [
      [qAlpha, alpha],
      [qBeta, beta],
    ] as const) {
      // id, owning task's short-id and its TITLE, all on one line — the three things AC 1 names.
      const line = out.split('\n').find(l => l.includes(qid));
      expect(line, `no line for ${qid}`).toBeDefined();
      expect(line).toContain(shortId(task.id));
      expect(line).toContain(task.title);
    }
  });

  it('leaves out questions that are already answered or settled', async () => {
    const task = await seedTask(db, 'Two windows, one worker');
    const answered = await park(db, task, 'Ship it?', 'the user says');
    const settled = await park(db, task, 'Does the index exist?', 'the schema says');
    const open = await park(db, task, 'Which of the three?', 'the user picks');
    await step(db, { page: 'answer', task: shortId(task.id), question: answered, answer: 'yes' });
    await step(db, {
      page: 'question',
      task: shortId(task.id),
      question: settled,
      settled: 'it does',
      evidence: 'db/schema.ts defines it',
    });

    const { out } = await step(db, { page: 'questions' });

    expect(out).toContain('1 unresolved question(s)');
    expect(out).toContain(open);
    expect(out).not.toContain(answered);
    expect(out).not.toContain(settled);
  });

  it('says so plainly when nothing is parked', async () => {
    await seedTask(db, 'A task nobody has a question about');
    const { code, out } = await step(db, { page: 'questions' });
    expect(code).toBe(0);
    expect(out).toContain('nothing is parked');
  });

  it('resolves a question id ALONE to its owning task and prints the FULL ask', async () => {
    const task = await seedTask(db, 'Two windows can put two workers on one task');
    // Longer than the listing's clamp on purpose: the read form must not truncate it.
    const ask =
      'When two editor windows are open on the same project folder they can both put a worker ' +
      'on the same task, and the two then edit the same files and commit over each other. There ' +
      'are three ways to close it and they are not equivalent, so this needs a decision.';
    const qid = await park(db, task, ask, 'the user picks one of the three');

    // Nothing in this payload names the task — that is the whole point of AC 2.
    const { code, out } = await step(db, { page: 'questions', question: qid });

    expect(code).toBe(0);
    expect(out).toContain(shortId(task.id));
    expect(out).toContain(task.title);
    expect(out).toContain(`ask: ${ask}`);
    expect(out).toContain('the user picks one of the three');
    expect(out).toContain('status: OPEN');
  });

  it('reads an ANSWERED question back by id, and never as the user`s words when it was settled', async () => {
    const task = await seedTask(db, 'Schema question');
    const answered = await park(db, task, 'Ship it?', 'the user says');
    const settled = await park(db, task, 'Does the index exist?', 'the schema says');
    await step(db, {
      page: 'answer',
      task: shortId(task.id),
      question: answered,
      answer: 'yes, ship it',
    });
    await step(db, {
      page: 'question',
      task: shortId(task.id),
      question: settled,
      settled: 'it does',
      evidence: 'db/schema.ts defines it',
    });

    const read = await step(db, { page: 'questions', question: answered });
    expect(read.code).toBe(0);
    expect(read.out).toContain('answered by the user: yes, ship it');

    const readSettled = await step(db, { page: 'questions', question: settled });
    expect(readSettled.code).toBe(0);
    expect(readSettled.out).toContain("settled on evidence (NOT the user's words): it does");
    expect(readSettled.out).toContain('determined by: db/schema.ts defines it');
  });

  it('refuses an id nothing carries, and names the open ids instead', async () => {
    const task = await seedTask(db, 'Real task');
    const qid = await park(db, task, 'Real question?', 'the user says');

    const { code, out } = await step(db, { page: 'questions', question: 'qnope99' });

    expect(code).toBe(1);
    expect(out).toContain('no question "qnope99" exists on any task');
    expect(out).toContain(qid);
  });

  it('prints payloads that are ready to SEND: the printed read + answer JSON round-trip', async () => {
    const task = await seedTask(db, 'Round trip');
    const qid = await park(db, task, 'Which one?', 'the user picks');

    const list = await step(db, { page: 'questions' });
    const readPayload = payloadAfter(list.out, 'read');
    const answerPayload = payloadAfter(list.out, 'answer');

    // Sent back verbatim, the read payload lands on the owning task — no hand-editing, AC 3.
    const read = await step(db, readPayload);
    expect(read.code).toBe(0);
    expect(read.out).toContain(shortId(task.id));
    expect(read.out).toContain('ask: Which one?');

    // The answer payload is the same shape with the user's words dropped into the one placeholder.
    const answered = await step(db, { ...answerPayload, answer: 'the second one' });
    expect(answered.code).toBe(0);
    expect(answered.out).toContain(`✓ answer recorded on ${shortId(task.id)} ${qid}`);

    // And the task-side payload the read form prints goes to the owning task.
    const goTo = payloadAfter(read.out, 'Go to the task');
    expect(goTo).toStrictEqual({ page: 'show', task: shortId(task.id) });
  });
});

describe('findQuestionById', () => {
  let db: Surreal;

  beforeEach(async () => {
    ({ db } = await createMemDb());
  });
  afterEach(async () => {
    await db.close();
    vi.restoreAllMocks();
  });

  it('finds the owning task of a question in ANY state, and null for an unknown id', async () => {
    const task = await seedTask(db, 'Owner');
    const qid = await park(db, task, 'Which one?', 'the user picks');

    const found = await findQuestionById(db, qid);
    expect(found?.task.id.toString()).toBe(task.id.toString());
    expect(found?.question.ask).toBe('Which one?');

    // Answering does not take the question off this lookup — reading a resolution back by id is
    // exactly as legitimate as finding an open one, and the task leaves `state = 'questions'`.
    await step(db, { page: 'answer', task: shortId(task.id), question: qid, answer: 'the first' });
    expect((await findQuestionById(db, qid))?.question.answer).toBe('the first');

    expect(await findQuestionById(db, 'qnope99')).toBeNull();
    expect(await findQuestionById(db, '  ')).toBeNull();
  });
});
