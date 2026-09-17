/**
 * Bridge to the vendored `guide-cli` tracker, running IN-PROCESS. guide-cli is the tracker the
 * Claude/OpenCode hooks *also* drive — invoked through the same dispatch, so reads and writes are
 * byte-for-byte compatible with the harnesses being replaced.
 *
 * The tracker now lives at `src/tracker/` and answers through `TrackerRuntime.call()`: the same
 * vendored `main()` with `process.argv`/`stdin`/`exit` injected (see runtime.ts). No subprocess,
 * no bundled CLI, no `node_modules` move — the extension host IS the CLI process.
 *
 * `packages/guide-cli` in the monorepo stays untouched as a separate product.
 */
import type { Surreal } from 'surrealdb';
import type { GuideCounts } from '../engine/core.ts';
import type {
  BoardAnsweredQuestion,
  BoardNote,
  BoardQuestion,
  BoardTask,
} from '../shared/protocol.ts';
import type { TaskRecord } from '../tracker/db/schema.ts';
import { listAnsweredUnacknowledgedNotes } from '../tracker/db/notes.ts';
import { shortId } from '../tracker/db/schema.ts';
import {
  activeTask,
  hasOpenQuestion,
  listActiveTasks,
  listAnsweredUnacknowledgedQuestions,
  listOpenQuestions,
  nextLeaf,
} from '../tracker/db/tasks.ts';
import { type LifecycleEvent, TrackerRuntime } from '../tracker/runtime.ts';
import { BOARD_TABLES, type TableWatch, watchTables } from '../tracker/watch.ts';

export class GuideError extends Error {
  constructor(
    message: string,
    readonly code: number,
    readonly output: string,
  ) {
    super(message);
  }
}

let runtime: null | TrackerRuntime = null;
/** Connection watchers that outlive a runtime swap — see `observeGuideConnection`. */
let connectionObservers: ((event: LifecycleEvent) => void)[] = [];
let unbindRuntimeObserver: null | (() => void) = null;

function bindConnectionObservers(): void {
  unbindRuntimeObserver?.();
  unbindRuntimeObserver =
    runtime?.observe(event => {
      for (const observer of connectionObservers) observer(event);
    }) ?? null;
}

/**
 * Watch the shared connection's transitions across runtime swaps. The event a caller acts on is
 * `reopened`: the client was replaced, so any LIVE subscription it holds is dead and it has to
 * re-take it. Returns the unsubscribe.
 */
export function observeGuideConnection(listener: (event: LifecycleEvent) => void): () => void {
  connectionObservers.push(listener);
  return () => {
    connectionObservers = connectionObservers.filter(o => o !== listener);
  };
}

/** Point the bridge at the vendored tracker for `root`. Disposes any previous runtime. */
export function setGuideRuntime(root: string): void {
  if (runtime?.root === root) return;
  void runtime?.dispose().catch(() => undefined);
  runtime = new TrackerRuntime(root);
  bindConnectionObservers();
}

/** Convenience alias for the extension host's activation; `setGuideRuntime` is the real entry. */
export function setEmbeddedCli(_extensionRoot: string | undefined): void {
  /* In-process since the vendoring — kept for compat with callers that used to point at the CLI. */
}

/** Legacy alias kept for compat: the tracker has no external command now. */
export function resolveGuideCmd(cwd?: string): { cmd: string; root: string } {
  return { cmd: 'in-process tracker', root: cwd ?? runtime?.root ?? process.cwd() };
}

/** Tear down the shared tracker connection; safe to call more than once. */
export function disposeGuide(): void {
  unbindRuntimeObserver?.();
  unbindRuntimeObserver = null;
  void runtime?.dispose().catch(() => undefined);
  runtime = null;
}

/**
 * The shared tracker connection itself, for the few callers that need to run their own query (the
 * triage supervisor's LIVE SELECT). Throws when no runtime has been configured yet — a caller that
 * gets an error here should retry rather than open a connection of its own: a second connection
 * would mean a second daemon client on the same store.
 */
export function connectGuide(): Promise<Surreal> {
  if (!runtime) return Promise.reject(new GuideError('guide runtime not configured', 2, ''));
  return runtime.connect();
}

/**
 * How many answered-unacknowledged questions one board read carries. A page, not the set: see
 * `BoardData.answeredQuestions` for why the set is unbounded on any tracker with history.
 */
const ANSWERED_QUESTIONS_PAGE = 20;

export interface BoardData {
  counts: GuideCounts | null;
  tasks: BoardTask[];
  questions: BoardQuestion[];
  /** Answered-but-unacknowledged Mechanism B notes — what the user still has to clear. */
  notes: BoardNote[];
  /**
   * Questions the user (or a worker's evidence) has ALREADY resolved and the user has not
   * acknowledged — the answered list, which is a feed to read rather than a queue to work.
   *
   * CAPPED at `ANSWERED_QUESTIONS_PAGE`. This is not a rendering nicety: every question resolved
   * before `TaskQuestion.acknowledged_at` existed counts as unacknowledged, and there are hundreds
   * of them on a real tracker, so an uncapped list would open as a wall. Backfilling them
   * acknowledged was the alternative and was rejected — it would record that the user read things
   * they were never shown. `answeredQuestionsMore` carries what the cap hid.
   */
  answeredQuestions: BoardAnsweredQuestion[];
  /** How many answered-unacknowledged questions exist BEYOND `answeredQuestions`. */
  answeredQuestionsMore: number;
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
  const pa = a.priority === undefined ? 1 : parseFloat(a.priority);
  const pb = b.priority === undefined ? 1 : parseFloat(b.priority);
  if (pa !== pb) return pa - pb;
  return (b.createdAt ?? '').localeCompare(a.createdAt ?? '');
}

