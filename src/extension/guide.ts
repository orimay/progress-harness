/**
 * Bridge to the tracker, running IN-PROCESS.
 *
 * The tracker now lives at `src/tracker/` and answers through `TrackerRuntime.call()`: the same
 * vendored `main()` with `process.argv`/`stdin`/`exit` injected (see runtime.ts). No subprocess,
 * no bundled CLI, no `node_modules` move — the extension host IS the CLI process.
 */
import type { RecordId, Surreal } from 'surrealdb';
import type { GuideCounts } from '../engine/core.ts';
import type {
  BoardFinding,
  BoardFindingSettings,
  BoardFinishedTask,
  BoardResolvedFinding,
  BoardInboxMessage,
  BoardNote,
  BoardAnsweredQuestion,
  BoardQuestion,
  BoardTask,
  BoardTaskLink,
  BoardTaskRef,
} from '../shared/protocol.ts';
import type { TaskRecord } from '../tracker/db/schema.ts';
import { type BoardRead, readBoard } from '../tracker/db/board-read.ts';
import { inboxState, type ParkedFindingRow } from '../tracker/db/messages.ts';
import { shortId } from '../tracker/db/schema.ts';
import { type FinishedTaskRow, readFinishedTasks } from '../tracker/db/finished-tasks.ts';
import { readTask } from '../tracker/db/task-read.ts';
import {
  hasOpenQuestion,
  isDeferred,
  openBlockers,
  type ServeOrder,
} from '../tracker/db/tasks.ts';
import { taskNotes } from '../tracker/dx-notes.ts';
import { type LifecycleEvent, TrackerRuntime } from '../tracker/runtime.ts';
import { BOARD_TABLES, type TableWatch, watchTables } from '../tracker/watch.ts';
import { parseEntry } from './activity.ts';
import { isRoutineLogEntry } from '../shared/log-noise.ts';
import { startupMark } from './startup-timing.ts';

export class GuideError extends Error {
  constructor(
    message: string,
    readonly code: number,
    readonly output: string,
  ) {
    super(message);
  }
}

/**
 * ONE RUNTIME PER OPEN FOLDER, keyed by its absolute root. A window can keep several tracker
 * folders working side by side, so opening one must never dispose another's connection: each
 * folder's lanes and board watch hold LIVE subscriptions on their own runtime.
 */
const runtimes = new Map<string, TrackerRuntime>();
/** The folder the board is looking at — the default for a caller that names no root. */
let activeRoot: null | string = null;
/** Connection watchers across every runtime — see `observeGuideConnection`. */
let connectionObservers: ((event: LifecycleEvent, root: string) => void)[] = [];
const unbindRuntimeObservers = new Map<string, () => void>();

/** The runtime for `root`, created (and its connection events fanned out) on first use. */
function runtimeFor(root: string): TrackerRuntime {
  const held = runtimes.get(root);
  if (held) return held;
  const made = new TrackerRuntime(root);
  runtimes.set(root, made);
  unbindRuntimeObservers.set(
    root,
    made.observe(event => {
      for (const observer of connectionObservers) observer(event, root);
    }),
  );
  return made;
}

/** The runtime a call without a root means: the active folder's, or none before one is set. */
function runtimeOf(root: string | undefined): null | TrackerRuntime {
  const target = root ?? activeRoot;
  return target === null ? null : runtimeFor(target);
}

/**
 * Watch every folder's connection transitions, told WHICH folder moved. The event a caller acts on
 * is `reopened`: that folder's client was replaced, so any LIVE subscription it holds is dead and
 * it has to re-take it. Returns the unsubscribe.
 */
export function observeGuideConnection(
  listener: (event: LifecycleEvent, root: string) => void,
): () => void {
  connectionObservers.push(listener);
  return () => {
    connectionObservers = connectionObservers.filter(o => o !== listener);
  };
}

/** Make `root` the folder a root-less call reaches, opening its runtime. Never closes another. */
export function setGuideRuntime(root: string): void {
  activeRoot = root;
  runtimeFor(root);
}

/** Close ONE folder's tracker connection — the folder was closed, not merely switched away from. */
function disposeGuideRuntime(root: string): void {
  const held = runtimes.get(root);
  if (!held) return;
  unbindRuntimeObservers.get(root)?.();
  unbindRuntimeObservers.delete(root);
  runtimes.delete(root);
  void held.dispose().catch(() => undefined);
}

/** Convenience alias for the extension host's activation; `setGuideRuntime` is the real entry. */
export function setEmbeddedCli(_extensionRoot: string | undefined): void {
  /* In-process since the vendoring — kept for compat with callers that used to point at the CLI. */
}

/** Legacy alias kept for compat: the tracker has no external command now. */
export function resolveGuideCmd(cwd?: string): { cmd: string; root: string } {
  return { cmd: 'in-process tracker', root: cwd ?? activeRoot ?? process.cwd() };
}

