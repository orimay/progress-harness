import type { Surreal } from 'surrealdb';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MessageRecord, TaskRecord } from './schema.ts';
import {
  attachmentListing,
  attachmentsForMessage,
  attachToMessage,
  insertAttachment,
} from './attachments.ts';
import { readBoard } from './board-read.ts';
import { createMemDb } from './engine.ts';
import {
  collectMoveBundle,
  heldTasks,
  removeBundle,
  rootedFindings,
  triagingMessages,
  writeBundle,
} from './folder-move.ts';
import {
  appendMessageToTask,
  claimMessageForTriage,
  insertMessage,
  latestMessage,
  markMessageProcessed,
  saveMessageAcs,
} from './messages.ts';
import { insertNote } from './notes.ts';
import { shortId } from './schema.ts';
import { appendWorkLog, insertTask } from './tasks.ts';

/**
 * MOVING A TASK OR A MESSAGE TO ANOTHER FOLDER, between two real stores. Each folder is its own
 * database, so both sides are asserted by reading them back: the bundle is in the target, and it
 * is gone from the source.
 */
const NO_EMBED = { embedding: Array.from({ length: 384 }, () => 0) };
const TARGET_ROOT = '/tmp/target-folder';

let source: Surreal;
let target: Surreal;
beforeEach(async () => {
  const tag = `${Date.now()}_${Math.random().toString(36).slice(2)}`;
  ({ db: source } = await createMemDb(`fm_src_${tag}`));
  ({ db: target } = await createMemDb(`fm_dst_${tag}`));
});
afterEach(async () => {
  await source.close();
  await target.close();
});

const mk = (db: Surreal, fields: Partial<TaskRecord> & { title: string }): Promise<TaskRecord> =>
  insertTask(db, { summary: fields.title, state: 'open', ...fields } as never, NO_EMBED);

async function ids(db: Surreal, table: string): Promise<string[]> {
  const [rows] = await db.query<[{ id: { id: string } }[]]>(`SELECT id FROM ${table}`);
  return (rows ?? []).map(r => String(r.id.id)).sort();
}

async function move(seed: Parameters<typeof collectMoveBundle>[1]) {
  const bundle = await collectMoveBundle(source, seed);
  await writeBundle(target, bundle, TARGET_ROOT);
  return { bundle, report: await removeBundle(source, bundle, TARGET_ROOT) };
}

