import type { Surreal } from 'surrealdb';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { attachToAnswer, captureAttachments } from '../tracker/db/attachments.ts';
import { insertNote } from '../tracker/db/notes.ts';
import { appendMessageToTask, insertMessage } from '../tracker/db/messages.ts';
import { insertTask, setTaskState } from '../tracker/db/tasks.ts';
import { connectGuide, disposeGuide, getBoardData, setGuideRuntime } from './guide.ts';

/**
 * USER, 2026-10-18: _"When I ask questions and get answers, I want to be able to see my question
 * with attachments, if any"_. The board snapshot carries, beside each answer, the user's own words
 * and the files that came with them — on the Answers tab (notes) and on the Questions tab's
 * answered list.
 */

const NO_EMBED = { embedding: Array.from({ length: 384 }, () => 0) };
const PNG_1PX =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

let root: string;
let db: Surreal;
let previousEngine: string | undefined;

beforeEach(async () => {
  previousEngine = process.env.GUIDE_ENGINE;
  process.env.GUIDE_ENGINE = 'mem';
  root = mkdtempSync(join(tmpdir(), 'harness-answer-question-'));
  setGuideRuntime(root);
  db = await connectGuide();
});

afterEach(() => {
  disposeGuide();
  if (previousEngine === undefined) delete process.env.GUIDE_ENGINE;
  else process.env.GUIDE_ENGINE = previousEngine;
  rmSync(root, { force: true, recursive: true });
});

/** A task filed from one user message carrying `files`, then finished — answers outlive their work. */
async function askedTask(text: string, files: { name: string; mime: string; data: string }[]) {
  const task = await insertTask(db, { title: 'answer it', summary: 'answer it' }, NO_EMBED);
  const message = await insertMessage(db, text);
  await captureAttachments(db, message.id, files);
  await appendMessageToTask(db, task.id, message.id);
  await setTaskState(db, task.id, 'done');
  return task;
}

describe('an answer on the Answers tab carries the question it answers', () => {
  it('shows the user’s own words and files for a note on a finished task', async () => {
    const task = await askedTask('why is the sidebar blank?', [
      { name: 'sidebar.png', mime: 'image/png', data: PNG_1PX },
    ]);
    await insertNote(db, { ask: 'Why blank sidebar', answer: 'a stale bundle', task: task.id });

    const [note] = (await getBoardData()).notes;
    expect(note.messages?.map(m => m.text)).toEqual(['why is the sidebar blank?']);
    expect(note.attachments?.map(a => [a.name, a.mime])).toEqual([['sidebar.png', 'image/png']]);
  });

  it('carries the words without an empty file list when nothing was attached', async () => {
    const task = await askedTask('what does the lane do?', []);
    await insertNote(db, { ask: 'lane?', answer: 'serves tasks', task: task.id });

    const [note] = (await getBoardData()).notes;
    expect(note.messages?.map(m => m.text)).toEqual(['what does the lane do?']);
    expect(note.attachments).toBeUndefined();
  });

  it('falls back to nothing extra for a note filed on no task', async () => {
    await insertNote(db, { ask: 'loose ask', answer: 'loose answer' });

    const [note] = (await getBoardData()).notes;
    expect(note.ask).toBe('loose ask');
    expect(note.messages).toBeUndefined();
    expect(note.attachments).toBeUndefined();
  });
});

describe('an answered question on the Questions tab carries its files', () => {
  it('lists the files sent with the answer, on a finished task too', async () => {
    const task = await insertTask(db, { title: 'which layout?', summary: 'pick a layout' }, NO_EMBED);
    await db.query('UPDATE $id SET questions = [$q]', {
      id: task.id,
      q: { id: 'qfiles1', ask: 'which layout?', answer: 'this one', answered_at: new Date() },
    });
    await attachToAnswer(db, task.id, 'qfiles1', [{ name: 'layout.png', mime: 'image/png', data: PNG_1PX }]);
    await setTaskState(db, task.id, 'done');

    const [answered] = (await getBoardData()).answeredQuestions ?? [];
    expect(answered.ask).toBe('which layout?');
    expect(answered.attachments?.map(a => a.name)).toEqual(['layout.png']);
  });

  it('keeps each question’s files to itself', async () => {
    const task = await insertTask(db, { title: 'two asks', summary: 'two asks' }, NO_EMBED);
    await db.query('UPDATE $id SET questions = $qs', {
      id: task.id,
      qs: [
        { id: 'qone001', ask: 'first?', answer: 'yes', answered_at: new Date(1000) },
        { id: 'qtwo001', ask: 'second?', answer: 'no', answered_at: new Date(2000) },
      ],
    });
    await attachToAnswer(db, task.id, 'qtwo001', [{ name: 'two.log', mime: 'text/plain', data: 'bGluZQo=' }]);

    const answered = (await getBoardData()).answeredQuestions ?? [];
    const byId = new Map(answered.map(q => [q.id, q]));
    expect(byId.get('qtwo001')?.attachments?.map(a => a.name)).toEqual(['two.log']);
    expect(byId.get('qone001')?.attachments).toBeUndefined();
  });
});