/** Tear down every folder's tracker connection; safe to call more than once. */
export function disposeGuide(): void {
  for (const root of [...runtimes.keys()]) disposeGuideRuntime(root);
  activeRoot = null;
}

/**
 * A folder's tracker connection itself, for the few callers that need to run their own query (the
 * triage supervisor's LIVE SELECT). `root` defaults to the active folder; throws when there is
 * none yet — a caller that gets an error here should retry rather than open a connection of its
 * own: a second connection would mean a second daemon client on the same store.
 */
export function connectGuide(root?: string): Promise<Surreal> {
  const runtime = runtimeOf(root);
  if (!runtime) return Promise.reject(new GuideError('guide runtime not configured', 2, ''));
  return runtime.connect();
}

export interface BoardData {
  counts: GuideCounts | null;
  tasks: BoardTask[];
  questions: BoardQuestion[];
  /** Every question the user answered, newest answer first. Absent when the tracker was not read. */
  answeredQuestions?: BoardAnsweredQuestion[];
  /** Answered-but-unacknowledged Mechanism B notes — what the user still has to clear. */
  notes: BoardNote[];
  /** Parked findings waiting for the user's approval. */
  findings: BoardFinding[];
  /** Decided findings, newest first. Absent when the tracker was not read. */
  resolvedFindings?: BoardResolvedFinding[];
  /** Absent when the tracker was not read. */
  findingSettings?: BoardFindingSettings;
  /** Untriaged messages for the Tasks view. Absent when the tracker was not read. */
  inbox?: BoardInboxMessage[];
  liveLane: null | string;
  /**
   * The ONE task the task lane would serve next — `pickServable`'s answer, not `nextLeaf`'s.
   *
   * IT MUST INCLUDE THE RESUME HALF. The lane serves an already-`in_progress` task BEFORE any open
   * leaf (`task-supervisor.ts`), so a board that asked `nextLeaf` alone named the wrong row
   * whenever a task was in progress: the user saw "Continue work on <some other task>" beside a
   * task the tracker was holding, and nothing said the button would in fact resume that one.
   *
   * `resuming` is that distinction, for the button's own wording — picking work up where it was
   * cut off is not the same promise as starting something new.
   */
  nextTask: null | { id: string; summary: string; resuming: boolean };
  /**
   * The workers' OWN progress lines for the tasks that are live right now — `work_log` exactly as
   * the tracker stores it, per task. It costs no extra read: these rows are the ones `tasks` is
   * built from. The activity feed folds them in (see `extension/activity.ts`); the webview never
   * receives the raw arrays.
   */
  workLogs: { taskId: string; entries: string[] }[];
  /** Why the board came back offline/empty, when it did. Null = healthy (or no runtime yet). */
  error?: null | string;
}

/** Map a tracker task state onto the board's compact domain. `questions`/`feedback` park a task. */
function boardState(state: TaskRecord['state']): BoardTask['state'] {
  switch (state) {
    case 'archived':
    case 'done':
      return 'done';
    case 'feedback':
    case 'questions':
      return 'blocked';
    case 'in_progress':
      return 'in_progress';
    // Never folded into `open` by the `default` below: an awaiting-validation task must not read as
    // work waiting to be picked up (nobody should start it — the validate lane alone opens it, and
    // read-only at that), and it must not read as done either. It is its own row.
    case 'validating':
      return 'validating';
    default:
      return 'open';
  }
}

/**
 * A task's context notes for the board — absent, never an empty array, when it carries none.
 *
 * The distinction is the one every other nullable field on this snapshot makes: the task view
 * renders a section for `notes` and must not paint an empty "Context added (0)" heading on the
 * thousands of tasks nobody has enriched.
 */
function notesOf(task: TaskRecord): BoardTask['notes'] {
  const notes = taskNotes(task.dx_notes);
  return notes.length > 0 ? notes : undefined;
}

/**
 * A task's work log for the board — every entry, whole, oldest first; absent when there is none,
 * for the same reason `notesOf` is. Split by the activity feed's own `parseEntry`, so a line reads
 * as the same kind here and in the feed.
 */
function workLogOf(task: TaskRecord): BoardTask['workLog'] {
  const log = task.work_log ?? [];
  return log.length > 0
    ? log.map(e => (isRoutineLogEntry(e) ? { ...parseEntry(e), routine: true } : parseEntry(e)))
    : undefined;
}

/**
 * A task's or an inbox message's attachments for the board — absent, never an empty array, for the same reason `notesOf`
 * is, and WITHOUT the bytes, which `readBoard` never read.
 *
 * The description is trimmed to `undefined` when it is blank: an attachment nobody has opened and
 * one described with whitespace are the same state, and the card says that state in words.
 */
