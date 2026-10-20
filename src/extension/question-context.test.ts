import type { Surreal } from 'surrealdb';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { captureAttachments } from '../tracker/db/attachments.ts';
import { appendMessageToTask, insertMessage } from '../tracker/db/messages.ts';
import { insertTask, setTaskState } from '../tracker/db/tasks.ts';
import { connectGuide, disposeGuide, getBoardData, setGuideRuntime } from './guide.ts';

/**
 * USER, 2026-10-20: _"<project> has one open question. But I can not recover the context
 * where I asked it. Maybe there was a task, maybe an attachment."_ An open question's task carries
 * the message and files it was filed from, and a file deleted since is still named by id.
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
  root = mkdtempSync(join(tmpdir(), 'harness-question-context-'));
  setGuideRuntime(root);
  db = await connectGuide();
});

afterEach(() => {
  disposeGuide();
  if (previousEngine === undefined) delete process.env.GUIDE_ENGINE;
  else process.env.GUIDE_ENGINE = previousEngine;
  rmSync(root, { force: true, recursive: true });
});

/** A task filed from one message with `files`, parked on one open question. */
async function parkedTask(files: { name: string; mime: string; data: string }[]) {
  const task = await insertTask(db, { title: 'pick a layout', summary: 'pick a layout' }, NO_EMBED);
  const message = await insertMessage(db, 'the sidebar looks wrong, see screenshot');
  const refs = await captureAttachments(db, message.id, files);
  await appendMessageToTask(db, task.id, message.id);
  await db.query('UPDATE $id SET questions = [$q]', {
    id: task.id,
    q: { id: 'qctx001', ask: 'which layout?', asked_at: new Date() },
  });
  await setTaskState(db, task.id, 'questions');
  return { task, refs };
}

describe('an open question’s context', () => {
  it('rides on its task: the message it came from and the file sent with it', async () => {
    await parkedTask([{ name: 'sidebar.png', mime: 'image/png', data: PNG_1PX }]);

    const board = await getBoardData();
    const [question] = board.questions;
    const owner = board.tasks.find(t => t.id === question.taskId);
    expect(owner?.id).toBe(question.taskId);
    expect(owner?.messages?.map(m => m.text)).toEqual(['the sidebar looks wrong, see screenshot']);
    expect(owner?.attachments?.map(a => a.name)).toEqual(['sidebar.png']);
    expect(question.missingAttachments).toBeUndefined();
  });

  it('names a file deleted since by its id, instead of dropping it', async () => {
    const { refs } = await parkedTask([
      { name: 'kept.png', mime: 'image/png', data: PNG_1PX },
      { name: 'gone.png', mime: 'image/png', data: PNG_1PX },
    ]);
    const gone = refs[1].id;
    await db.query('DELETE $id', { id: gone });

    const board = await getBoardData();
    const [question] = board.questions;
    expect(board.tasks.find(t => t.id === question.taskId)?.attachments?.map(a => a.name)).toEqual(['kept.png']);
    expect(question.missingAttachments).toHaveLength(1);
    expect(gone.toString()).toContain(question.missingAttachments?.[0] ?? '<none>');
  });
});
