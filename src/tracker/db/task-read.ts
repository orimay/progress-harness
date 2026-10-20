import { RecordId, type Surreal } from 'surrealdb';
import type { AttachmentMeta } from './attachments.ts';
import type { BoardRead } from './board-read.ts';
import type { MessageProvenance } from './messages.ts';
import type { TaskRecord } from './schema.ts';
import { foldTaskAttachments } from './attachments.ts';
import { foldTaskMessages, foldTaskOrigins } from './messages.ts';
import { FINISHED_CHILDREN_QUERY, foldFinishedChildren, LIVE_STATES } from './tasks.ts';

/**
 * ONE TASK, IN ANY STATE, with everything its board row is built from — the same row sets
 * `readBoard` gathers for the live list, for a single id.
 *
 * A link can point at a done or archived task, which the board snapshot does not carry (it holds
 * live work only). The Tasks tab asks for that one task when a link lands on it.
 *
 * `live` is the task plus its unfinished children: `relationsOf` counts children over the list it
 * is handed, so the count comes out the same as it would on the board.
 */
export interface TaskRead extends Pick<BoardRead, 'attachments' | 'finishedChildren' | 'messages' | 'origins' | 'related'> {
  task: TaskRecord;
  live: TaskRecord[];
}

const TASK_QUERY = `
BEGIN;
LET $rows = (SELECT * OMIT embedding FROM $id);
LET $children = (SELECT * OMIT embedding FROM task WHERE parent = $id AND state IN ${LIVE_STATES});
LET $finishedChildren = (${FINISHED_CHILDREN_QUERY('[$id]')});
LET $above = array::distinct(array::flatten($rows.map(|$t| $t.{..+collect}.parent ?? []))).filter(|$p| $p != NONE);
LET $ancestors = (SELECT * OMIT embedding FROM $above);
LET $blockRefs = array::distinct(array::flatten($rows.map(|$t| $t.blocked_by ?? []))).filter(|$b| $b != NONE);
LET $blockers = (SELECT * OMIT embedding FROM $blockRefs);
LET $relatedRefs = array::distinct(array::flatten($rows.map(|$t| $t.related_to ?? []))).filter(|$r| $r != NONE);
LET $relatedTo = (SELECT * OMIT embedding FROM $relatedRefs);
LET $msgRefs = array::distinct(array::flatten(array::concat($rows, $ancestors).map(|$t| $t.messages ?? []))).filter(|$m| $m != NONE);
LET $messages = (SELECT id, attachments, author, text, context, created_at, processed_at FROM $msgRefs);
LET $answerAtt = array::flatten(array::flatten(array::concat($rows, $ancestors).map(|$t| ($t.questions ?? []).map(|$q| $q.attachments ?? []))));
LET $taskAtt = array::flatten(array::concat($rows, $ancestors).map(|$t| $t.attachments ?? []));
LET $attRefs = array::distinct(array::concat(array::flatten($messages.map(|$m| $m.attachments ?? [])), $answerAtt, $taskAtt)).filter(|$a| $a != NONE);
LET $attachments = (SELECT * OMIT data FROM $attRefs);
RETURN { rows: $rows, children: $children, finishedChildren: $finishedChildren, ancestors: $ancestors, blockers: $blockers, relatedTo: $relatedTo, messages: $messages, attachments: $attachments };
COMMIT;`;

interface TaskRows {
  rows: TaskRecord[];
  children: TaskRecord[];
  finishedChildren: { parent: RecordId<'task'>; count: number }[];
  ancestors: TaskRecord[];
  blockers: TaskRecord[];
  relatedTo: TaskRecord[];
  messages: MessageProvenance[];
  attachments: AttachmentMeta[];
}

/** `null` when no task has that id. */
export async function readTask(db: Surreal, taskId: string): Promise<null | TaskRead> {
  const id = new RecordId('task', taskId.replace(/^task:/, ''));
  const results = await db.query(TASK_QUERY, { id });
  const rows = results.find(r => r !== null && typeof r === 'object' && 'rows' in r) as TaskRows | undefined;
  if (!rows || !Array.isArray(rows.rows)) throw new Error('readTask: the query returned no task rows');
  const task = rows.rows[0];
  if (!task) return null;
  const related = new Map<string, TaskRecord>();
  for (const row of [task, ...rows.ancestors, ...rows.blockers, ...rows.relatedTo]) related.set(row.id.toString(), row);
  return {
    task,
    live: [task, ...rows.children],
    attachments: foldTaskAttachments([task], rows.messages, rows.attachments),
    messages: foldTaskMessages([task], rows.messages),
    origins: foldTaskOrigins([task, ...rows.ancestors], rows.messages),
    related,
    finishedChildren: foldFinishedChildren(rows.finishedChildren),
  };
}
