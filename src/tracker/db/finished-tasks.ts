import type { Surreal } from 'surrealdb';
import type { MessageProvenance, TaskOrigin } from './messages.ts';
import type { TaskRecord } from './schema.ts';
import { foldTaskOrigins } from './messages.ts';
import { LIVE_TASKS_QUERY } from './tasks.ts';

/** A done task as the All tasks tab reads it: no body, criteria or log. */
export type FinishedTaskRow = Pick<
  TaskRecord,
  'completed_at' | 'created_at' | 'finding' | 'id' | 'messages' | 'parent' | 'state' | 'summary' | 'title' | 'updated_at'
>;

/** How many done tasks one read returns. */
export const FINISHED_PAGE = 200;

export interface FinishedTasks {
  /** One page, newest finished first. */
  tasks: FinishedTaskRow[];
  /** Every done task the request covers, not just this page. */
  total: number;
  /** Each done task's origin, by `id.toString()`. Every one of them is present. */
  origins: Map<string, TaskOrigin>;
}

/**
 * ONE PAGE OF DONE TASKS — and, only when asked, every ARCHIVED one — and who started each — read on request, never on the board snapshot.
 *
 * Kept off `readBoard` because it is the one read that grows with the whole history: measured on the
 * in-memory engine with 2,300 done rows, this select alone took 188 ms of a 622 ms board read, and
 * the board is re-read on every tracker write. The All tasks tab asks for it when it opens. Paged
 * for the same reason: newest finished first, `id` breaking ties so two pages never overlap.
 *
 * The live rows come along because a done child with no messages of its own takes its origin from
 * its parent, which is often still live. A parent that is archived is not read: its child reads as
 * Claude's, the same fallback `foldTaskOrigins` gives any parent it was not handed.
 */
const finishedQuery = (states: string) => `
BEGIN;
LET $finished = (SELECT id, title, summary, state, parent, messages, finding, created_at, completed_at, updated_at FROM task WHERE state IN ${states} ORDER BY completed_at DESC, updated_at DESC, id LIMIT $limit START $offset);
LET $total = (SELECT count() FROM task WHERE state IN ${states} GROUP ALL)[0].count ?? 0;
LET $live = (${LIVE_TASKS_QUERY});
LET $refs = array::distinct(array::flatten(array::concat($finished, $live).map(|$t| $t.messages ?? []))).filter(|$m| $m != NONE);
LET $authors = (SELECT id, author FROM $refs);
RETURN { finished: $finished, total: $total, live: $live, authors: $authors };
COMMIT;`;

interface FinishedRows {
  finished: FinishedTaskRow[];
  total: number;
  live: TaskRecord[];
  authors: Pick<MessageProvenance, 'author' | 'id'>[];
}

/** `archived` is the user's opt-in: archived work is out of the way by default. The state lists
 *  are literals, never caller input, so interpolating them is not a hole. */
export async function readFinishedTasks(
  db: Surreal,
  { archived = false, offset = 0, limit = FINISHED_PAGE }: { archived?: boolean; offset?: number; limit?: number } = {},
): Promise<FinishedTasks> {
  const results = await db.query(finishedQuery(archived ? "['done', 'archived']" : "['done']"), {
    offset: Math.max(0, Math.floor(offset)),
    limit,
  });
  const rows = results.find(r => r !== null && typeof r === 'object' && 'finished' in r) as
    | FinishedRows
    | undefined;
  if (!rows || !Array.isArray(rows.finished))
    throw new Error('readFinishedTasks: the query returned no finished-task rows');
  return {
    tasks: rows.finished,
    total: rows.total,
    origins: foldTaskOrigins([...rows.finished, ...rows.live], rows.authors),
  };
}
