import { RecordId, type Surreal } from 'surrealdb';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TaskRecord } from './schema.ts';
import { attachToAnswer, attachmentsForTask, captureAttachments } from './attachments.ts';
import { readBoard } from './board-read.ts';
import { createMemDb } from './engine.ts';
import {
  countTriagingMessages,
  appendMessageToTask,
  approveFinding,
  countUnprocessedMessages,
  dismissFinding,
  holdFinding,
  insertMessage,
  listParkedFindings,
  markMessageAddressed,
  markMessageProcessed,
  markMessageTriageStarted,
  parkFinding,
} from './messages.ts';
import { answerNote, insertNote, listAnsweredUnacknowledgedNotes } from './notes.ts';
import { shortId } from './schema.ts';
import { readFindingSettings, SettingKey, writeSetting } from './settings.ts';
import {
  activeTask,
  addBlockers,
  counts,
  insertTask,
  listActiveTasks,
  listAnsweredUnacknowledgedQuestions,
  listOpenQuestions,
  nextLeaf,
  prioritizeTask,
} from './tasks.ts';

/** The schema requires both; tests must not load the real embedding model. */
const NO_EMBED = { embedding: Array.from({ length: 384 }, () => 0) };

let db: Surreal;
beforeEach(async () => {
  ({ db } = await createMemDb(`board_${Date.now()}_${Math.random().toString(36).slice(2)}`));
});
afterEach(async () => {
  await db.close();
});

const mk = (fields: Partial<TaskRecord> & { title: string }): Promise<TaskRecord> =>
  insertTask(db, { summary: fields.title, ...fields } as never, NO_EMBED);

/**
 * A tracker with one of everything the board derives from: a tree whose middle is ARCHIVED (the
 * case the ancestor walk has to stop at), a done node holding live children, a priority mark on a
 * finished row, a blocker pointing OUT of the live set, an open question, a resolved one, notes
 * and messages.
 */
async function seed(): Promise<void> {
  const root = await mk({ title: 'root', state: 'open' });
  const mid = await mk({ title: 'mid', state: 'archived', parent: root.id });
  await mk({ title: 'under-archived', state: 'open', parent: mid.id });
  const doneNode = await mk({ title: 'done-node', state: 'done', parent: root.id });
  const leafA = await mk({ title: 'leaf-a', state: 'open', parent: doneNode.id });
  await mk({ title: 'leaf-b', state: 'open', parent: doneNode.id });
  const finished = await mk({ title: 'marked-done', state: 'done', parent: root.id });
  await prioritizeTask(db, finished.id);

  const blocker = await mk({ title: 'blocker', state: 'done' });
  const blocked = await mk({ title: 'blocked', state: 'open' });
  await addBlockers(db, blocked.id, [blocker.id]);

  await mk({ title: 'running', state: 'in_progress' });
  await mk({
    title: 'asked',
    state: 'open',
    questions: [{ id: 'q000001', ask: 'which way?', asked_at: new Date() }],
  } as never);
  await mk({
    title: 'answered',
    state: 'open',
    questions: [{ id: 'q000002', ask: 'settled?', answer: 'yes', answered_at: new Date() }],
  } as never);
  void leafA;

  const note = await insertNote(db, { ask: 'a note' });
  await answerNote(db, note.id, 'an answer');
  await insertNote(db, { ask: 'still pending' });

  await insertMessage(db, 'first unprocessed message');
  const second = await insertMessage(db, 'second unprocessed message');
  await markMessageTriageStarted(db, second.id);
}

const ids = (rows: { id: { toString(): string } }[]) => rows.map(r => r.id.toString());