/**
 * The dashboard's read side, straight off the shared runtime connection — one connection, no
 * second daemon and no serialization hop. Question answers written while this is read never block
 * a worker: `runGuide` and `getBoardData` are separate paths on the same tracker connection.
 */
export async function getBoardData(): Promise<BoardData> {
  if (!runtime)
    return {
      counts: null,
      tasks: [],
      questions: [],
      notes: [],
      answeredQuestions: [],
      answeredQuestionsMore: 0,
      workLogs: [],
      liveLane: null,
      nextTask: null,
    };
  try {
    const db = await runtime.connect();
    const counts = await runtime.boardCounts(db);
    const open = await listOpenQuestions(db);
    const owed = await listAnsweredUnacknowledgedNotes(db);
    const resolved = await listAnsweredUnacknowledgedQuestions(db, ANSWERED_QUESTIONS_PAGE);
    const active = await listActiveTasks(db);
    // The SAME two halves, in the SAME order, as `pickServable` in `task-supervisor.ts`: resume an
    // in-progress task the tracker is holding, unless it is parked on a question no worker can
    // answer, and only then walk the open backlog. Re-deriving readiness here would be a second,
    // drifting definition — this call is a read of the lane's own rule, not a guess at it.
    const resume = await activeTask(db);
    const next = resume && !hasOpenQuestion(resume) ? resume : await nextLeaf(db);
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
        .map(t => ({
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
          priority: t.priority !== undefined ? Number(t.priority).toFixed(2) : undefined,
          linked: (t.blocked_by?.length ?? 0) + (t.related_to?.length ?? 0),
          files: t.files?.length ?? 0,
          createdAt: t.created_at?.toString(),
        }))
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
      })),
      answeredQuestions: resolved.page.map(({ question: q, task }) => ({
        id: q.id,
        taskId: shortId(task.id),
        ask: q.ask,
        answer: q.answer,
        settled: q.settled,
        settledBy: q.settled_by,
        resolvedAt: (q.answered_at ?? q.settled_at)?.toString(),
      })),
      answeredQuestionsMore: resolved.total - resolved.page.length,
      notes: owed.map(n => ({
        id: shortId(n.id),
        ask: n.ask,
        // Non-null by the query: `listAnsweredUnacknowledgedNotes` selects `answer != NONE`.
        answer: n.answer ?? '',
        answeredAt: n.answered_at?.toString(),
      })),
    };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return {
      counts: null,
      tasks: [],
      questions: [],
      notes: [],
      answeredQuestions: [],
      answeredQuestionsMore: 0,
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
  opts?: { cwd?: string; timeoutMs?: number },
): Promise<string> {
  const { timeoutMs = 120_000 } = opts ?? {};
  if (!runtime) throw new GuideError('guide runtime not configured', 2, '');
  const timedOut = new Promise<never>((_, reject) => {
    setTimeout(() => {
      reject(new GuideError('guide-cli timed out', 124, ''));
    }, timeoutMs);
  });
  return Promise.race([
    runtime.call(args).then(res => {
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
}

/**
 * Push side of the board: call `onChange` whenever the tracker writes something the board paints.
 *
 * Opens a SurrealDB LIVE SELECT per board table over the SAME shared runtime connection the reads
 * use (no second daemon, no second connection), and re-attaches when `setGuideRuntime` swaps the
 * runtime under us, when the CONNECTION was replaced under the runtime, or when attaching failed.
 * The `checkMs` tick is NOT a poll of tracker state — it never reads a row; it only asks "is a
 * live query still attached to the current connection?", so the repaint latency is the live
 * query's, not the tick's.
 *
 * Keying on the connection rather than on the runtime object is what makes a dropped socket
 * recoverable without a window reload: a live query does not survive the driver's reconnect, and
 * the runtime hands out a NEW client after one (see `TrackerRuntime.connect`), so the identity
 * check below fails and the subscriptions are rebuilt on the next tick.
 */
export function watchBoard(onChange: () => void, opts?: { checkMs?: number }): BoardWatch {
  const checkMs = opts?.checkMs ?? 5_000;
  let disposed = false;
  let attached: null | { db: Surreal; runtime: TrackerRuntime; watch: TableWatch } = null;
  let attaching = false;

  const ensureAttached = async (): Promise<void> => {
    if (disposed || attaching) return;
    const target = runtime;
    if (!target) return;
    attaching = true;
    try {
      const db = await target.connect();
      if (attached?.runtime === target && attached.db === db) return;
      if (attached) {
        const stale = attached;
        attached = null;
        await stale.watch.kill().catch(() => undefined);
      }
      const watch = await watchTables(db, BOARD_TABLES, onChange);
      // The runtime can be replaced (or the watch disposed) while we were connecting; a live query
      // on a runtime nobody reads from would repaint the board off the wrong project's store.
      if (disposed || runtime !== target) await watch.kill();
      else {
        attached = { db, runtime: target, watch };
        // The rebuild missed every write that landed while the connection was down, so the first
        // thing a fresh subscription owes the board is one repaint.
        onChange();
      }
    } finally {
      attaching = false;
    }
  };

  const tick = (): void => {
    void ensureAttached().catch(() => {
      // Tracker not up yet (or the daemon went away): the next tick tries again.
    });
  };

  tick();
  const timer = setInterval(tick, checkMs);
  return {
    dispose: () => {
      disposed = true;
      clearInterval(timer);
      const stale = attached;
      attached = null;
      void stale?.watch.kill().catch(() => undefined);
    },
  };
}