function attachmentsOf(
  owner: { id: RecordId },
  byOwner: BoardRead['attachments'],
): BoardTask['attachments'] {
  const rows = byOwner.get(owner.id.toString()) ?? [];
  if (rows.length === 0) return undefined;
  return rows.map(row => ({
    id: shortId(row.id),
    name: row.name,
    mime: row.mime,
    size: row.size,
    description: row.description?.trim() || undefined,
  }));
}

/** Attachment refs resolved against the board's file rows, in ref order — absent, never empty. */
function filesOf(
  refs: { toString(): string }[],
  files: BoardRead['files'],
): BoardTask['attachments'] {
  const rows = refs.flatMap(ref => files.get(ref.toString()) ?? []);
  if (rows.length === 0) return undefined;
  return rows.map(row => ({
    id: shortId(row.id),
    name: row.name,
    mime: row.mime,
    size: row.size,
    description: row.description?.trim() || undefined,
  }));
}

/**
 * Files the task points at — on its messages, its answers, its own notes — whose rows are gone.
 * `attachmentsOf` skips them; a question card names them by id so the context it was asked in does
 * not silently shrink. Absent, never empty.
 */
function missingAttachmentsOf(task: TaskRecord, board: BoardRead): string[] | undefined {
  const refs = [
    ...(board.messages.get(task.id.toString()) ?? []).flatMap(m => m.attachments ?? []),
    ...(task.questions ?? []).flatMap(q => q.attachments ?? []),
    ...(task.attachments ?? []),
  ];
  const missing = [...new Set(refs.filter(ref => !board.files.has(ref.toString())).map(ref => shortId(ref)))];
  return missing.length > 0 ? missing : undefined;
}

/**
 * A task's ORIGINATING MESSAGES for the board — absent, never an empty array, for the same reason
 * `notesOf` is.
 *
 * The text goes over WHOLE. Every other prose field on this snapshot is carried in full too, and
 * the ask is the one a completion is judged against: clipping it here would put the board and the
 * terminal (`messageRowFull`, which fences the body precisely so it is never truncated) into
 * disagreement about what was asked for. The card decides how much of it to show at rest.
 *
 * `triaged` is `processed_at`'s PRESENCE, not its value: the card says which of the two states a
 * message is in, and the stamp itself would only invite it to be read as a second "when".
 */
function messagesOf(owner: { id: RecordId }, byTask: BoardRead['messages']): BoardTask['messages'] {
  const rows = byTask.get(owner.id.toString()) ?? [];
  if (rows.length === 0) return undefined;
  return rows.map(row => ({
    id: shortId(row.id),
    text: row.text,
    createdAt: row.created_at?.toString(),
    triaged: !!row.processed_at,
    contextCount: row.context?.length || undefined,
  }));
}

/**
 * A task's OWN questions for the board — open and resolved alike, in the stored order, and absent
 * rather than empty when it carries none (same rule as `notesOf`).
 *
 * UNFILTERED on purpose, and it is now the ONLY place a resolved question is readable on the
 * board: `questions` is the open queue addressed to the user, and a question they have answered
 * leaves it. The snapshot used to carry a second, capped feed of unacknowledged resolutions too —
 * that list is gone (user ruling, 2026-09-22: their own past answers are not something to
 * acknowledge), so this per-task list is what a later reader of the work goes to. It costs no
 * extra read: `questions` arrives with the row.
 */
function questionsOf(task: TaskRecord): BoardTask['questions'] {
  const questions = task.questions ?? [];
  if (questions.length === 0) return undefined;
  return questions.map(q => ({
    id: q.id,
    ask: q.ask,
    summary: q.summary,
    verify: q.verify,
    askedAt: q.asked_at?.toString(),
    answer: q.answer,
    answeredAt: q.answered_at?.toString(),
    settled: q.settled,
    settledBy: q.settled_by,
    answerRetractedTo: q.answer_retracted_to,
    answerRetractedBy: q.answer_retracted_by,
  }));
}

/**
 * WHAT A TASK IS PART OF, WHAT IS LEFT UNDER IT, AND WHAT IT IS WAITING ON — the three relations
 * the board could not say, folded off rows the snapshot already carries.
 *
 * The tracker has always known all of it (`{"page":"show"}` prints the parent, the subtask list and
 * the blockers), and `readBoard` has always READ all of it — the parent chain lands in `$ancestors`
 * and every blocker in `$blockers`. Nothing here queries: `related` is that set keyed by id and
 * `live` is the board's own list, so the relations describe the same instant as every other number
 * on the snapshot rather than a second, later read of the same tracker.
 *
 * Exported for its own test, and pure for the same reason: it is the half of this file that has a
 * rule in it, and a rule nobody can run on a fixture only gets checked by opening a browser.
 */
