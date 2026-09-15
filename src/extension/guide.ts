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
import type { BoardNote, BoardQuestion, BoardTask } from '../shared/protocol.ts';
import type { TaskRecord } from '../tracker/db/schema.ts';
import { listAnsweredUnacknowledgedNotes } from '../tracker/db/notes.ts';
import { shortId } from '../tracker/db/schema.ts';
import { listOpenQuestions, listActiveTasks, nextLeaf } from '../tracker/db/tasks.ts';
import { TrackerRuntime } from '../tracker/runtime.ts';
import { BOARD_TABLES, watchTables, type TableWatch } from '../tracker/watch.ts';

export class GuideError extends Error {
  constructor(
    message: string,
    readonly code: number,
    readonly output: string,
  ) {
    super(message);
  }
}

let runtime: TrackerRuntime | null = null;

/** Point the bridge at the vendored tracker for `root`. Disposes any previous runtime. */
export function setGuideRuntime(root: string): void {
  if (runtime?.root === root) return;
  void runtime?.dispose().catch(() => undefined);
  runtime = new TrackerRuntime(root);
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

export interface BoardData {
  counts: GuideCounts | null;
  tasks: BoardTask[];
  questions: BoardQuestion[];
  /** Answered-but-unacknowledged Mechanism B notes — what the user still has to clear. */
  notes: BoardNote[];
  liveLane: string | null;
  /** The ONE task the task lane would serve next — the tracker's own `nextLeaf` walk, so the
   *  board's "Continue work" action names exactly the row a worker would be spawned on. */
  nextTask: null | { id: string; summary: string };
  /** Why the board came back offline/empty, when it did. Null = healthy (or no runtime yet). */
  error?: null | string;
}

/** Map a tracker task state onto the board's compact domain. `questions`/`feedback` park a task. */
function boardState(state: TaskRecord['state']): BoardTask['state'] {
  switch (state) {
    case 'in_progress':
      return 'in_progress';
    case 'questions':
    case 'feedback':
      return 'blocked';
    case 'done':
    case 'archived':
      return 'done';
    default:
      return 'open';
  }
}

/** Sort the board's task list the way the gate would serve it: running work, then open
 *  (prioritized first), then parked-on-questions, then done. Stable within a rank. */
function sortTasks(a: BoardTask, b: BoardTask): number {
  const rank: Record<BoardTask['state'], number> = { in_progress: 0, open: 1, blocked: 2, done: 3 };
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
    return { counts: null, tasks: [], questions: [], notes: [], liveLane: null, nextTask: null };
  try {
    const db = await runtime.connect();
    const counts = await runtime.boardCounts(db);
    if (!counts)
      return { counts: null, tasks: [], questions: [], notes: [], liveLane: null, nextTask: null };
    const open = await listOpenQuestions(db);
    const owed = await listAnsweredUnacknowledgedNotes(db);
    const active = await listActiveTasks(db);
    const next = await nextLeaf(db);
    return {
      counts: counts as GuideCounts,
      liveLane: counts.liveLane,
      nextTask: next ? { id: shortId(next.id), summary: next.summary || next.title } : null,
      tasks: active
        .map(t => ({
          id: shortId(t.id),
          ask: t.title,
          state: boardState(t.state),
          stateRaw: t.state as BoardTask['stateRaw'],
          summary: t.summary || undefined,
          verify: t.verify || undefined,
          why: t.why || undefined,
          acs: t.acs,
          tags: t.tags?.length ? t.tags : undefined,
          acsTotal: t.acs?.length ?? 0,
          priority: t.priority !== undefined ? Number(t.priority).toFixed(2) : undefined,
          linked: (t.blocked_by?.length ?? 0) + (t.related_to?.length ?? 0),
          files: t.files?.length ?? 0,
          createdAt: t.created_at?.toString(),
        }))
        .sort(sortTasks),
      questions: open.map(q => ({
        id: q.question.id,
        taskId: shortId(q.task.id),
        ask: q.question.ask,
        verify: q.question.verify,
        askedAt: q.question.asked_at?.toString(),
      })),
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
    setTimeout(() => reject(new GuideError('guide-cli timed out', 124, '')), timeoutMs);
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
 * runtime under us or when attaching failed. The `checkMs` tick is NOT a poll of tracker state —
 * it never reads a row; it only asks "is a live query still attached to the current runtime?", so
 * the repaint latency is the live query's, not the tick's.
 */
export function watchBoard(onChange: () => void, opts?: { checkMs?: number }): BoardWatch {
  const checkMs = opts?.checkMs ?? 5_000;
  let disposed = false;
  let attached: { runtime: TrackerRuntime; watch: TableWatch } | null = null;
  let attaching = false;

  const ensureAttached = async (): Promise<void> => {
    if (disposed || attaching) return;
    const target = runtime;
    if (!target || attached?.runtime === target) return;
    attaching = true;
    try {
      if (attached) {
        const stale = attached;
        attached = null;
        await stale.watch.kill();
      }
      const db = await target.connect();
      const watch = await watchTables(db, BOARD_TABLES, () => {
        onChange();
      });
      // The runtime can be replaced (or the watch disposed) while we were connecting; a live query
      // on a runtime nobody reads from would repaint the board off the wrong project's store.
      if (disposed || runtime !== target) await watch.kill();
      else attached = { runtime: target, watch };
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
