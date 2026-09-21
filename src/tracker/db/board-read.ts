import type { Surreal } from 'surrealdb';
import type { AttachmentMeta, MessageAttachments } from './attachments.ts';
import type { ClaudeNoteRecord, TaskRecord } from './schema.ts';
import { foldTaskAttachments } from './attachments.ts';
import { TRIAGING_COUNT_QUERY, UNPROCESSED_COUNT_QUERY } from './messages.ts';
import { ANSWERED_UNACKNOWLEDGED_NOTES_QUERY } from './notes.ts';
import {
  type AnsweredQuestion,
  assembleSelectionForest,
  dedupeById,
  foldAnsweredUnacknowledged,
  foldCounts,
  foldNextLeaf,
  foldOpenQuestions,
  IN_PROGRESS_QUERY,
  OPEN_QUESTIONS_QUERY,
  type OpenQuestion,
  pickActiveTask,
  QUESTIONED_TASKS_QUERY,
  SELECTION_FOREST_STATEMENTS,
  type SelectionRows,
  TALLY_QUERY,
  type TaskCounts,
  type TaskTallyRow,
} from './tasks.ts';

/**
 * THE WHOLE BOARD, READ AT ONE INSTANT.
 *
 * The dashboard used to ask eleven separate questions — tallies, message counts, the task list,
 * the questions, the notes, the in-progress row, then a whole-forest walk for the next task — each
 * one a round trip seeing a DIFFERENT state of the tracker. A worker finishing a task between two
 * of them is not hypothetical: it is the normal case while the lane runs, and the board then paints
 * a mixture that never existed — a count that has moved on past a list that has not, or a "next
 * task" already claimed by the row above it.
 *
 * This reads every row those derivations need inside ONE transaction, and derives them in JS from
 * that one set. Every number on the board is then a statement about the same instant, and the
 * cheapest kind of consistency to reason about: there is nothing to reconcile, because nothing was
 * read twice.
 *
 * It owns no rules of its own. Each field is folded by the SAME function the individual reader
 * uses (`foldCounts`, `foldOpenQuestions`, `foldNextLeaf`, …) over the SAME query text that reader
 * runs, both exported from `tasks.ts` for exactly this — so "what the board shows" and "what the
 * CLI shows" cannot drift apart without the drift being a deliberate edit to a shared function.
 */
export interface BoardRead {
  counts: TaskCounts;
  unprocessed: number;
  triaging: number;
  /** Every live task, the list the board paints — `listActiveTasks`' set, from the same instant. */
  tasks: TaskRecord[];
  /**
   * The files each live task carries, by `task.id.toString()`, in capture order and WITHOUT their
   * bytes — `attachmentsForTask`'s set for every row at once. A task with no attachments is absent
   * from the map, which is the vast majority of them.
   */
  attachments: Map<string, AttachmentMeta[]>;
  questions: OpenQuestion[];
  answered: { page: AnsweredQuestion[]; total: number };
  notes: ClaudeNoteRecord[];
  /** `activeTask`: the in-progress row a lane would resume, leaf before umbrella parent. */
  resume: null | TaskRecord;
  /** `nextLeaf`: what the router would serve, walked over the forest read in this same instant. */
  next: null | TaskRecord;
}

/** The row sets the one query returns. `SelectionRows` supplies `live`/`marked`/`ancestors`. */
interface BoardRows extends SelectionRows {
  tally: TaskTallyRow[];
  inProgress: TaskRecord[];
  /** Every row `blocked_by` points at, so `openBlockers` never has to assume a missing one is
   * unfinished — the set `withBlockers` fetches, gathered inside the transaction instead. */
  blockers: TaskRecord[];
  openQuestions: TaskRecord[];
  questioned: TaskRecord[];
  /** Attachment REFS only, for every message the live tasks were filed from — a message row also
   *  carries its whole text, and none of it is wanted here. */
  messages: MessageAttachments[];
  /** The attachment rows those refs point at, bytes excluded (`OMIT data`). */
  attachments: AttachmentMeta[];
  notes: ClaudeNoteRecord[];
  unprocessed: { count: number }[];
  triaging: { count: number }[];
}

/**
 * `BEGIN`/`COMMIT` around reads is what buys the single instant: SurrealDB answers every statement
 * in a transaction from one snapshot, so the tallies cannot count a task the list below it misses.
 * It is read-only — no statement here writes — and the whole thing is ONE round trip.
 */