export function relationsOf(
  live: TaskRecord[],
  related: Map<string, TaskRecord>,
  finishedChildren: Map<string, number>,
): Map<string, Pick<BoardTask, 'ancestors' | 'blockedBy' | 'children' | 'links' | 'parent' | 'subtasks' | 'subtasksTotal'>> {
  // UNFINISHED CHILDREN, counted over `live` and nothing else. Every state in that set is still
  // work, so "is a child of this task and is in it" IS "is an unfinished child" — no state test of
  // its own, and no way for the two to come to disagree about what unfinished means.
  const openChildren = new Map<string, BoardTaskRef[]>();
  for (const task of live) {
    const parent = task.parent?.toString();
    if (!parent) continue;
    const short = shortId(task.id);
    const siblings = openChildren.get(parent) ?? [];
    siblings.push({ id: short, summary: task.summary || task.title || short });
    openChildren.set(parent, siblings);
  }

  const out = new Map<string, Pick<BoardTask, 'ancestors' | 'blockedBy' | 'children' | 'links' | 'parent' | 'subtasks' | 'subtasksTotal'>>();
  for (const task of live) {
    const parent = task.parent;
    // An edge whose row was NOT read is still an edge, and still worth saying: `ref` falls back to
    // the id, so a parent outside this read reads as `part of <id>` rather than vanishing.
    const blockedBy = openBlockers(task, related).map(id => ref(id, related));
    const subtasks = openChildren.get(task.id.toString());
    // ABSENT, not `undefined` under a key — every other optional field on `BoardTask` is built
    // this way, and the delta diff compares tasks by their JSON.
    const relations: Pick<BoardTask, 'ancestors' | 'blockedBy' | 'children' | 'links' | 'parent' | 'subtasks' | 'subtasksTotal'> = {};
    if (parent) {
      relations.parent = ref(parent, related);
      // Up through `related`, which holds every ancestor of a live row; a step not read ends it.
      const ancestors: string[] = [];
      for (let up: RecordId<'task'> | undefined = parent; up && ancestors.length <= related.size; ) {
        ancestors.push(shortId(up));
        up = related.get(up.toString())?.parent;
      }
      relations.ancestors = ancestors;
    }
    if (subtasks) {
      relations.children = subtasks.length;
      relations.subtasks = subtasks;
    }
    // Finished children are not in `live`; the read counted them for us.
    const total = (subtasks?.length ?? 0) + (finishedChildren.get(task.id.toString()) ?? 0);
    if (total > 0) relations.subtasksTotal = total;
    if (blockedBy.length > 0) relations.blockedBy = blockedBy;
    // EVERY edge `linked` counts, finished ends included: the pill says how many there are, and
    // this is what lets the card name and open each one.
    const links: BoardTaskLink[] = [
      ...(task.blocked_by ?? []).map(id => linkOf(id, 'blocker', related)),
      ...(task.related_to ?? []).map(id => linkOf(id, 'related', related)),
    ];
    if (links.length > 0) relations.links = links;
    out.set(task.id.toString(), relations);
  }
  return out;
}

/**
 * WHEN A DONE TASK FINISHED: its `completed_at`, or — for a row finished before the tracker stamped
 * that — its last write, which on a done row is normally the completion itself.
 */
export function completionOf(task: Pick<FinishedTaskRow, 'completed_at' | 'updated_at'>): string | undefined {
  return (task.completed_at ?? task.updated_at)?.toString();
}

/** One page of the done tasks in the folder's tracker, from `offset`, as the All tasks tab paints
 *  them — plus how many there are in all. */
export async function getFinishedTasks(
  archived: boolean,
  offset = 0,
  root?: string,
): Promise<{ tasks: BoardFinishedTask[]; total: number }> {
  const { tasks, total, origins } = await readFinishedTasks(await connectGuide(root), { archived, offset });
  return { tasks: tasks.map(t => finishedTaskOf(t, origins)), total };
}

function finishedTaskOf(task: FinishedTaskRow, origins: Map<string, 'claude' | 'user'>): BoardFinishedTask {
  const row: BoardFinishedTask = {
    id: shortId(task.id),
    ask: task.title,
    origin: origins.get(task.id.toString()) ?? 'claude',
  };
  if (task.summary) row.summary = task.summary;
  if (task.created_at) row.createdAt = task.created_at.toString();
  const completedAt = completionOf(task);
  if (completedAt) row.completedAt = completedAt;
  if (task.parent) row.parent = shortId(task.parent);
  if (task.state === 'archived') row.archived = true;
  return row;
}

/** One end of a relation, named. Falls back through `summary` → `title` → the id itself, so the
 *  chip that paints it always has a word in it. */
function ref(id: RecordId<'task'>, related: Map<string, TaskRecord>): BoardTaskRef {
  const task = related.get(id.toString());
  const short = shortId(id);
  return { id: short, summary: task?.summary || task?.title || short };
}

