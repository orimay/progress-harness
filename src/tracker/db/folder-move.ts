/**
 * MOVING WORK TO ANOTHER FOLDER — a task or a message leaves this tracker for another folder's
 * tracker, and everything tied to it goes along in the same call.
 *
 * A folder is its own `.guide/` store, so a move is a copy into the target store followed by a
 * delete here, never a field update. The unit that moves is a BUNDLE, closed under the links a
 * reader follows (user request msg:spocxbahl1o33usv8r9y: "if I move a task, the message that
 * caused it travels too"):
 *   - a task brings its whole subtree (a child left behind would lose its parent), the messages
 *     it was filed from (`task.messages`) and the notes filed on it (`claude_note.task`);
 *   - a message brings every task filed from it. NOT `message.task_context`: that is the task
 *     that happened to be in progress when the message was captured ("found during task X"), not
 *     one the message is about. Following it dragged an unrelated task — often one a worker was
 *     holding — into the bundle, and the move was refused over it (msg:calmjzn912vgocu7q5aw);
 *   - repeated until nothing new joins, so a message shared by two tasks moves both.
 * Attachments ride with their message. Context rows a moved task links (`context_refs`) are
 * COPIED, not moved — context is shared knowledge, and the source's own orphan countdown retires
 * the copy left behind once nothing there links it.
 *
 * ORDER IS THE SAFETY: the target is written first, in one transaction, and the source is only
 * deleted from once that commit came back. A failure between the two leaves the bundle in BOTH
 * stores — a duplicate to clean up — and never in neither.
 *
 * Record ids are kept, so every id a human quoted still finds the row in its new folder. Links
 * from a moved row to a row that stays behind (a parent outside the bundle, a blocker, a
 * duplicate-of) are dropped on the copy; the source's REFERENCE clauses strip the reverse links
 * on delete, exactly as `deleteTaskDeep` does for a delete.
 *
 * `created_at` travels with the row (schema.ts lets a create carry it), and moved messages are
 * threaded into the target's chain by that time, so the chain stays in time order in both stores.
 */
import type { Surreal } from 'surrealdb';
import { RecordId } from 'surrealdb';
import type {
  AttachmentRecord,
  ClaudeNoteRecord,
  ContextRecord,
  MessageRecord,
  TaskRecord,
} from './schema.ts';
import { getTasksLinkingMessage, inboxState } from './messages.ts';
import { deleteTaskDeep, getDescendants } from './tasks.ts';

/** What a move starts from: the row the user pointed at. */
export type MoveSeed = { message: RecordId<'message'> } | { task: RecordId<'task'> };

/** Every row that travels together. */
export interface MoveBundle {
  tasks: TaskRecord[];
  messages: MessageRecord[];
  notes: ClaudeNoteRecord[];
  attachments: AttachmentRecord[];
  /** Copied, not moved — see the module comment. */
  contexts: ContextRecord[];
}

/** States a live lane holds a task in. A worker in there keeps writing to THIS store, so the
 *  task cannot leave it until that run is over. */
const HELD_STATES = new Set(['in_progress', 'validating']);

const key = (id: RecordId): string => id.toString();

async function readTask(db: Surreal, id: RecordId<'task'>): Promise<TaskRecord | undefined> {
  const [rows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id });
  return rows?.[0];
}

async function readMessage(
  db: Surreal,
  id: RecordId<'message'>,
): Promise<MessageRecord | undefined> {
  const [rows] = await db.query<[MessageRecord[]]>('SELECT * FROM $id', { id });
  return rows?.[0];
}

/**
 * The closure described in the module comment. Throws when the seed row does not exist.
 */