const BOARD_QUERY = `
BEGIN;
${SELECTION_FOREST_STATEMENTS}
LET $tally = (${TALLY_QUERY});
LET $inProgress = (${IN_PROGRESS_QUERY});
LET $blockRefs = array::distinct(array::flatten(array::concat($live, $marked, $ancestors).map(|$t| $t.blocked_by ?? []))).filter(|$b| $b != NONE);
LET $blockers = (SELECT * OMIT embedding FROM $blockRefs);
LET $openQuestions = (${OPEN_QUESTIONS_QUERY});
LET $questioned = (${QUESTIONED_TASKS_QUERY});
LET $msgRefs = array::distinct(array::flatten($live.map(|$t| $t.messages ?? []))).filter(|$m| $m != NONE);
LET $messages = (SELECT id, attachments FROM $msgRefs);
LET $attRefs = array::distinct(array::flatten($messages.map(|$m| $m.attachments ?? []))).filter(|$a| $a != NONE);
LET $attachments = (SELECT * OMIT data FROM $attRefs);
LET $notes = (${ANSWERED_UNACKNOWLEDGED_NOTES_QUERY});
LET $unprocessed = (${UNPROCESSED_COUNT_QUERY});
LET $triaging = (${TRIAGING_COUNT_QUERY});
RETURN {
  live: $live, marked: $marked, ancestors: $ancestors, tally: $tally, inProgress: $inProgress,
  blockers: $blockers, openQuestions: $openQuestions, questioned: $questioned, notes: $notes,
  messages: $messages, attachments: $attachments,
  unprocessed: $unprocessed, triaging: $triaging
};
COMMIT;`;

/** How many resolved-but-unacknowledged questions the board renders before saying "and N more". */
export const ANSWERED_QUESTIONS_PAGE = 20;

/**
 * EVERY ROW SET THE FOLD NEEDS, OR AN ERROR — never a quiet empty list.
 *
 * USER REPORT, 2026-09-18: "again, no 30 tasks" — every tile on a board pointed at a tracker
 * holding 32 unfinished tasks read 0, and the task list read empty, until the window was reloaded.
 * Reading the whole board in one transaction (this file) put every list behind ONE answer, and each
 * list was then taken with a `?? []`: an answer that came back without them — a rolled-back
 * transaction, a reconnect that lost the session's database, a slot shape the driver did not fill —
 * folded into a perfectly healthy-looking board of zeros. Eleven separate reads could not do that;
 * one of them would have thrown.
 *
 * So the shape is CHECKED, and a missing set is an error the board surfaces as its own (see
 * `getBoardData` → `BoardSnapshot.error`) rather than a number. An empty ARRAY is still perfectly
 * legal — that is a tracker with nothing in it, and it is the one thing a fold may see as zero.
 */
const ROW_SETS = [
  'live',
  'marked',
  'ancestors',
  'tally',
  'inProgress',
  'blockers',
  'openQuestions',
  'questioned',
  'messages',
  'attachments',
  'notes',
  'unprocessed',
  'triaging',
] as const;

function assertRowSets(rows: BoardRows): void {
  const record = rows as unknown as Record<string, unknown>;
  const missing = ROW_SETS.filter(key => !Array.isArray(record[key]));
  if (missing.length === 0) return;
  throw new Error(
    `readBoard: the board query answered without ${missing.join(', ')} — the tracker was not read, ` +
      'and painting this as an empty board would claim the project has no tasks',
  );
}

export async function readBoard(
  db: Surreal,
  answeredPage = ANSWERED_QUESTIONS_PAGE,
): Promise<BoardRead> {
  const results = await db.query(BOARD_QUERY);
  // The `RETURN` is the only statement that answers with anything; every `LET` before it fills a
  // slot with null, and `BEGIN`/`COMMIT` fill one each.
  const rows = results.find(r => r !== null && typeof r === 'object' && 'tally' in r) as
    | BoardRows
    | undefined;
  if (!rows) throw new Error('readBoard: the board query returned no result object');
  assertRowSets(rows);

  const forest = assembleSelectionForest(rows);
  // No `?? []` past this line: `assertRowSets` has already established every set is an array, and a
  // second fallback would only re-open the hole it exists to close.
  return {
    counts: foldCounts(rows.tally, rows.live, rows.blockers),
    unprocessed: rows.unprocessed[0]?.count ?? 0,
    triaging: rows.triaging[0]?.count ?? 0,
    tasks: dedupeById(rows.live),
    attachments: foldTaskAttachments(rows.live, rows.messages, rows.attachments),
    questions: foldOpenQuestions(rows.openQuestions),
    answered: foldAnsweredUnacknowledged(rows.questioned, answeredPage),
    notes: rows.notes,
    resume: pickActiveTask(rows.inProgress),
    next: foldNextLeaf(forest, rows.blockers),
  };
}