function linkOf(id: RecordId<'task'>, kind: BoardTaskLink['kind'], related: Map<string, TaskRecord>): BoardTaskLink {
  const state = related.get(id.toString())?.state;
  return { ...ref(id, related), kind, ...(state === 'done' || state === 'archived' ? { done: true as const } : {}) };
}

/** Sort the board's task list the way the gate would serve it: running work, then open
 *  (prioritized first), then parked-on-questions, then done. Stable within a rank. */
function sortTasks(a: BoardTask, b: BoardTask): number {
  // `validating` sorts right behind running work: it is the most recently touched end of the board
  // and the one thing a reader checks for movement, not something to scroll past the backlog for.
  const rank: Record<BoardTask['state'], number> = {
    in_progress: 0,
    validating: 1,
    open: 2,
    blocked: 3,
    done: 4,
  };
  const ra = rank[a.state] - rank[b.state];
  if (ra !== 0) return ra;
  // The EXACT rank, and unmarked LAST — the tracker's own rule is that a marked task and its
  // subtree come before other work, whatever the number is, and `prioritizeTask` appends at
  // `max + 1`, so treating "no mark" as 1 put every rank past 1 behind the unmarked pile.
  const pa = a.rank ?? Infinity;
  const pb = b.rank ?? Infinity;
  if (pa !== pb) return pa - pb;
  return (b.createdAt ?? '').localeCompare(a.createdAt ?? '');
}

/** Where the router will serve `t` (`foldServeOrder`), and whether it is held out of that run. */
function serveFields(t: TaskRecord, serve: ServeOrder | undefined): Pick<BoardTask, 'held' | 'heldBy' | 'ready' | 'serveIndex'> {
  if (!serve) return {};
  const key = t.id.toString();
  const index = serve.order.indexOf(key);
  if (index === -1) return {};
  if (serve.ready.has(key)) return { serveIndex: index, ready: true };
  if (t.state !== 'open') return { serveIndex: index };
  if (serve.served.has(key)) return { serveIndex: index, ready: false };
  const hold = serve.holds.get(key);
  const heldBy = hold && {
    id: shortId(hold.by.id),
    summary: hold.by.summary || hold.by.title,
    via: hold.via,
    why: hold.why,
  };
  return { serveIndex: index, held: true, ready: false, ...(heldBy ? { heldBy } : {}) };
}

/**
 * A board with NOTHING on it — no work, no history, no queue. The one reading that cannot be told
 * apart from a read taken by a connection that lost its root session, and therefore the one
 * reading worth a second question before it is painted (see `getBoardData`).
 *
 * `done` is in here deliberately: it is the all-time total, so a tracker anyone has ever finished
 * a task on fails this test and pays nothing. Only a genuinely untouched tracker — or a blinded
 * connection — gets as far as the probe.
 */
function isBlankBoard(board: BoardRead): boolean {
  return (
    board.tasks.length === 0 &&
    board.questions.length === 0 &&
    board.notes.length === 0 &&
    board.answered.total === 0 &&
    board.unprocessed === 0 &&
    board.triaging === 0 &&
    board.counts.remaining === 0 &&
    board.counts.done === 0
  );
}

/** A finding row as the board paints it — shared by the waiting list and the decided one. */
function findingOf(f: ParkedFindingRow): BoardFinding {
  return {
    id: shortId(f.id),
    text: f.text,
    kind: f.finding_kind,
    taskId: f.task_context ? shortId(f.task_context) : undefined,
    taskSummary: f.task_summary || f.task_title || undefined,
    foundAt: f.created_at?.toString(),
    ...(f.finding_held_at ? { held: true } : {}),
    ...(f.finding_note ? { note: f.finding_note } : {}),
  };
}

/**
 * One task as the board paints it. Shared by the live list (`getBoardData`) and the single task a
 * link opens (`getBoardTask`), so both render the same row.
 */
