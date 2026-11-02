import type { RecordId, Surreal } from 'surrealdb';
import type { AttachmentMeta } from './attachments.ts';
import type {
  InboxMessageRow,
  MessageProvenance,
  ParkedFindingRow,
  ResolvedFindingRow,
  TaskOrigin,
} from './messages.ts';
import type { ClaudeNoteRecord, TaskRecord } from './schema.ts';
import { foldTaskAttachments } from './attachments.ts';
import {
  foldTaskMessages,
  foldTaskOrigins,
  INBOX_QUERY,
  PARKED_FINDINGS_QUERY,
  RESOLVED_FINDINGS_QUERY,
  FULFILLED_COUNT_QUERY,
  TRIAGING_COUNT_QUERY,
  UNFULFILLED_COUNT_QUERY,
  UNPROCESSED_COUNT_QUERY,
} from './messages.ts';
import { ANSWERED_UNACKNOWLEDGED_NOTES_QUERY } from './notes.ts';
import {
  FINDING_SETTINGS_QUERY,
  type FindingSettings,
  foldFindingSettings,
} from './settings.ts';
import {
  type AnsweredQuestion,
  assembleSelectionForest,
  dedupeById,
  FINISHED_CHILDREN_QUERY,
  foldAnsweredByUser,
  foldAnsweredUnacknowledged,
  foldCounts,
  foldFinishedChildren,
  foldNextLeaf,
  foldOpenQuestions,
  foldServeOrder,
  IN_PROGRESS_QUERY,
  OPEN_QUESTIONS_QUERY,
  type OpenQuestion,
  pickActiveTask,
  QUESTIONED_TASKS_QUERY,
  SELECTION_FOREST_STATEMENTS,
  type SelectionRows,
  type ServeOrder,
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
  /** User messages triaged but not yet fulfilled. */
  unfulfilled: number;
  /** All-time fulfilled user messages. */
  fulfilled: number;
  /** Every live task, the list the board paints — `listActiveTasks`' set, from the same instant. */
  tasks: TaskRecord[];
  /**
   * The files each live task carries, by `task.id.toString()`, in capture order and WITHOUT their
   * bytes — `attachmentsForTask`'s set for every row at once. A task with no attachments is absent
   * from the map, which is the vast majority of them.
   */
  attachments: Map<string, AttachmentMeta[]>;
  /**
   * The messages each live task was FILED FROM, by `task.id.toString()`, oldest first —
   * `getMessagesForTask`'s set for every row at once, and the provenance the task card shows. A
   * task filed from no message is absent from the map.
   */
  messages: Map<string, MessageProvenance[]>;
  /** Whether each live task came from the user or from Claude (`foldTaskOrigins`), by
   *  `task.id.toString()`. Every live task is present. */
  origins: Map<string, TaskOrigin>;
  questions: OpenQuestion[];
  answered: { page: AnsweredQuestion[]; total: number };
  /** Every question the user answered, newest answer first (`foldAnsweredByUser`). */
  answeredByUser: AnsweredQuestion[];
  notes: ClaudeNoteRecord[];
  /** Findings a worker parked that wait for the user's approval (`listParkedFindings`' set), oldest
   *  first, each with the one-liner of the task it was found during. */
  findings: ParkedFindingRow[];
  /** Findings already approved or dismissed, newest decision first — the Findings tab's audit list. */
  resolvedFindings: ResolvedFindingRow[];
  /** Autoaccept and the capture policy (`readFindingSettings`), from the same instant. */
  findingSettings: FindingSettings;
  /** Every untriaged message the user can still change (`INBOX_QUERY`), oldest first. */
  inbox: InboxMessageRow[];
  /** The files each inbox message carries, by `message.id.toString()`, in capture order and
   *  without their bytes. A message with none is absent. */
  inboxAttachments: Map<string, AttachmentMeta[]>;
  /** The messages each note's task was filed from, by `task.id.toString()` — the question the user
   *  asked, shown above Claude's answer. Finished tasks included; a task filed from none is absent. */
  noteMessages: Map<string, MessageProvenance[]>;
  /** Every attachment row this read touched, bytes excluded, by `id.toString()` — resolves the refs
   *  on note messages and on answered questions. */
  files: Map<string, AttachmentMeta>;
  /**
   * EVERY TASK ROW THIS READ TOUCHED, by `id.toString()` — the live set, the priority-marked set,
   * the whole ancestor closure above them, every blocker they point at and every task they name
   * in `related_to`.
   *
   * It exists so a relation can be RESOLVED rather than printed as a bare id: the parent a live
   * task names is usually not itself live (an umbrella parent sits in `$ancestors`), and a blocker
   * is fetched into `$blockers` precisely so `openBlockers` never has to guess at a missing row.
   * Both are already on this snapshot; keying them is the whole cost, and it keeps the relation
   * fold inside the ONE instant everything else here describes.
   */
  related: Map<string, TaskRecord>;
  /** How many done or archived children each live task has, by `id.toString()`; a task with none
   *  is absent. The other half of a row's `done/total` subtask count (`relationsOf`). */
  finishedChildren: Map<string, number>;
  /** `activeTask`: the in-progress row a lane would resume, leaf before umbrella parent. */
  resume: null | TaskRecord;
  /** `nextLeaf`: what the router would serve, walked over the forest read in this same instant. */
  next: null | TaskRecord;
  /** `foldServeOrder`: the order the router will serve the whole forest in, over this same read. */
  serveOrder: ServeOrder;
}

