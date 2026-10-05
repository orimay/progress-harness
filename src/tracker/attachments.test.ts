import type { Surreal } from 'surrealdb';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MessageRecord, TaskRecord } from './db/schema.ts';
import { ArgvKind } from './argv.ts';
import {
  attachmentListing,
  attachmentsForMessage,
  attachmentsForTask,
  answerWords,
  attachToAnswer,
  attachToTask,
  captureAttachments,
  contextWords,
  describeAttachment,
  insertAttachment,
} from './db/attachments.ts';
import { readBoard } from './db/board-read.ts';
import { createMemDb } from './db/engine.ts';
import { insertMessage } from './db/messages.ts';
import { insertTask } from './db/tasks.ts';
import { shortId } from './display.ts';
import { runStep } from './step.ts';

/**
 * ATTACHMENTS: an image pasted into the board's capture box travels to the tracker and is stored
 * IN THE DATABASE (user ruling `q9ia45k` on task `pq48wvnxk2it1h64f4v0`), then LISTED to whoever
 * reads the task — agent or user — with the description an earlier reader recorded, so the bytes
 * are re-opened only when that description is not enough.
 *
 * What is tested here is the `show` render, because this tree's `step.ts` is the one the extension host executes in-process.
 */

const ZERO_EMBEDDING = new Array<number>(384).fill(0);
const ROOT = mkdtempSync(join(tmpdir(), 'harness-attachments-root-'));

/** A one-pixel PNG — small, but a REAL image, so decoding what came back is a real check. */
const PNG_1PX =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

let db: Surreal;

beforeEach(async () => {
  process.env.GUIDE_PROJECT_ROOT = ROOT;
  ({ db } = await createMemDb());
});

afterEach(async () => {
  vi.restoreAllMocks();
  await db.close();
});

/** Run one step and return its exit code plus every line printed to stdout. */
async function step(payload: unknown): Promise<{ code: number; out: string[] }> {
  const out: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(a => String(a)).join(' '));
  });
  const code = await runStep(db, JSON.stringify(payload), ArgvKind.requests);
  log.mockRestore();
  return { code, out };
}

/** A task carrying a message that carries a pasted screenshot — the whole capture shape. */
async function seedTaskWithImage(): Promise<{
  task: TaskRecord;
  message: MessageRecord;
  attachmentSid: string;
}> {
  const message = await insertMessage(db, 'make it look like this');
  const [stored] = await captureAttachments(db, message.id, [
    { name: 'clipboard.png', mime: 'image/png', data: PNG_1PX },
  ]);
  const task = await insertTask(
    db,
    { title: 'make it look like this', summary: 'match the pasted screenshot' },
    { embedding: ZERO_EMBEDDING },
  );
  await db.query('UPDATE $id SET messages = [$message]', { id: task.id, message: message.id });
  return { task, message, attachmentSid: shortId(stored.id) };
}

describe('attachment storage (the bytes live in the database)', () => {
  it('round-trips the image bytes unchanged', async () => {
    const row = await insertAttachment(db, {
      name: 'clipboard.png',
      mime: 'image/png',
      data: PNG_1PX,
    });
    expect(row.size).toBe(Buffer.from(PNG_1PX, 'base64').length);
    const [read] = await db.query<[{ data: string }[]]>('SELECT * FROM $id', { id: row.id });
    expect(read[0].data).toBe(PNG_1PX);
  });

  it('reaches a task through the message the image arrived with', async () => {
    const { task, message, attachmentSid } = await seedTaskWithImage();
    const [msgRows] = await db.query<[MessageRecord[]]>('SELECT * FROM $id', { id: message.id });
    expect((await attachmentsForMessage(db, msgRows[0])).map(r => shortId(r.id))).toEqual([
      attachmentSid,
    ]);
    const [taskRows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id: task.id });
    expect((await attachmentsForTask(db, taskRows[0])).map(r => shortId(r.id))).toEqual([
      attachmentSid,
    ]);
  });
});