export function boardTaskOf(
  t: TaskRecord,
  // `serveOrder` is absent on a single-task read (`readBoardTask`): a done or archived task has no
  // place in the run.
  board: Pick<BoardRead, 'attachments' | 'messages' | 'origins'> & Partial<Pick<BoardRead, 'serveOrder'>>,
  relations: Map<string, Pick<BoardTask, 'ancestors' | 'blockedBy' | 'children' | 'links' | 'parent' | 'subtasks'>>,
): BoardTask {
  return {
    id: shortId(t.id),
    ask: t.title,
    state: boardState(t.state),
    stateRaw: t.state as BoardTask['stateRaw'],
    summary: t.summary || undefined,
    verify: t.verify,
    why: t.why,
    acs: t.acs,
    tags: t.tags?.length ? t.tags : undefined,
    acsTotal: t.acs?.length ?? 0,
    // WHICH of them are closed, not just how many there are. The tracker has kept this per
    // criterion since the `ac` page existed and the terminal prints it ("Per-AC progress:
    // n/N verified"); the board was the one surface that read the count and dropped the
    // state, so its criteria list could only ever be numbered. Costs no extra read — it
    // comes back on the row.
    acChecks: t.ac_checks?.length
      ? t.ac_checks.map(c => ({ ac: c.ac, checked: c.checked, result: c.result, ...(c.judgement ? { judgement: c.judgement } : {}), ...(c.subtask ? { subtask: c.subtask } : {}) }))
      : undefined,
    research: t.research?.length
      ? t.research.map(r => ({ id: r.id, question: r.question, state: r.state, createdAt: r.created_at, ...(r.state === 'answered' && !r.read ? { unread: true } : {}) }))
      : undefined,
    priority: t.priority !== undefined ? Number(t.priority).toFixed(2) : undefined,
    rank: t.priority !== undefined ? Number(t.priority) : undefined,
    finding: t.finding ? true : undefined,
    ...serveFields(t, board.serveOrder),
    linked: (t.blocked_by?.length ?? 0) + (t.related_to?.length ?? 0),
    files: t.files?.length ?? 0,
    createdAt: t.created_at?.toString(),
    deferred: isDeferred(t)
      ? {
          until: t.deferred_until?.toString(),
          on: t.deferred_on,
          reason: t.deferred_reason,
        }
      : undefined,
    // The context added since the task was filed. It costs no extra read — `dx_notes` comes
    // back with the row (`SELECT * OMIT embedding`) — and it is parsed by the TRACKER's fold,
    // so the board shows the same notes, in the same order, with the same retired and
    // measured-then verdicts as `{"page":"show"}` prints in a terminal.
    notes: notesOf(t),
    // The files the task was filed WITH. Read in the same transaction as everything else on
    // this snapshot, and listed here without their bytes — the card shows what an earlier
    // reader recorded about each one, which is what the describe-once ruling says every
    // later reader should be handed before it re-opens anything.
    attachments: attachmentsOf(t, board.attachments),
    // WHAT THE USER ACTUALLY SAID. The `ask` above is an agent's restatement of this, and
    // until now the board showed only the restatement — the words behind it were readable
    // nowhere but a terminal. Read off the same `$messages` rows the attachment walk above
    // already needed, so it costs no second query.
    messages: messagesOf(t, board.messages),
    origin: board.origins.get(t.id.toString()) ?? 'claude',
    // The decisions this task turned on, whatever state they are in. Read off the same row
    // as everything else here, and rendered by the card in the SAME four states the terminal
    // prints (`questionsBlock` in tracker/display.ts) — so a question means one thing on
    // this board and in a terminal, not two.
    questions: questionsOf(t),
    // What the workers logged on it — the same entries a resume and the validator read. Off
    // the same row, no extra query.
    workLog: workLogOf(t),
    // WHAT THIS TASK IS PART OF, WHAT IS LEFT UNDER IT, AND WHAT IT IS WAITING ON. The board
    // list is flat, so without these a subtask reads as free-standing work, a parent shows no
    // sign that four children stand between it and done, and a task held by `depends` looks
    // identical to one nobody has picked up. Read off rows this same snapshot already
    // carries (`BoardRead.related`) — no extra query, same instant.
    ...(relations.get(t.id.toString()) ?? {}),
  };
}

/**
 * ONE TASK BY ID, in any state — what a link to a done or archived task opens, since the snapshot
 * carries live tasks only. `null` when the tracker holds no such task.
 */
export async function getBoardTask(taskId: string, root?: string): Promise<BoardTask | null> {
  return readBoardTask(await connectGuide(root), taskId);
}

/** `getBoardTask` on a given connection — the half a test can run against `createMemDb`. */
export async function readBoardTask(db: Surreal, taskId: string): Promise<BoardTask | null> {
  const read = await readTask(db, taskId);
  if (!read) return null;
  return boardTaskOf(read.task, read, relationsOf(read.live, read.related, read.finishedChildren));
}

/**
 * The dashboard's read side, straight off the shared runtime connection — one connection, no
 * second daemon and no serialization hop. Question answers written while this is read never block
 * a worker: `runGuide` and `getBoardData` are separate paths on the same tracker connection.
 */