describe('moving a task to another folder', () => {
  it('moves the task and the message it was filed from, and keeps their ids and link', async () => {
    const message = await insertMessage(source, 'please build the thing');
    const task = await mk(source, { title: 'build the thing' });
    await appendMessageToTask(source, task.id, message.id);
    await appendWorkLog(source, task.id, '[2026-09-26T00:00:00.000Z] started');
    const stays = await mk(source, { title: 'unrelated' });

    await move({ task: task.id });

    expect(await ids(target, 'task')).toEqual([shortId(task.id)]);
    expect(await ids(target, 'message')).toEqual([shortId(message.id)]);
    const [[moved]] = await target.query<[TaskRecord[]]>('SELECT * FROM $id', { id: task.id });
    expect(moved.messages?.map(String)).toEqual([String(message.id)]);
    expect(moved.work_log).toEqual(['[2026-09-26T00:00:00.000Z] started']);
    expect(moved.creator).toBe(TARGET_ROOT);

    expect(await ids(source, 'task')).toEqual([shortId(stays.id)]);
    expect(await ids(source, 'message')).toEqual([]);
  });

  it('brings the subtree, the notes on it and the message attachments', async () => {
    const message = await insertMessage(source, 'with a screenshot');
    const [attachment] = [
      await insertAttachment(source, { name: 'a.png', mime: 'image/png', data: 'aGVsbG8=' }),
    ];
    await attachToMessage(source, message.id, [attachment.id]);
    const parent = await mk(source, { title: 'parent' });
    const child = await mk(source, { title: 'child', parent: parent.id });
    await appendMessageToTask(source, parent.id, message.id);
    const note = await insertNote(source, { ask: 'why?', task: child.id });

    await move({ task: parent.id });

    expect(await ids(target, 'task')).toEqual([shortId(child.id), shortId(parent.id)].sort());
    expect(await ids(target, 'attachment')).toEqual([shortId(attachment.id)]);
    expect(await ids(target, 'claude_note')).toEqual([shortId(note.id)]);
    const [[movedChild]] = await target.query<[TaskRecord[]]>('SELECT * FROM $id', { id: child.id });
    expect(String(movedChild.parent)).toBe(String(parent.id));
    for (const table of ['task', 'message', 'attachment', 'claude_note'])
      expect(await ids(source, table)).toEqual([]);
  });

  it('keeps every moved row’s created_at', async () => {
    const message = await insertMessage(source, 'said long ago');
    const [attachment] = [
      await insertAttachment(source, { name: 'a.png', mime: 'image/png', data: 'aGVsbG8=' }),
    ];
    await attachToMessage(source, message.id, [attachment.id]);
    const task = await mk(source, { title: 'filed long ago' });
    await appendMessageToTask(source, task.id, message.id);
    const note = await insertNote(source, { ask: 'why?', task: task.id });
    const stamps = async (db: Surreal) => {
      const [rows] = await db.query<[[unknown, unknown][]]>(
        'SELECT VALUE [id, created_at] FROM $ids',
        { ids: [message.id, attachment.id, task.id, note.id] },
      );
      return (rows ?? []).map(([id, at]) => `${String(id)} ${String(at)}`).sort();
    };
    const before = await stamps(source);
    await new Promise(resolve => setTimeout(resolve, 20));

    await move({ task: task.id });

    expect(await stamps(target)).toEqual(before);
  });

  it('moving a child drops its parent link and leaves the parent behind', async () => {
    const parent = await mk(source, { title: 'parent' });
    const child = await mk(source, { title: 'child', parent: parent.id });

    await move({ task: child.id });

    const [[moved]] = await target.query<[TaskRecord[]]>('SELECT * FROM $id', { id: child.id });
    expect(moved.parent).toBeUndefined();
    expect(await ids(source, 'task')).toEqual([shortId(parent.id)]);
  });

  it('frees a task in the source that waited only on the moved one', async () => {
    const blocker = await mk(source, { title: 'blocker' });
    const waiting = await mk(source, { title: 'waiting', blocked_by: [blocker.id] });

    const { report } = await move({ task: blocker.id });

    expect(report.unblocked).toEqual([String(waiting.id)]);
    const [[left]] = await source.query<[TaskRecord[]]>('SELECT * FROM $id', { id: waiting.id });
    expect(left.blocked_by ?? []).toEqual([]);
  });
});