describe('the show page tells a reader what came with the ask', () => {
  it('lists the attachment, with the way to open it', async () => {
    const { task, attachmentSid } = await seedTaskWithImage();
    const shown = await step({ page: 'show', task: shortId(task.id) });
    expect(shown.code).toBe(0);
    const text = shown.out.join('\n');
    expect(text).toContain(`att:${attachmentSid}`);
    expect(text).toContain('clipboard.png');
    expect(text).toContain(`attachment open ${attachmentSid} --out`);
    expect(text).toContain('not described yet');
  });

  it('hands over the DESCRIPTION once one is recorded, instead of the prompt to record one', async () => {
    const { task, attachmentSid } = await seedTaskWithImage();
    await describeAttachment(
      db,
      attachmentSid,
      'A dark board with three columns; middle is empty.',
    );
    const text = (await step({ page: 'show', task: shortId(task.id) })).out.join('\n');
    expect(text).toContain('A dark board with three columns; middle is empty.');
    expect(text).not.toContain('not described yet');
  });

  it('lists a file the user attached to their ANSWER, which made no message', async () => {
    const task = await insertTask(
      db,
      { title: 'which layout?', summary: 'pick a layout' },
      { embedding: ZERO_EMBEDDING },
    );
    await db.query('UPDATE $id SET questions = [$q]', {
      id: task.id,
      q: { id: 'qatt001', ask: 'which layout?', answer: 'this one', answered_at: new Date() },
    });
    const [stored] = await attachToAnswer(db, task.id, 'qatt001', [
      { name: 'answer.png', mime: 'image/png', data: PNG_1PX },
    ]);
    const [rows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id: task.id });
    expect(rows[0].questions?.[0].attachments?.map(r => r.toString())).toEqual([
      stored.id.toString(),
    ]);
    expect((await attachmentsForTask(db, rows[0])).map(r => shortId(r.id))).toEqual([
      shortId(stored.id),
    ]);
    const text = (await step({ page: 'show', task: shortId(task.id) })).out.join('\n');
    expect(text).toContain(`att:${shortId(stored.id)}`);
    expect(text).toContain('answer.png');
  });

  /**
   * USER, 2026-10-05: _"can't send message (answer question) with only files attached, text is
   * required"_. Replays the host's `parkAnswer`: the `answer` page with `answerWords`, then
   * `attachToAnswer`.
   */
  describe('an answer of files alone', () => {
    const files = [{ name: 'layout.png', mime: 'image/png', data: PNG_1PX }];
    const parked = async () => {
      const task = await insertTask(
        db,
        { title: 'which layout?', summary: 'pick a layout' },
        { embedding: ZERO_EMBEDDING },
      );
      await step({
        page: 'question',
        task: shortId(task.id),
        ask: 'which layout?',
        verify: 'the user picked one',
        summary: 'which layout',
      });
      const [rows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id: task.id });
      return { task, questionId: rows[0].questions?.[0].id ?? '' };
    };
    const answer = async (task: TaskRecord, questionId: string, text: string, sent: typeof files) => {
      await step({ page: 'answer', task: shortId(task.id), question: questionId, answer: answerWords(text, sent) });
      const [rows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id: task.id });
      return rows[0];
    };

    it('answers the question and stores the files on it, listed by the CLI and the board', async () => {
      const { task, questionId } = await parked();
      const row = await answer(task, questionId, '  ', files);
      expect(row.questions?.[0].answer).toBe('Answered with attached file(s): layout.png');
      const [stored] = await attachToAnswer(db, task.id, questionId, files);

      const [after] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id: task.id });
      // `guide attachment list <task>` prints `attachmentListing(attachmentsForTask(...))`.
      const listing = attachmentListing(await attachmentsForTask(db, after[0]));
      expect(listing).toContain(`att:${shortId(stored.id)}`);
      expect(listing).toContain('layout.png');
      const board = (await readBoard(db)).attachments.get(task.id.toString());
      expect(board?.map(r => shortId(r.id))).toEqual([shortId(stored.id)]);
    });

    it('still records nothing when there are neither words nor files', async () => {
      const { task, questionId } = await parked();
      expect(answerWords('  ', [])).toBe('');
      const row = await answer(task, questionId, '  ', []);
      expect(row.questions?.[0].answer).toBeUndefined();
    });
  });

  /**
   * USER, 2026-10-05: _"can't add files to context"_. Replays the host's `addTaskContext`:
   * `attachToTask`, then the `enrich` note with `contextWords`.
   */
  describe('files on a context note', () => {
    it('hang on the task, listed by the CLI, the board and the show page', async () => {
      const task = await insertTask(
        db,
        { title: 'fix the crash', summary: 'fix the crash' },
        { embedding: ZERO_EMBEDDING },
      );
      const [stored] = await attachToTask(db, task.id, [{ name: 'run.log', mime: 'text/plain', data: 'bGluZQo=' }]);
      const [rows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id: task.id });
      expect(rows[0].attachments?.map(r => r.toString())).toEqual([stored.id.toString()]);
      expect(attachmentListing(await attachmentsForTask(db, rows[0]))).toContain(`att:${shortId(stored.id)}`);
      const board = (await readBoard(db)).attachments.get(task.id.toString());
      expect(board?.map(r => shortId(r.id))).toEqual([shortId(stored.id)]);
      const text = (await step({ page: 'show', task: shortId(task.id) })).out.join('\n');
      expect(text).toContain(`att:${shortId(stored.id)}`);
      expect(text).toContain('run.log');
    });

    it('are named in the note words by handle, with or without words of the user', async () => {
      const task = await insertTask(db, { title: 't', summary: 't' }, { embedding: ZERO_EMBEDDING });
      const [stored] = await attachToTask(db, task.id, [{ name: 'run.log', mime: 'text/plain', data: 'bGluZQo=' }]);
      const handle = `att:${shortId(stored.id)} run.log`;
      expect(contextWords(' see the log ', [stored])).toBe(`see the log\n\nAttached file(s): ${handle}`);
      expect(contextWords('  ', [stored])).toBe(`Attached file(s): ${handle}`);
      expect(contextWords(' words ', [])).toBe('words');
    });
  });

  it('refuses to attach to a question the task does not have', async () => {
    const task = await insertTask(
      db,
      { title: 'no questions here', summary: 'none' },
      { embedding: ZERO_EMBEDDING },
    );
    await expect(
      attachToAnswer(db, task.id, 'qnope01', [
        { name: 'answer.png', mime: 'image/png', data: PNG_1PX },
      ]),
    ).rejects.toThrow('no question qnope01');
  });

  it('says nothing at all about attachments on a task that has none', async () => {
    const task = await insertTask(
      db,
      { title: 'a task with no pictures', summary: 'no pictures' },
      { embedding: ZERO_EMBEDDING },
    );
    const text = (await step({ page: 'show', task: shortId(task.id) })).out.join('\n');
    expect(text).not.toContain('Attachments');
    expect(attachmentListing([])).toBe('');
  });
});