export async function getBoardData(root?: string): Promise<BoardData> {
  const runtime = runtimeOf(root);
  if (!runtime)
    return {
      counts: null,
      tasks: [],
      questions: [],
      notes: [],
      findings: [],
      workLogs: [],
      liveLane: null,
      nextTask: null,
    };
  try {
    const connecting = performance.now();
    const db = await runtime.connect();
    startupMark('board read: tracker connection ready', connecting);
    const reading = performance.now();
    // ONE transaction for the whole board: the tallies, the list, the questions, the notes and the
    // next pick all describe the SAME instant. Read one at a time, a worker finishing mid-read put
    // a count and the list it summarises out of step — see `readBoard`.
    let board = await readBoard(db);
    startupMark(`board read: readBoard returned ${board.tasks.length} tasks`, reading);
    // NOTHING AT ALL IS A QUESTION, NOT AN ANSWER. A session that is no longer root reads exactly
    // like a tracker with no work in it — empty sets, status OK, no error (`sessionIsRoot`). So a
    // board that comes back blank is checked rather than painted, and a connection that turns out
    // to have lost its session is REPLACED and read again in this same pass. Without this the
    // window stayed blank until the user switched `.guide` folders and back, which was the only
    // thing that ever threw the client away.
    if (isBlankBoard(board)) {
      const revived = await runtime.reviveIfDeauthenticated(db);
      if (revived) board = await readBoard(revived);
    }
    const counts = runtime.boardCountsFrom(board.counts, board.unprocessed, board.triaging, {
      unfulfilled: board.unfulfilled,
      fulfilled: board.fulfilled,
    });
    const open = board.questions;
    const owed = board.notes;
    const active = board.tasks;
    // The SAME two halves, in the SAME order, as `pickServable` in `task-supervisor.ts`: resume an
    // in-progress task the tracker is holding, unless it is parked on a question no worker can
    // answer, and only then walk the open backlog. Re-deriving readiness here would be a second,
    // drifting definition — this is a read of the lane's own rule, not a guess at it.
    const resume = board.resume;
    const next = resume && !hasOpenQuestion(resume) ? resume : board.next;
    // What each task is part of, what is left under it and what it waits on — see `relationsOf`.
    // Folded once for the whole list rather than per row: the children count is a walk of the same
    // list, and doing it inside the map below would be that walk once per task.
    const relations = relationsOf(active, board.related, board.finishedChildren);
    return {
      counts: counts as GuideCounts,
      liveLane: counts.liveLane,
      nextTask: next
        ? {
            id: shortId(next.id),
            summary: next.summary || next.title,
            resuming: next.id === resume?.id,
          }
        : null,
      tasks: active
        .map(t => boardTaskOf(t, board, relations))
        .sort(sortTasks),
      workLogs: active
        .filter(t => (t.work_log?.length ?? 0) > 0)
        .map(t => ({ taskId: shortId(t.id), entries: t.work_log ?? [] })),
      questions: open.map(q => ({
        id: q.question.id,
        taskId: shortId(q.task.id),
        ask: q.question.ask,
        verify: q.question.verify,
        askedAt: q.question.asked_at?.toString(),
        missingAttachments: missingAttachmentsOf(q.task, board),
      })),
      answeredQuestions: board.answeredByUser.map(({ task, question }) => ({
        id: question.id,
        taskId: shortId(task.id),
        taskTitle: task.summary || task.title,
        ask: question.ask,
        // Non-null by the fold: `foldAnsweredByUser` keeps only questions with `answer` set.
        answer: question.answer ?? '',
        answeredAt: question.answered_at?.toString(),
        answerRetractedTo: question.answer_retracted_to,
        attachments: filesOf(question.attachments ?? [], board.files),
      })),
      notes: owed.map(n => {
        // The user's question is the message(s) the note's task was filed from, with their files.
        const asked = n.task ? (board.noteMessages.get(n.task.toString()) ?? []) : [];
        return {
          id: shortId(n.id),
          ask: n.ask,
          // Non-null by the query: `listAnsweredUnacknowledgedNotes` selects `answer != NONE`.
          answer: n.answer ?? '',
          answeredAt: n.answered_at?.toString(),
          messages: n.task ? messagesOf({ id: n.task }, board.noteMessages) : undefined,
          attachments: filesOf(asked.flatMap(row => row.attachments ?? []), board.files),
        };
      }),
      findings: board.findings.map(findingOf),
      resolvedFindings: board.resolvedFindings.map(f => ({
        ...findingOf(f),
        state: f.approved_at ? 'approved' : 'dismissed',
        resolvedAt: f.resolved_at.toString(),
        reason: f.verdict_reason,
        ...(f.approved_at && !f.processed_at && inboxState(f) !== 'triaging'
          ? { reversible: true }
          : {}),
      })),
      findingSettings: board.findingSettings,
      inbox: board.inbox.map(m => ({
        id: shortId(m.id),
        text: m.text,
        author: m.author === 'agent' ? 'claude' : 'user',
        ...(m.author === 'agent' && m.approved_at === undefined ? { awaitingApproval: true } : {}),
        kind: m.finding_kind,
        ...(m.guidance ? { guidance: true as const } : {}),
        state: inboxState(m),
        createdAt: m.created_at?.toString(),
        attachments: attachmentsOf(m, board.inboxAttachments),
      })),
    };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return {
      counts: null,
      tasks: [],
      questions: [],
      notes: [],
      findings: [],
      workLogs: [],
      liveLane: null,
      nextTask: null,
      error: reason,
    };
  }
}