describe('moving a task that shares its message with tasks that stay', () => {
  async function shared() {
    const message = await insertMessage(source, 'build A and B');
    await saveMessageAcs(source, message.id, ['login page renders', 'export writes a csv file']);
    await markMessageProcessed(source, message.id);
    const a = await mk(source, { title: 'build A', acs: ['login page renders'] });
    const b = await mk(source, { title: 'build B', acs: ['export writes a csv file'] });
    await appendMessageToTask(source, a.id, message.id);
    await appendMessageToTask(source, b.id, message.id);
    return { message, a, b };
  }
  const row = async (db: Surreal, id: MessageRecord['id']) =>
    (await db.query<[MessageRecord[]]>('SELECT * FROM $id', { id }))[0][0];

  it('moves only the named task, and the target gets a copy holding only its criteria', async () => {
    const { message, a, b } = await shared();

    const { bundle } = await move({ task: a.id });

    expect(bundle.tasks.map(t => shortId(t.id))).toEqual([shortId(a.id)]);
    expect(await ids(target, 'task')).toEqual([shortId(a.id)]);
    expect(await ids(source, 'task')).toEqual([shortId(b.id)]);
    const [copies] = await target.query<[MessageRecord[]]>('SELECT * FROM message');
    expect(copies).toHaveLength(1);
    expect(shortId(copies[0].id)).not.toBe(shortId(message.id));
    expect(copies[0].text).toBe('build A and B');
    expect(copies[0].acs).toEqual(['login page renders']);
    const [[movedA]] = await target.query<[TaskRecord[]]>('SELECT * FROM $id', { id: a.id });
    expect(movedA.messages?.map(String)).toEqual([String(copies[0].id)]);
  });

  it('the original keeps the other criteria and links the moved one to the copy', async () => {
    const { message, a } = await shared();

    await move({ task: a.id });

    const [copies] = await target.query<[MessageRecord[]]>('SELECT id FROM message');
    const original = await row(source, message.id);
    expect(original.acs).toEqual(['login page renders', 'export writes a csv file']);
    expect(original.transferred).toEqual([
      { ac: 1, folder: TARGET_ROOT, copy: String(copies[0].id) },
    ]);
    expect(original.transferred_at).toBeUndefined();
  });

  it('a message whose every criterion moved reads as transferred, never fulfilled', async () => {
    const message = await insertMessage(source, 'build A');
    await saveMessageAcs(source, message.id, ['login page renders']);
    await markMessageProcessed(source, message.id);
    const a = await mk(source, { title: 'build A', acs: ['login page renders'] });
    const helper = await mk(source, { title: 'side note, covers nothing' });
    await appendMessageToTask(source, a.id, message.id);
    await appendMessageToTask(source, helper.id, message.id);
    expect((await readBoard(source)).unfulfilled).toBe(1);

    await move({ task: a.id });

    const original = await row(source, message.id);
    expect(original.transferred_at).toBeDefined();
    expect(original.addressed_at).toBeUndefined();
    const board = await readBoard(source);
    expect(board.unfulfilled).toBe(0);
    expect(board.fulfilled).toBe(0);
    expect(await ids(source, 'task')).toEqual([shortId(helper.id)]);
  });

  it('a message every task of which moves still moves whole, id kept', async () => {
    const { message, a, b } = await shared();
    const parent = await mk(source, { title: 'parent' });
    await source.query('UPDATE $ids SET parent = $p', { ids: [a.id, b.id], p: parent.id });

    await move({ task: parent.id });

    expect(await ids(target, 'message')).toEqual([shortId(message.id)]);
    expect(await ids(source, 'message')).toEqual([]);
  });
});

describe('moving a message to another folder', () => {
  it('moves every task filed from it, including one that shares it with another message', async () => {
    const first = await insertMessage(source, 'first ask');
    const second = await insertMessage(source, 'second ask');
    const a = await mk(source, { title: 'from the first' });
    const b = await mk(source, { title: 'from both' });
    await appendMessageToTask(source, a.id, first.id);
    await appendMessageToTask(source, b.id, first.id);
    await appendMessageToTask(source, b.id, second.id);

    await move({ message: first.id });

    expect(await ids(target, 'task')).toEqual([shortId(a.id), shortId(b.id)].sort());
    expect(await ids(target, 'message')).toEqual([shortId(first.id), shortId(second.id)].sort());
    expect(await ids(source, 'task')).toEqual([]);
    expect(await ids(source, 'message')).toEqual([]);
  });

  it('an untriaged message keeps its attachment in the target inbox', async () => {
    const message = await insertMessage(source, 'see the screenshot');
    const attachment = await insertAttachment(source, {
      name: 'shot.png',
      mime: 'image/png',
      data: 'aGVsbG8=',
    });
    await attachToMessage(source, message.id, [attachment.id]);

    await move({ message: message.id });

    const board = await readBoard(target);
    expect(board.inbox.map(m => shortId(m.id))).toEqual([shortId(message.id)]);
    expect(
      board.inboxAttachments.get(message.id.toString())?.map(a => [shortId(a.id), a.name]),
    ).toEqual([[shortId(attachment.id), 'shot.png']]);
    const [[moved]] = await target.query<[MessageRecord[]]>('SELECT * FROM $id', { id: message.id });
    expect(attachmentListing(await attachmentsForMessage(target, moved))).toContain('shot.png');
  });

  it('keeps the source message chain whole around a moved message', async () => {
    const before = await insertMessage(source, 'before');
    const moving = await insertMessage(source, 'moving');
    const after = await insertMessage(source, 'after');

    await move({ message: moving.id });

    const [[left]] = await source.query<[{ prev?: unknown }[]]>('SELECT prev FROM $id', {
      id: after.id,
    });
    expect(String(left.prev)).toBe(String(before.id));
    expect(String((await latestMessage(source))?.id)).toBe(String(after.id));
  });

  it('chains the moved message onto the target’s own latest message', async () => {
    const existing = await insertMessage(target, 'already there');
    const moving = await insertMessage(source, 'moving');

    await move({ message: moving.id });

    const head = await latestMessage(target);
    expect(String(head?.id)).toBe(String(moving.id));
    expect(String(head?.prev)).toBe(String(existing.id));
  });

  it('threads a message older than the target’s newest into the target chain by time', async () => {
    const older = await insertMessage(source, 'said first, in the source folder');
    await new Promise(resolve => setTimeout(resolve, 20));
    const newer = await insertMessage(target, 'said later, in the target folder');

    await move({ message: older.id });

    const head = await latestMessage(target);
    expect(String(head?.id)).toBe(String(newer.id));
    expect(String(head?.prev)).toBe(String(older.id));
    const [[moved]] = await target.query<[{ prev?: unknown }[]]>('SELECT prev FROM $id', {
      id: older.id,
    });
    expect(moved.prev).toBeUndefined();
  });

  it('leaves behind the task that was in progress when the message was captured', async () => {
    const busy = await mk(source, { title: 'worked on at capture time', state: 'in_progress' });
    const message = await insertMessage(source, 'unrelated ask', undefined, 'user', busy.id);
    const task = await mk(source, { title: 'filed from it' });
    await appendMessageToTask(source, task.id, message.id);

    const bundle = await collectMoveBundle(source, { task: task.id });

    expect(bundle.tasks.map(t => String(t.id))).toEqual([String(task.id)]);
    expect(heldTasks(bundle)).toEqual([]);
  });
});