/** The row sets the one query returns. `SelectionRows` supplies `live`/`marked`/`ancestors`. */
interface BoardRows extends SelectionRows {
  tally: TaskTallyRow[];
  inProgress: TaskRecord[];
  /** Every row `blocked_by` points at, so `openBlockers` never has to assume a missing one is
   * unfinished — the set `withBlockers` fetches, gathered inside the transaction instead. */
  blockers: TaskRecord[];
  /** Every row a live task's `related_to` points at, so the card can name each link it counts. */
  relatedTo: TaskRecord[];
  /** `FINISHED_CHILDREN_QUERY` over the live set. */
  finishedChildren: { parent: RecordId<'task'>; count: number }[];
  openQuestions: TaskRecord[];
  questioned: TaskRecord[];
  /**
   * Every message the live tasks were filed from: the attachment refs the file walk needs, AND the
   * text itself, which the task card shows as the task's provenance (`foldTaskMessages`). Their
   * ANCESTORS' messages too, with `author`: a child filed from none takes its parent's origin
   * (`foldTaskOrigins`).
   *
   * The text used to be omitted here on purpose — this walk only wanted the refs. It is read now
   * because the board has a second reader for it, and reading it costs nothing extra: these rows
   * were already being fetched, in this same transaction, by id. `data` stays out (that is the
   * `$attachments` select below) — the bytes are the expensive part, not the prose.
   */
  messages: MessageProvenance[];
  /** The attachment rows those refs point at, bytes excluded (`OMIT data`). */
  attachments: AttachmentMeta[];
  notes: ClaudeNoteRecord[];
  /** Each note's task (`id`, `messages` only), finished or not, so its question can be shown. */
  noteTasks: TaskRecord[];
  findings: ParkedFindingRow[];
  resolvedFindings: ResolvedFindingRow[];
  findingSettings: { id: RecordId; value: string }[];
  inbox: InboxMessageRow[];
  unprocessed: { count: number }[];
  triaging: { count: number }[];
  unfulfilled: { count: number }[];
  fulfilled: { count: number }[];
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
LET $relatedRefs = array::distinct(array::flatten($live.map(|$t| $t.related_to ?? []))).filter(|$r| $r != NONE);
LET $relatedTo = (SELECT * OMIT embedding FROM $relatedRefs);
LET $liveIds = $live.map(|$t| $t.id);
LET $finishedChildren = (${FINISHED_CHILDREN_QUERY('$liveIds')});
LET $openQuestions = (${OPEN_QUESTIONS_QUERY});
LET $questioned = (${QUESTIONED_TASKS_QUERY});
LET $notes = (${ANSWERED_UNACKNOWLEDGED_NOTES_QUERY});
LET $noteTaskRefs = array::distinct($notes.map(|$n| $n.task)).filter(|$t| $t != NONE);
LET $noteTasks = (SELECT id, messages FROM $noteTaskRefs);
LET $msgRefs = array::distinct(array::flatten(array::concat($live, $ancestors, $noteTasks).map(|$t| $t.messages ?? []))).filter(|$m| $m != NONE);
LET $messages = (SELECT id, attachments, author, text, context, created_at, processed_at FROM $msgRefs);
LET $inbox = (${INBOX_QUERY});
LET $answerAtt = array::flatten(array::flatten(array::concat($live, $ancestors, $questioned).map(|$t| ($t.questions ?? []).map(|$q| $q.attachments ?? []))));
LET $taskAtt = array::flatten(array::concat($live, $ancestors).map(|$t| $t.attachments ?? []));
LET $attRefs = array::distinct(array::concat(array::flatten(array::concat($messages, $inbox).map(|$m| $m.attachments ?? [])), $answerAtt, $taskAtt)).filter(|$a| $a != NONE);
LET $attachments = (SELECT * OMIT data FROM $attRefs);
LET $findings = (${PARKED_FINDINGS_QUERY});
LET $resolvedFindings = (${RESOLVED_FINDINGS_QUERY});
LET $findingSettings = (${FINDING_SETTINGS_QUERY});
LET $unprocessed = (${UNPROCESSED_COUNT_QUERY});
LET $triaging = (${TRIAGING_COUNT_QUERY});
LET $unfulfilled = (${UNFULFILLED_COUNT_QUERY});
LET $fulfilled = (${FULFILLED_COUNT_QUERY});
RETURN {
  live: $live, marked: $marked, ancestors: $ancestors, tally: $tally, inProgress: $inProgress,
  blockers: $blockers, relatedTo: $relatedTo, finishedChildren: $finishedChildren, openQuestions: $openQuestions, questioned: $questioned, notes: $notes, noteTasks: $noteTasks,
  messages: $messages, attachments: $attachments,
  findings: $findings, resolvedFindings: $resolvedFindings, findingSettings: $findingSettings,
  inbox: $inbox,
  unprocessed: $unprocessed, triaging: $triaging, unfulfilled: $unfulfilled, fulfilled: $fulfilled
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
  'relatedTo',
  'finishedChildren',
  'openQuestions',
  'questioned',
  'messages',
  'attachments',
  'notes',
  'noteTasks',
  'findings',
  'resolvedFindings',
  'findingSettings',
  'inbox',
  'unprocessed',
  'triaging',
  'unfulfilled',
  'fulfilled',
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

/** Several row sets folded into one lookup by `id.toString()`. Later sets never overwrite an
 *  earlier row: the sets overlap (a blocker is often live too) and they are the SAME row, read in
 *  the same transaction, so which copy wins is not a choice worth making twice. */
function keyById(sets: TaskRecord[][]): Map<string, TaskRecord> {
  const byId = new Map<string, TaskRecord>();
  for (const set of sets)
    for (const task of set) {
      const key = task.id.toString();
      if (!byId.has(key)) byId.set(key, task);
    }
  return byId;
}

/** Each message's attachment rows, in its own `attachments` order; a message with none is absent. */
function foldMessageAttachments(
  messages: InboxMessageRow[],
  attachments: AttachmentMeta[],
): Map<string, AttachmentMeta[]> {
  const byId = new Map(attachments.map(row => [row.id.toString(), row]));
  const found = new Map<string, AttachmentMeta[]>();
  for (const message of messages) {
    const rows = (message.attachments ?? []).flatMap(ref => byId.get(ref.toString()) ?? []);
    if (rows.length > 0) found.set(message.id.toString(), rows);
  }
  return found;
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
    unfulfilled: rows.unfulfilled[0]?.count ?? 0,
    fulfilled: rows.fulfilled[0]?.count ?? 0,
    tasks: dedupeById(rows.live),
    attachments: foldTaskAttachments(rows.live, rows.messages, rows.attachments),
    messages: foldTaskMessages(rows.live, rows.messages),
    origins: foldTaskOrigins([...rows.live, ...rows.ancestors], rows.messages),
    questions: foldOpenQuestions(rows.openQuestions),
    answered: foldAnsweredUnacknowledged(rows.questioned, answeredPage),
    answeredByUser: foldAnsweredByUser(rows.questioned),
    notes: rows.notes,
    findings: rows.findings,
    resolvedFindings: rows.resolvedFindings,
    findingSettings: foldFindingSettings(rows.findingSettings),
    inbox: rows.inbox,
    inboxAttachments: foldMessageAttachments(rows.inbox, rows.attachments),
    noteMessages: foldTaskMessages(rows.noteTasks, rows.messages),
    files: new Map(rows.attachments.map(row => [row.id.toString(), row])),
    related: keyById([rows.live, rows.marked, rows.ancestors, rows.blockers, rows.relatedTo]),
    finishedChildren: foldFinishedChildren(rows.finishedChildren),
    resume: pickActiveTask(rows.inProgress),
    next: foldNextLeaf(forest, rows.blockers),
    serveOrder: foldServeOrder(forest, rows.blockers),
  };
}