export async function collectMoveBundle(db: Surreal, seed: MoveSeed): Promise<MoveBundle> {
  const tasks = new Map<string, TaskRecord>();
  const messages = new Map<string, MessageRecord>();
  const taskQueue: RecordId<'task'>[] = [];
  const messageQueue: RecordId<'message'>[] = [];

  if ('task' in seed) {
    if (!(await readTask(db, seed.task))) throw new Error(`task ${key(seed.task)} not found`);
    taskQueue.push(seed.task);
  } else {
    if (!(await readMessage(db, seed.message)))
      throw new Error(`message ${key(seed.message)} not found`);
    messageQueue.push(seed.message);
  }

  while (taskQueue.length > 0 || messageQueue.length > 0) {
    const taskId = taskQueue.shift();
    if (taskId && !tasks.has(key(taskId))) {
      const task = await readTask(db, taskId);
      if (task) {
        for (const t of [task, ...(await getDescendants(db, task.id))]) {
          if (tasks.has(key(t.id))) continue;
          const full = t === task ? task : await readTask(db, t.id);
          if (!full) continue;
          tasks.set(key(full.id), full);
          messageQueue.push(...(full.messages ?? []));
        }
      }
    }
    const messageId = messageQueue.shift();
    if (messageId && !messages.has(key(messageId))) {
      const message = await readMessage(db, messageId);
      if (message) {
        messages.set(key(message.id), message);
        for (const t of await getTasksLinkingMessage(db, message.id)) taskQueue.push(t.id);
      }
    }
  }

  const taskIds = [...tasks.values()].map(t => t.id);
  const messageRows = [...messages.values()];
  const [notes] = await db.query<[ClaudeNoteRecord[]]>(
    'SELECT * FROM claude_note WHERE task IN $ids',
    { ids: taskIds },
  );
  const attachmentIds = messageRows.flatMap(m => m.attachments ?? []);
  const [attachments] = attachmentIds.length
    ? await db.query<[AttachmentRecord[]]>('SELECT * FROM $ids', { ids: attachmentIds })
    : [[] as AttachmentRecord[]];
  const contextIds = [...tasks.values()].flatMap(t => t.context_refs ?? []);
  const [contexts] = contextIds.length
    ? await db.query<[ContextRecord[]]>('SELECT * FROM $ids', { ids: contextIds })
    : [[] as ContextRecord[]];

  return {
    tasks: [...tasks.values()],
    messages: messageRows.sort((a, b) => a.created_at.toString().localeCompare(b.created_at.toString())),
    notes: notes ?? [],
    attachments: attachments ?? [],
    contexts: contexts ?? [],
  };
}

/** Tasks in the bundle a live lane is holding — the move refuses while there are any. */
export function heldTasks(bundle: MoveBundle): TaskRecord[] {
  return bundle.tasks.filter(t => HELD_STATES.has(t.state));
}

/** Untriaged messages in the bundle a live triage run is reading — an agent's move refuses while
 *  there are any, for the same reason as `heldTasks`; the user's move takes them off that run. */
export function triagingMessages(bundle: MoveBundle, now: number = Date.now()): MessageRecord[] {
  return bundle.messages.filter(m => !m.processed_at && inboxState(m, now) === 'triaging');
}

/** Drop `updated_at`: the target stamps its own. `created_at` is kept (see the module comment). */
function withoutStamps<T extends object>(row: T): Omit<T, 'updated_at'> {
  const { updated_at: _u, ...rest } = row as T & { updated_at?: unknown };
  return rest;
}

/** The bundle's rows as the target should store them: links to rows left behind are dropped. */
function rowsForTarget(bundle: MoveBundle, targetRoot: string): Record<string, object[]> {
  const inTasks = new Set(bundle.tasks.map(t => key(t.id)));
  const inMessages = new Set(bundle.messages.map(m => key(m.id)));
  const inContexts = new Set(bundle.contexts.map(c => key(c.id)));
  const keepTasks = (ids?: RecordId<'task'>[]) => ids?.filter(id => inTasks.has(key(id)));

  const tasks = bundle.tasks.map(t => ({
    ...withoutStamps(t),
    parent: t.parent && inTasks.has(key(t.parent)) ? t.parent : undefined,
    blocked_by: keepTasks(t.blocked_by),
    related_to: keepTasks(t.related_to),
    messages: t.messages?.filter(id => inMessages.has(key(id))),
    merge_candidates: t.merge_candidates?.filter(c => inTasks.has(c.other)),
    creator: targetRoot,
  }));

  // `prev` is set by THREAD_BY_TIME once the rows are in. A triage checkout is a lane of THIS
  // folder reading the row; it never travels, so the target's triage picks the message up.
  const messages = bundle.messages.map(m => ({
    ...withoutStamps(m),
    prev: undefined,
    triage_started_at: undefined,
    triage_lane: undefined,
    duplicate_of: m.duplicate_of && inMessages.has(key(m.duplicate_of)) ? m.duplicate_of : undefined,
    task_context: m.task_context && inTasks.has(key(m.task_context)) ? m.task_context : undefined,
    ac_met: m.ac_met?.filter(entry => inTasks.has(key(entry.task))),
  }));

  const contexts = bundle.contexts.map(c => ({
    ...withoutStamps(c),
    supersedes: c.supersedes && inContexts.has(key(c.supersedes)) ? c.supersedes : undefined,
    corrects: c.corrects?.filter(id => inContexts.has(key(id))),
  }));

  return {
    attachment: bundle.attachments.map(withoutStamps),
    message: messages,
    task: tasks,
    claude_note: bundle.notes.map(withoutStamps),
    context: contexts,
  };
}