describe('the triage page tells the FIRST reader what came with the ask', () => {
  it('lists the pasted image on the message it is triaging', async () => {
    const message = await insertMessage(db, 'make it look like this');
    const [stored] = await captureAttachments(db, message.id, [
      { name: 'clipboard-1.png', mime: 'image/png', data: PNG_1PX },
    ]);
    const sid = shortId(stored.id);
    const triaged = await step({ page: 'triage', message: shortId(message.id), role: 'triage' });
    expect(triaged.code).toBe(0);
    const text = triaged.out.join('\n');
    // Triage writes the task and its ACs from this message: without the listing it reads the words
    // alone and the picture never reaches the task it becomes.
    expect(text).toContain(`att:${sid}`);
    expect(text).toContain('clipboard-1.png');
    expect(text).toContain(`attachment open ${sid} --out`);
  });

  it('hands a DESCRIBED image over as its description and forbids opening it', async () => {
    const message = await insertMessage(db, 'make it look like this');
    const [stored] = await captureAttachments(db, message.id, [
      { name: 'clipboard-1.png', mime: 'image/png', data: PNG_1PX },
    ]);
    const sid = shortId(stored.id);
    await describeAttachment(db, sid, 'Board list, 3 open tasks; finding sits below a plain task.');
    const text = (
      await step({ page: 'triage', message: shortId(message.id), role: 'triage' })
    ).out.join('\n');
    expect(text).toContain('Board list, 3 open tasks; finding sits below a plain task.');
    expect(text).toContain('do NOT open or Read file');
    expect(text).not.toContain(`attachment open ${sid} --out`);
  });

  it('says nothing about attachments when the message came with none', async () => {
    const message = await insertMessage(db, 'just words, no picture');
    const text = (
      await step({ page: 'triage', message: shortId(message.id), role: 'triage' })
    ).out.join('\n');
    expect(text).toContain('just words, no picture');
    expect(text).not.toContain('Attachments');
  });
});