describe('readBoard', () => {
  it('answers exactly what the individual readers answer, in one transaction', async () => {
    await seed();
    const board = await readBoard(db);

    expect(board.counts).toEqual(await counts(db));
    expect(board.unprocessed).toBe(await countUnprocessedMessages(db));
    expect(board.triaging).toBe(await countTriagingMessages(db));
    expect(ids(board.tasks)).toEqual(ids(await listActiveTasks(db)));
    expect(ids(board.notes)).toEqual(ids(await listAnsweredUnacknowledgedNotes(db)));
    expect(board.resume?.id.toString()).toBe((await activeTask(db))?.id.toString());
    expect(board.next?.id.toString()).toBe((await nextLeaf(db))?.id.toString());

    const open = await listOpenQuestions(db);
    expect(board.questions.map(q => q.question.id)).toEqual(open.map(q => q.question.id));
    const answered = await listAnsweredUnacknowledgedQuestions(db, 20);
    expect(board.answered.total).toBe(answered.total);
    expect(board.answered.page.map(q => q.question.id)).toEqual(
      answered.page.map(q => q.question.id),
    );
  });

  it('counts an open task under a question-parked parent as blocked, not ready', async () => {
    const parent = await mk({
      title: 'parked parent',
      state: 'open',
      questions: [{ id: 'q000003', ask: 'which way?', asked_at: new Date() }],
    } as never);
    await mk({ title: 'child', state: 'open', parent: parent.id });
    await mk({ title: 'deferred', state: 'open', deferred_until: new Date(Date.now() + 3_600_000) } as never);

    const tally = await counts(db);
    expect(await nextLeaf(db)).toBeNull();
    expect(tally).toMatchObject({ open: 0, blocked: 2, parked: 1 });
  });

  it('serves an empty tracker without inventing anything', async () => {
    const board = await readBoard(db);
    expect(board.counts).toEqual(await counts(db));
    expect(board.tasks).toEqual([]);
    expect(board.next).toBeNull();
    expect(board.resume).toBeNull();
    expect(board.unprocessed).toBe(0);
  });

  it('keeps the next pick when the tree above a live task is archived', async () => {
    // The ancestor walk has to STOP at the archived row: `under-archived` is a root as far as
    // selection is concerned, exactly as it was when the caller read the whole table and filtered.
    await seed();
    const board = await readBoard(db);
    expect(board.next?.id.toString()).toBe((await nextLeaf(db))?.id.toString());
    expect(board.next).not.toBeNull();
  });

  it('caps the answered list and reports how many are behind it', async () => {
    for (let i = 0; i < 4; i++) {
      await mk({
        title: `q${i}`,
        state: 'open',
        questions: [{ id: `q00000${i}`, ask: 'x', answer: 'y', answered_at: new Date() }],
      } as never);
    }
    const board = await readBoard(db, 2);
    expect(board.answered.page).toHaveLength(2);
    expect(board.answered.total).toBe(4);
  });

  /**
   * USER REPORT, 2026-09-18: "again, no 30 tasks" — the board read 0 of everything against a
   * tracker holding 32 unfinished tasks, and stayed that way until the window was reloaded. One
   * transaction answering without its row sets used to fold into a healthy-looking empty board.
   * A tracker that was not read must LOOK unread, so the board can say so.
   */
  it('refuses to paint a board the query did not actually answer', async () => {
    await seed();
    const full = await readBoard(db);
    expect(full.tasks.length).toBeGreaterThan(0);

    for (const missing of ['live', 'tally', 'blockers', 'unprocessed']) {
      const truthful = db.query.bind(db);
      const partial = {
        query: async (text: string) => {
          const results = await truthful(text);
          return results.map(r =>
            r !== null && typeof r === 'object' && 'tally' in r
              ? { ...(r as object), [missing]: undefined }
              : r,
          );
        },
      } as unknown as Surreal;
      await expect(readBoard(partial)).rejects.toThrow(missing);
    }
  });

  it('still reads a tracker that is genuinely empty as empty', async () => {
    // The one thing an empty array may mean: nothing is there. The guard must not turn that into
    // an error, or a fresh project would boot into a banner.
    const board = await readBoard(db);
    expect(board.tasks).toEqual([]);
    expect(board.counts.open).toBe(0);
  });
});

/**
 * THE FILES A TASK CARRIES, READ WITH THE REST OF THE BOARD.
 *
 * A task owns no bytes of its own: an image arrives WITH an ask, the ask is a message, and the task
 * points at the message. The board paints the task, so it has to walk that chain — and it has to do
 * it for every row on screen inside the one transaction, not once per card.
 *
 * `attachmentsForTask` is the per-task reader this must agree with. It is asserted against directly
 * below, so the terminal and the board cannot come to list different files.
 */