/**
 * Run one guide-cli subcommand in-process and return stdout; throw GuideError on non-zero exit —
 * the same contract the subprocess bridge had, so harness/host call sites are unchanged.
 */
export function runGuide(
  args: string[],
  opts?: {
    cwd?: string;
    root?: string;
    timeoutMs?: number;
    /** Who this call speaks for. Only `user` may write as the user (step.ts `runStep`). */
    caller?: 'host' | 'supervisor' | 'user';
    /** Piped to the command, for a `-` argument that reads from stdin. */
    stdin?: string;
  },
): Promise<string> {
  const { timeoutMs = 120_000 } = opts ?? {};
  const runtime = runtimeOf(opts?.root);
  if (!runtime) throw new GuideError('guide runtime not configured', 2, '');
  const timedOut = new Promise<never>((_, reject) => {
    setTimeout(() => {
      reject(new GuideError('guide-cli timed out', 124, ''));
    }, timeoutMs);
  });
  return Promise.race([
    runtime.call(args, opts?.stdin ?? '', { caller: opts?.caller }).then(res => {
      const out = (res.stdout + (res.stdout && res.stderr ? `\n${res.stderr}` : res.stderr)).trim();
      if (res.code !== 0) throw new GuideError(`guide-cli exited ${res.code}`, res.code, out);
      return res.stdout.trim();
    }),
    timedOut,
  ]);
}
/** A running board subscription. Disposing kills its live queries and stops re-attaching. */
export interface BoardWatch {
  dispose: () => void;
  /**
   * Look again NOW. The recovery path for a watch that could not attach — the tracker was not up
   * when it was created, so it holds no subscription and no event will arrive to tell it the
   * tracker came back. The host calls this from the same place it restarts the lanes.
   */
  retry: () => void;
}

/**
 * Push side of the board: call `onChange` whenever `root`'s tracker writes something the board
 * paints. `root` defaults to the active folder at the moment the watch is made, and the watch stays
 * on that folder: switching the board to another folder leaves it running.
 *
 * Opens a SurrealDB LIVE SELECT per board table over the SAME runtime connection the reads use (no
 * second daemon, no second connection).
 *
 * NO TIMER. This used to re-check every 5s whether the subscription was still attached — the last
 * tick left in the extension after the lane supervisors lost theirs (see task-supervisor.ts's
 * header for the same removal). It is now driven by the one event that actually invalidates a
 * subscription: `observeGuideConnection` / `reopened` — the driver dropped the socket and the
 * runtime handed out a NEW client, which a live query does not survive.
 *
 * Keying on the connection rather than on the runtime object is what makes a dropped socket
 * recoverable without a window reload: the runtime hands out a new client after a reconnect (see
 * `TrackerRuntime.connect`), so the identity check below fails and the subscriptions are rebuilt.
 * An attach that FAILED outright raises no event at all — `retry()` is that case's way back.
 */
export function watchBoard(onChange: () => void, root = activeRoot ?? undefined): BoardWatch {
  let disposed = false;
  let attached: null | { db: Surreal; watch: TableWatch } = null;
  let attaching = false;
  /** A reconnect that arrived while we were connecting — the attach in flight is already stale. */
  let again = false;

  const ensureAttached = async (): Promise<void> => {
    if (disposed || root === undefined) return;
    if (attaching) {
      again = true;
      return;
    }
    attaching = true;
    again = false;
    try {
      const db = await runtimeFor(root).connect();
      if (attached?.db === db) return;
      if (attached) {
        const stale = attached;
        attached = null;
        await stale.watch.kill().catch(() => undefined);
      }
      const watch = await watchTables(db, BOARD_TABLES, onChange);
      // The watch can be disposed while we were connecting; a live query nobody reads from would
      // repaint a board that has gone.
      if (disposed) await watch.kill();
      else {
        attached = { db, watch };
        // The rebuild missed every write that landed while the connection was down, so the first
        // thing a fresh subscription owes the board is one repaint.
        onChange();
      }
    } finally {
      attaching = false;
      // A reconnect landed mid-attach: what we just built (or skipped) is on the old client, and
      // the event that said so has already been consumed, so nothing else would come back for it.
      if (again && !disposed) void ensureAttached().catch(() => undefined);
    }
  };

  const reattach = (): void => {
    void ensureAttached().catch(() => {
      // Tracker not up (or the daemon went away): a reopened connection or `retry()` is what
      // brings this watch back — see the header.
    });
  };

  reattach();
  const offConnection = observeGuideConnection((event, moved) => {
    if (event === 'reopened' && moved === root) reattach();
  });
  return {
    dispose: () => {
      disposed = true;
      offConnection();
      const stale = attached;
      attached = null;
      void stale?.watch.kill().catch(() => undefined);
    },
    retry: reattach,
  };
}