describe('what a move refuses', () => {
  it('names a task a live lane is holding', async () => {
    const message = await insertMessage(source, 'ask');
    const held = await mk(source, { title: 'being worked', state: 'in_progress' });
    await appendMessageToTask(source, held.id, message.id);

    const bundle = await collectMoveBundle(source, { message: message.id });
    expect(heldTasks(bundle).map(t => String(t.id))).toEqual([String(held.id)]);
  });

  it('names a message a triage run is reading', async () => {
    const message = await insertMessage(source, 'being triaged');
    await claimMessageForTriage(source, message.id, 'test-lane');

    const bundle = await collectMoveBundle(source, { message: message.id });
    expect(triagingMessages(bundle).map(m => String(m.id))).toEqual([String(message.id)]);
  });

  it('a message a triage run is reading arrives in the target with no checkout and no hold', async () => {
    const message = await insertMessage(source, 'being triaged');
    await claimMessageForTriage(source, message.id, 'test-lane');

    await move({ message: message.id });
    const [rows] = await target.query<[Record<string, unknown>[]]>('SELECT * FROM $id', {
      id: message.id,
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.triage_started_at).toBeUndefined();
    expect(rows[0]?.triage_lane).toBeUndefined();
    expect(rows[0]?.user_hold_at).toBeUndefined();
  });

  it('fails without touching the target when a moved id already exists there', async () => {
    const task = await mk(source, { title: 'moved twice' });
    const bundle = await collectMoveBundle(source, { task: task.id });
    await writeBundle(target, bundle, TARGET_ROOT);

    await expect(writeBundle(target, bundle, TARGET_ROOT)).rejects.toThrow();
    expect(await ids(target, 'task')).toEqual([shortId(task.id)]);
  });
  it('names the real cause when the target write fails, not the failed transaction', async () => {
    const task = await mk(source, { title: 'moved twice' });
    const bundle = await collectMoveBundle(source, { task: task.id });
    await writeBundle(target, bundle, TARGET_ROOT);

    const err = await writeBundle(target, bundle, TARGET_ROOT).then(() => undefined, (e: Error) => e);
    expect(err?.message).toMatch(/already exists/);
    expect(err?.message).not.toMatch(/failed transaction/);
  });
  it('lists a finding whose parent stays behind', async () => {
    const parent = await mk(source, { title: 'ticket' });
    const finding = await mk(source, { title: 'found', parent: parent.id, finding: true } as never);
    await mk(source, { title: 'found under found', parent: finding.id, finding: true } as never);

    expect(rootedFindings(await collectMoveBundle(source, { task: finding.id })).map(t => String(t.id))).toEqual([
      String(finding.id),
    ]);
    expect(rootedFindings(await collectMoveBundle(source, { task: parent.id }))).toEqual([]);
  });
});