describe('readBoard: the attachments on each task', () => {
  /** A one-pixel PNG — small, but a REAL image, so the stored size is a real size. */
  const PNG_1PX =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

  /** File the given images onto a new message, and hang that message off `task`. */
  const attach = async (task: TaskRecord, names: string[]): Promise<string[]> => {
    const message = await insertMessage(db, `look at this: ${names.join(', ')}`);
    const rows = await captureAttachments(
      db,
      message.id,
      names.map(name => ({ name, mime: 'image/png', data: PNG_1PX })),
    );
    await db.query('UPDATE $id SET messages = array::union(messages ?? [], [$message])', {
      id: task.id,
      message: message.id,
    });
    return rows.map(r => shortId(r.id));
  };

  const listed = async (task: TaskRecord): Promise<string[] | undefined> =>
    (await readBoard(db)).attachments.get(task.id.toString())?.map(r => shortId(r.id));

  it('lists them for the task they arrived on, and says nothing for the tasks they did not', async () => {
    const withImage = await mk({ title: 'match the pasted screenshot', state: 'open' });
    const plain = await mk({ title: 'no image anywhere near this one', state: 'open' });
    const sids = await attach(withImage, ['clipboard-1.png']);

    expect(await listed(withImage)).toEqual(sids);
    // ABSENT, not an empty array: it is what lets the card paint no heading at all, and almost
    // every task in a real tracker is this one.
    expect((await readBoard(db)).attachments.has(plain.id.toString())).toBe(false);
  });

  it('finds every file the per-task reader finds, and lists them in CAPTURE order', async () => {
    const task = await mk({ title: 'two asks, three images', state: 'open' });
    const first = await attach(task, ['first.png']);
    const rest = await attach(task, ['second.png', 'third.png']);

    const [rows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id: task.id });
    const perTask = (await attachmentsForTask(db, rows[0])).map(r => shortId(r.id));
    const board = (await listed(task)) ?? [];
    // The same three files — the terminal and the board cannot list different sets.
    expect([...board].sort()).toEqual([...perTask].sort());
    // In the order they were pasted, which `created_at` cannot give: all three were stored in the
    // same instant, so the per-task reader's `ORDER BY created_at` falls through to record-id
    // order. The refs remember what the timestamps forgot.
    expect(board).toEqual([...first, ...rest]);
  });

  it('lists a file ONCE when two of the task’s messages both point at it', async () => {
    // A later correction quoting the same screenshot is normal, and a card that showed it twice
    // would read as two files.
    const task = await mk({ title: 'same image, twice', state: 'open' });
    const [sid] = await attach(task, ['clipboard-1.png']);
    const again = await insertMessage(db, 'still about that screenshot');
    await db.query(
      'UPDATE $message SET attachments = [$attachment]; ' +
        'UPDATE $task SET messages = array::union(messages ?? [], [$message]);',
      { message: again.id, attachment: new RecordId('attachment', sid), task: task.id },
    );

    expect(await listed(task)).toEqual([sid]);
  });

  it('lists a file attached to an ANSWER after the ones from the ask, same as the per-task reader', async () => {
    const task = await mk({
      title: 'answered with a screenshot',
      state: 'open',
      questions: [{ id: 'qatt001', ask: 'which layout?', answer: 'this one', answered_at: new Date() }],
    } as never);
    const fromAsk = await attach(task, ['ask.png']);
    const fromAnswer = (
      await attachToAnswer(db, task.id, 'qatt001', [
        { name: 'answer.png', mime: 'image/png', data: PNG_1PX },
      ])
    ).map(r => shortId(r.id));

    const [rows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id: task.id });
    expect((await attachmentsForTask(db, rows[0])).map(r => shortId(r.id)).sort()).toEqual(
      [...fromAsk, ...fromAnswer].sort(),
    );
    expect(await listed(task)).toEqual([...fromAsk, ...fromAnswer]);
  });

  it('never reads the bytes, so the board does not carry a megabyte per screenshot', async () => {
    const task = await mk({ title: 'heavy', state: 'open' });
    await attach(task, ['clipboard-1.png']);
    const [row] = (await readBoard(db)).attachments.get(task.id.toString()) ?? [];
    expect(row?.name).toBe('clipboard-1.png');
    expect(row?.size).toBe(Buffer.from(PNG_1PX, 'base64').length);
    // `OMIT data` — the field must not be on the row at all, not merely empty.
    expect(row).not.toHaveProperty('data');
  });

  it('refuses to paint a board whose attachment sets the query did not answer', async () => {
    // Same rule as every other row set: unread must LOOK unread. Dropping these silently would
    // paint every task as carrying no files, which reads exactly like the bug this task fixed.
    const task = await mk({ title: 'anything', state: 'open' });
    await attach(task, ['clipboard-1.png']);
    for (const missing of ['messages', 'attachments']) {
      const truthful = db.query.bind(db);
      const partial = {
        query: async (text: string) => {
          const results = await truthful(text);
          return results.map(r =>
            r !== null && typeof r === 'object' && 'tally' in r
              ? { ...(r as object), [missing]: undefined }
              : r,
          );
        },
      } as unknown as Surreal;
      await expect(readBoard(partial)).rejects.toThrow(missing);
    }
  });
});

