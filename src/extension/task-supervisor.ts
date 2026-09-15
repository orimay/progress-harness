/**
 * The TASK supervisor: a task worker runs because a servable task exists, never because somebody
 * pressed a button. The twin of `triage-supervisor.ts`, and deliberately the same shape — two
 * lanes that spawn on two different signals should not be two different mechanisms to reason
 * about.
 *
 * Two mechanisms, and they answer two different questions:
 *
 *   - a **SELECT** (`nextLeaf`) answers "what is servable right now?" — the backlog that exists at
 *     start-up, after a resume, and after every worker returns. A subscription can never report
 *     rows written before it was opened, so without this half a tracker full of open work sits
 *     idle until the next write.
 *   - a **LIVE SELECT** on the `task` table (`watchTables`) answers "did anything change?" — a task
 *     captured or unblocked from anywhere (another terminal, another window, a worker agent) wakes
 *     this supervisor on the write, with no poll interval in between.
 *
 * WHAT "SERVABLE" MEANS is not defined here: it is `nextLeaf`, the SAME walk the guide step
 * protocol runs when a worker asks for its next task, so this lane can never be handed work the
 * tracker itself would refuse to serve. That walk already means: `state === 'open'` (so a task
 * another lane has checked out as `in_progress` is never offered), not dependency-blocked, not
 * parked on an unanswered question, no still-pending children, and archived rows ignored — with
 * priority order applied. Re-deriving any of that here would be a second, drifting definition of
 * readiness, which is how a lane ends up spawning workers on tasks that cannot progress.
 *
 * The invariants:
 *
 *   - ONE task worker alive at a time. Enforced by a single `inFlight` promise, not by a lock in
 *     the store: the extension host is one JavaScript thread, so a boolean checked and set without
 *     an intervening `await` cannot race, and a second lock would only be a second thing to get
 *     out of sync with this one.
 *   - ONE task per worker. `drain()` takes the one row `nextLeaf` names, hands it to `spawn`, and
 *     does not look at the pool again until that worker has returned.
 *   - THE VALIDATE PASS COUNTS AGAINST THE CAP. The harness runs an independent `validate` worker
 *     after a task worker (see `harness.ts`). It is spawned INSIDE the caller's `spawn` promise,
 *     sequentially, so the supervisor is still holding `inFlight` while it runs: at most one agent
 *     subprocess is alive at any instant, and the next task cannot start until validation is done.
 *     Written down because leaving it implicit is exactly how a second concurrent worker sneaks in.
 *
 * Deliberately NOT a poll loop. Nothing here spawns on a timer, and the optional `recheckMs` tick
 * never spawns by itself: it re-asks whether the live subscription is still attached to the current
 * connection (the runtime can be swapped under us when the project root changes) and, only if the
 * supervisor is idle, re-runs the same backlog SELECT the events would have triggered. A tick that
 * finds no servable task does nothing at all.
 */
import type { Surreal } from 'surrealdb';
import type { TaskRecord } from '../tracker/db/schema.ts';
import { nextLeaf } from '../tracker/db/tasks.ts';
import { watchTables, type TableWatch } from '../tracker/watch.ts';

/** What one spawn attempt did. `skipped` stops the drain: retrying instantly would spin. */
export const TaskSpawn = {
  /** A worker ran to completion (whatever verdict it reached). */
  worked: 'worked',
  /** No worker could be run right now — e.g. the task lane has no profile bound. */
  skipped: 'skipped',
} as const;
export type TaskSpawn = (typeof TaskSpawn)[keyof typeof TaskSpawn];

/** Coarse supervisor state, for logs and for the Board's lane panel. */
export const TaskState = {
  stopped: 'stopped',
  /** Attached, nothing servable — waiting on the LIVE SELECT. */
  idle: 'idle',
  /** A worker is running. Exactly one, by construction. */
  working: 'working',
  /** Nothing can be spawned (unconfigured lane, or the servable task hit the attempt cap). */
  held: 'held',
} as const;
export type TaskState = (typeof TaskState)[keyof typeof TaskState];

export interface TaskSupervisorDeps {
  /** The shared tracker connection. Called on every (re)attach so a swapped runtime is picked up. */
  connect: () => Promise<Surreal>;
  /** Run ONE task worker on this ONE task, resolving when it (and any validate pass) has returned. */
  spawn: (task: TaskRecord) => Promise<TaskSpawn>;
  /** Told on every state change, so the host can log it / paint it. */
  onState?: (state: TaskState, detail: string) => void;
  /** Re-attach + idle-backlog re-check tick. Never spawns on its own; see the header. */
  recheckMs?: number;
  /**
   * How many times IN A ROW the SAME task may be handed to a worker before the supervisor gives up
   * on it. A worker that returns without moving its task out of `open` (no completion, no question
   * parked, no checkout that stuck) would otherwise be respawned on that task forever — the exact
   * spin this cap exists to stop. The task is not touched: it stays servable for a human or a
   * later run.
   *
   * BACK-TO-BACK, not cumulative-for-the-session: serving another task in between is progress, and
   * a lane that IS serving work is not spinning. Counting every offer of a task across a whole
   * session is what silently killed the task lane in a busy window — the observed failure was
   * `task:jt19978c7ddrw7ji82qk is still servable after 3 attempts`, reached with two OTHER tasks
   * served in between, after which the lane painted "cannot start" with a full backlog.
   */
  maxAttemptsPerTask?: number;
}