/** Re-point every message whose `prev` is not the message just before it by time. The moved rows
 *  carry their own stamps, so they can belong anywhere in the target's chain, not only at its end. */
const THREAD_BY_TIME = `
  LET $order = (SELECT id, created_at FROM message ORDER BY created_at, id).map(|$m| $m.id);
  FOR $i IN 0..array::len($order) {
    LET $prev = IF $i = 0 { NONE } ELSE { $order[$i - 1] };
    UPDATE $order[$i] SET prev = $prev WHERE prev != $prev;
  };`;

/** Write the bundle into the target store — one transaction, all or nothing. */
export async function writeBundle(
  target: Surreal,
  bundle: MoveBundle,
  targetRoot: string,
): Promise<void> {
  const rows = rowsForTarget(bundle, targetRoot);
  // Context rows may already be there (copied by an earlier move): IGNORE keeps the target's.
  // Every other table must not collide — an id already present means this bundle already moved,
  // and the transaction fails rather than overwrite a row that has lived on in the target.
  // Rows were read with tag names; the target has its own `tag` ids, so names map back there.
  await target.query(
    [
      'BEGIN TRANSACTION;',
      'INSERT INTO attachment $attachment;',
      'INSERT INTO message $message;',
      'INSERT INTO task $task.map(|$r| object::extend($r, { tags: fn::tag_refs($r.tags) }));',
      'INSERT INTO claude_note $claude_note;',
      'INSERT IGNORE INTO context $context.map(|$r| object::extend($r, { tags: fn::tag_refs($r.tags) }));',
      THREAD_BY_TIME,
      'COMMIT TRANSACTION;',
    ].join('\n'),
    rows,
  );
}

/** What the source lost links to, for the page to report. */
export interface RemovalReport {
  /** Tasks outside the bundle that waited only on moved tasks and are free now. */
  unblocked: string[];
}

/**
 * Remove the bundle from the source store. Tasks go through `deleteTaskDeep` (one call per
 * subtree root), so the REFERENCE cascade and the unblock report are the delete page's own.
 * Messages that stay behind and chained onto a moved one are re-pointed past it first, so the
 * source's message chain stays one chain.
 */
export async function removeBundle(source: Surreal, bundle: MoveBundle): Promise<RemovalReport> {
  const inTasks = new Set(bundle.tasks.map(t => key(t.id)));
  const moved = new Map(bundle.messages.map(m => [key(m.id), m]));
  const survivingPrev = (id: RecordId<'message'> | undefined): RecordId<'message'> | undefined => {
    let at = id;
    while (at && moved.has(key(at))) at = moved.get(key(at))?.prev;
    return at;
  };
  for (const m of bundle.messages) {
    const [successors] = await source.query<[{ id: RecordId<'message'> }[]]>(
      'SELECT id FROM message WHERE prev = $id',
      { id: m.id },
    );
    for (const s of successors ?? []) {
      if (moved.has(key(s.id))) continue;
      await source.query('UPDATE $id SET prev = $prev', { id: s.id, prev: survivingPrev(m.prev) });
    }
  }

  const unblocked: string[] = [];
  for (const root of bundle.tasks.filter(t => !t.parent || !inTasks.has(key(t.parent)))) {
    const result = await deleteTaskDeep(source, root.id);
    unblocked.push(...result.unblocked.filter(id => !inTasks.has(id)));
  }
  const noteIds = bundle.notes.map(n => n.id);
  const messageIds = bundle.messages.map(m => m.id);
  const attachmentIds = bundle.attachments.map(a => a.id);
  for (const ids of [noteIds, messageIds, attachmentIds])
    if (ids.length > 0) await source.query('DELETE $ids', { ids });
  return { unblocked };
}

/** Parse a `task:x` / `message:x` / bare id into a seed. */
export function seedFrom(ref: { task?: string; message?: string }): MoveSeed | undefined {
  if (ref.task) return { task: new RecordId('task', ref.task.replace(/^task:/, '')) };
  if (ref.message) return { message: new RecordId('message', ref.message.replace(/^msg:|^message:/, '')) };
  return undefined;
}