describe('readBoard: parked findings', () => {
  it('lists the waiting findings, the same set as the CLI, with the task each was found during', async () => {
    const during = await mk({ title: 'Rework the lane card', state: 'in_progress' });
    const waiting = await parkFinding(db, 'foo.test.ts fails on main', 'failing-test', during.id);
    const loose = await parkFinding(db, 'stray debug.log in the repo root', 'leftover');
    const approved = await parkFinding(db, 'approved one', 'bug');
    await approveFinding(db, approved.id);
    const dismissed = await parkFinding(db, 'dismissed one', 'improvement');
    await dismissFinding(db, dismissed.id, 'not now');
    await insertMessage(db, 'a user message is not a finding');

    const { findings } = await readBoard(db);
    expect(ids(findings)).toEqual(ids(await listParkedFindings(db)));
    expect(ids(findings)).toEqual(ids([waiting, loose]));
    expect(findings[0]).toMatchObject({
      text: 'foo.test.ts fails on main',
      finding_kind: 'failing-test',
      task_summary: 'Rework the lane card',
    });
    expect(findings[0]?.task_context?.toString()).toBe(during.id.toString());
    expect(findings[1]?.task_context).toBeUndefined();
  });

  it('lists the decided findings, newest decision first, with how each was decided', async () => {
    const during = await mk({ title: 'Rework the lane card', state: 'in_progress' });
    await parkFinding(db, 'still waiting', 'bug');
    const approved = await parkFinding(db, 'approved one', 'bug', during.id);
    await approveFinding(db, approved.id);
    const dismissed = await parkFinding(db, 'dismissed one', 'improvement');
    await dismissFinding(db, dismissed.id, 'not now');
    await insertMessage(db, 'a user message is not a finding');

    const { resolvedFindings } = await readBoard(db);
    expect(ids(resolvedFindings)).toEqual(ids([dismissed, approved]));
    expect(resolvedFindings[0]).toMatchObject({ text: 'dismissed one', verdict_reason: 'not now' });
    expect(resolvedFindings[0]?.approved_at).toBeUndefined();
    expect(resolvedFindings[0]?.resolved_at).toBeDefined();
    expect(resolvedFindings[1]).toMatchObject({ task_summary: 'Rework the lane card' });
    expect(resolvedFindings[1]?.approved_at).toBeDefined();
  });

  it('lists held findings with the waiting ones, marked held, and says when an approval is still triage-free', async () => {
    const waiting = await parkFinding(db, 'still waiting', 'bug');
    const held = await parkFinding(db, 'on hold', 'improvement');
    await holdFinding(db, held.id);
    const approved = await parkFinding(db, 'approved, not triaged', 'bug');
    await approveFinding(db, approved.id);

    const { findings, resolvedFindings } = await readBoard(db);
    expect(ids(findings)).toEqual(ids([waiting, held]));
    expect(findings[0]?.finding_held_at).toBeUndefined();
    expect(findings[1]?.finding_held_at).toBeDefined();
    expect(ids(resolvedFindings)).toEqual(ids([approved]));
    expect(resolvedFindings[0]?.processed_at).toBeUndefined();
    expect(resolvedFindings[0]?.triage_started_at).toBeUndefined();
  });

  it('reads autoaccept and the capture policy the way the CLI does', async () => {
    expect((await readBoard(db)).findingSettings).toEqual({ autoaccept: false, policy: '' });
    await writeSetting(db, SettingKey.findingAutoaccept, 'true');
    await writeSetting(db, SettingKey.findingPolicy, 'fix bugs, ignore improvements');
    const { findingSettings } = await readBoard(db);
    expect(findingSettings).toEqual({ autoaccept: true, policy: 'fix bugs, ignore improvements' });
    expect(findingSettings).toEqual(await readFindingSettings(db));
  });
});