export interface TaskSupervisor {
  /** Attach the live subscription and serve whatever is already servable. Idempotent. */
  start: () => void;
  /**
   * Forget the per-task attempt counts and look again. What this is for: a task can be `held`
   * because no worker managed to move it, and the usual reason is a configuration the user then
   * FIXES (an unbound lane, a model the CLI rejects). Without this, fixing it would leave the pool
   * stuck until the window reloads — a button by another name.
   */
  retry: () => void;
  /** Detach and stop spawning. Any worker already running is left to finish. */
  stop: () => Promise<void>;
  /** Current state — the same value the last `onState` reported. */
  state: () => TaskState;
}

const DEFAULT_RECHECK_MS = 5_000;
const DEFAULT_MAX_ATTEMPTS = 3;

export function createTaskSupervisor(deps: TaskSupervisorDeps): TaskSupervisor {
  const recheckMs = deps.recheckMs ?? DEFAULT_RECHECK_MS;
  const maxAttempts = deps.maxAttemptsPerTask ?? DEFAULT_MAX_ATTEMPTS;

  let started = false;
  let stopped = false;
  let state: TaskState = TaskState.stopped;
  let attached: { db: Surreal; watch: TableWatch } | null = null;
  let attaching = false;
  let draining: Promise<void> | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;
  /**
   * The CONSECUTIVE attempt streak on one task — the anti-spin cap, see `maxAttemptsPerTask`.
   * Reset the moment a different task is served, so only a true back-to-back spin can reach it.
   */
  let streak: { count: number; key: string } = { count: 0, key: '' };

  // Only (state, detail) transitions reach `onState`. The recheck tick re-runs the same SELECT
  // and lands on the same annotation every 5s; replaying idle/held would spam the log AND re-push a
  // snapshot the Board already has. A NEW task line (`task worker on <id>`) still emits, because
  // its detail differs.
  let last: { state: TaskState; detail: string } = { state: TaskState.stopped, detail: '' };
  const setState = (next: TaskState, detail: string): void => {
    if (last.state === next && last.detail === detail) return;
    last = { state: next, detail };
    state = next;
    deps.onState?.(next, detail);
  };

  const ensureAttached = async (): Promise<Surreal | null> => {
    if (stopped || attaching) return attached?.db ?? null;
    attaching = true;
    try {
      const db = await deps.connect();
      if (attached?.db === db) return db;
      if (attached) {
        const stale = attached;
        attached = null;
        await stale.watch.kill().catch(() => undefined);
      }
      // Unfiltered on purpose, and UPDATE is the important half here: most tasks become servable by
      // an UPDATE (a question answered, a blocker finished, a child completed), not by a CREATE.
      // The authoritative answer is the `nextLeaf` SELECT `drain` runs, never the event itself.
      const watch = await watchTables(db, ['task'], () => {
        void drain();
      });
      if (stopped) await watch.kill().catch(() => undefined);
      else attached = { db, watch };
      return db;
    } finally {
      attaching = false;
    }
  };

  /**
   * Take the one servable task, run ONE worker on it, repeat until nothing is servable.
   * Re-entrant calls (a live event arriving mid-run) do not start a second pass — they are
   * absorbed by the in-flight promise, which is the one-at-a-time invariant.
   */
  const drain = (): Promise<void> => {
    if (draining) return draining;
    draining = drainOnce().finally(() => {
      draining = null;
    });
    return draining;
  };

  const drainOnce = async (): Promise<void> => {
    while (!stopped) {
      const db = attached?.db ?? (await ensureAttached());
      if (!db || stopped) return;

      const next = await nextLeaf(db);
      if (!next) {
        setState(TaskState.idle, 'no servable task — waiting on the live subscription');
        return;
      }
      const key = String(next.id);
      if (streak.key !== key) streak = { count: 0, key };
      if (streak.count >= maxAttempts) {
        setState(
          TaskState.held,
          `${key} is still servable after ${maxAttempts} back-to-back attempts — not respawning`,
        );
        return;
      }

      streak = { count: streak.count + 1, key };
      setState(TaskState.working, `task worker on ${key}`);
      // A spawn that THREW is not a spawn that declined: folding both into `skipped` made every
      // crash read as "lane unconfigured?" on the board, an explanation for a cause that did not
      // happen. Each holds, and each says which one it was.
      let outcome: TaskSpawn;
      try {
        outcome = await deps.spawn(next);
      } catch (err) {
        const why = err instanceof Error ? err.message : String(err);
        setState(TaskState.held, `the task worker for ${key} failed to start: ${why}`);
        return;
      }
      if (outcome === TaskSpawn.skipped) {
        setState(
          TaskState.held,
          `no task worker could be started for ${key} — the task lane has no profile bound (Profiles tab)`,
        );
        return;
      }
    }
  };

  const tick = (): void => {
    void ensureAttached()
      .then(() => {
        // Only a re-check, never a spawn decision of its own: `drain` returns immediately when a
        // worker is in flight, and does nothing when `nextLeaf` comes back empty.
        if (!stopped) void drain();
      })
      .catch(() => {
        // Tracker not up yet (or the daemon went away): the next tick tries again.
      });
  };

  return {
    start: () => {
      if (started) return;
      started = true;
      stopped = false;
      setState(TaskState.idle, 'task supervisor started');
      tick();
      timer = setInterval(tick, recheckMs);
    },
    retry: () => {
      streak = { count: 0, key: '' };
      if (!stopped) void drain();
    },
    stop: async () => {
      stopped = true;
      started = false;
      clearInterval(timer);
      timer = undefined;
      const stale = attached;
      attached = null;
      setState(TaskState.stopped, 'task supervisor stopped');
      await stale?.watch.kill().catch(() => undefined);
    },
    state: () => state,
  };
}