describe('readBoard: where each task came from', () => {
  const fileFrom = async (
    task: TaskRecord,
    message: { id: RecordId<'message'> },
  ): Promise<void> => {
    await appendMessageToTask(db, task.id, message.id);
  };

  it('says user for a task filed from the user’s message and claude for one filed from a finding', async () => {
    const asked = await mk({ title: 'asked for', state: 'open' });
    const found = await mk({ title: 'found', state: 'open' });
    await fileFrom(asked, await insertMessage(db, 'please do this'));
    await fileFrom(found, await parkFinding(db, 'saw a bug', 'bug'));

    const { origins } = await readBoard(db);
    expect(origins.get(asked.id.toString())).toBe('user');
    expect(origins.get(found.id.toString())).toBe('claude');
  });

  it('gives a child its parent’s origin, even when the parent is no longer live', async () => {
    const parent = await mk({ title: 'user parent', state: 'done' });
    await fileFrom(parent, await insertMessage(db, 'split this up'));
    const child = await mk({
      title: 'child',
      state: 'open',
      parent: parent.id,
    });
    const grandchild = await mk({
      title: 'grandchild',
      state: 'open',
      parent: child.id,
    });

    const { origins } = await readBoard(db);
    expect(origins.get(child.id.toString())).toBe('user');
    expect(origins.get(grandchild.id.toString())).toBe('user');
  });

  it('says claude for a finding under a user task, and for its own children; user for a plain sibling', async () => {
    const parent = await mk({ title: 'user parent', state: 'open' });
    await fileFrom(parent, await insertMessage(db, 'audit this'));
    const finding = await mk({ title: 'found', state: 'open', parent: parent.id, finding: true });
    const underFinding = await mk({ title: 'split off finding', state: 'open', parent: finding.id });
    const plain = await mk({ title: 'plain child', state: 'open', parent: parent.id, finding: false });

    const { origins } = await readBoard(db);
    expect(origins.get(finding.id.toString())).toBe('claude');
    expect(origins.get(underFinding.id.toString())).toBe('claude');
    expect(origins.get(plain.id.toString())).toBe('user');
  });

  it('says claude for a task no message stands behind', async () => {
    const filed = await mk({ title: 'filed by a worker', state: 'open' });
    expect((await readBoard(db)).origins.get(filed.id.toString())).toBe(
      'claude',
    );
  });
});

describe('readBoard — a message waiting on its fulfillment verdict is message work on the board', () => {
  it('counts it with the messages to triage, and drops it once addressed', async () => {
    const waiting = await insertMessage(db, 'all its tasks are done');
    await markMessageProcessed(db, waiting.id);
    const pending = await insertMessage(db, 'its task is still open');
    await markMessageProcessed(db, pending.id);
    const task = await insertTask(db, { title: 'open one', summary: 'open one' }, NO_EMBED);
    await db.query('UPDATE $id SET messages = [$m]', { id: task.id, m: pending.id });
    await insertMessage(db, 'not triaged yet');

    expect((await readBoard(db)).unprocessed).toBe(2);
    await markMessageAddressed(db, waiting.id);
    expect((await readBoard(db)).unprocessed).toBe(1);
  });
});
