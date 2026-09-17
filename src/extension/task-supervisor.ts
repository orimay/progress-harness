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
 * WHAT "SERVABLE" MEANS is `pickServable` below, and it has two halves:
 *
 *   - a **RESUME** (`activeTask`): an already-`in_progress` task is served FIRST, before any
 *     `open` leaf. A worker that was interrupted mid-run (killed, timed out, session dropped)
 *     leaves its task `in_progress` with the handoff `work_log` still on it; without this half the
 *     lane would walk past the interrupted work forever and start a different task — the interrupt
 *     already lost the worker's progress, losing the task's too is compounding the loss. The
 *     resumed worker reads the bare work page and continues from the log.
 *   - a **SELECT** (`nextLeaf`): the open backlog, when no task is in progress. This is the SAME
 *     walk the guide step protocol runs when a worker asks for its next task, so this lane can
 *     never be handed work the tracker itself would refuse to serve. That walk already means:
 *     `state === 'open'`, not dependency-blocked, not parked on an unanswered question, no
 *     still-pending children, and archived rows ignored — with priority order applied. Re-deriving
 *     any of that here would be a second, drifting definition of readiness, which is how a lane
 *     ends up spawning workers on tasks that cannot progress.
 *
 * The two halves are ordered by the ROUTER's own order — the router resumes the active task before
 * it ever offers the next leaf (see `runRouter` in `step.ts`), so this lane serves the same order
 * the tracker would. A task the router would refuse (parked on an unanswered question, dependency-
 * blocked) is not served here either: `hasOpenQuestion` is the same parked-gate the router applies,
 * and `nextLeaf` already encodes the rest.
 *
 * The invariants:
 *
 *   - ONE task worker alive at a time. Enforced by a single `inFlight` promise, not by a lock in
 *     the store: the extension host is one JavaScript thread, so a boolean checked and set without
 *     an intervening `await` cannot race, and a second lock would only be a second thing to get
 *     out of sync with this one.
 *   - ONE task per worker. `drain()` takes the one row `pickServable` names, hands it to `spawn`,
 *     and does not look at the pool again until that worker has returned.
 *   - A WORKER ONLY RUNS WHILE ITS TASK IS `in_progress`. The row leaving that state means the unit
 *     of work this process was spawned for is no longer its to do, so it is asked to stop rather
 *     than left to own the lane until it happens to exit. See `enforceClaim`.
 *   - THE VALIDATE PASS NO LONGER COUNTS AGAINST THE CAP (changed 2026-09-16, user ruling: "while
 *     one validates, another may start working on another task"). It used to run INSIDE the
 *     caller's `spawn` promise, so this supervisor held `inFlight` through it and the next task
 *     could not start until the previous task's check had returned. Validation is now its own lane
 *     (`validate-supervisor.ts`), handed the finished task id and drained beside this one. So a
 *     second agent subprocess CAN be alive next to a task worker — a validate worker, on a
 *     different, already-finished task. What this cap still means is exact and unchanged: one TASK
 *     worker at a time. Written down because leaving it implicit is how a second concurrent worker
 *     in THIS lane would sneak in.
 *
 * NO POLL LOOP AND NO TIMED RE-CHECK — the lane reacts, or it sleeps (task e8psvvpneuj8kpyyx6bx).
 * There used to be a `recheckMs` safety tick here: it re-asked whether the subscription was still
 * attached and re-ran the backlog SELECT every 5s. It never spawned by itself, but it was still a
 * timer deciding when the lane looks at the tracker, and the user's ruling is that supervision is
 * the two SELECTs and nothing else. Re-attaching after a runtime swap is now driven by the events
 * that actually cause one: the extension host stops and restarts both supervisors when the project
 * root or the start/pause switch changes, and `retry()` is the "look again" for a lane that went
 * `held`. If the tracker is not up when the supervisor starts, the lane reports that and waits for
 * one of those events rather than burning a tick a second on it.
 */
import type { Surreal } from 'surrealdb';
import type { TaskRecord } from '../tracker/db/schema.ts';
import {
  activeTask,
  getTask,
  hasOpenQuestion,
  nextLeaf,
  setTaskState,
} from '../tracker/db/tasks.ts';
import { type TableWatch, watchTables } from '../tracker/watch.ts';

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
  /**
   * Stop the worker running on this task — it no longer has one. See `enforceClaim` below for why
   * this is an invariant of the lane and not a cleanup nicety. `state` is what the row says now
   * (`validating`, `done`, `open`, … or `gone` for a deleted row), so the host can say WHY.
   */
  stopWorker?: (task: TaskRecord, state: string) => void;
  /**
   * How many times IN A ROW the SAME task may be handed to a worker WITHOUT MOVING IT before the
   * supervisor gives up on it. A worker that returns without moving its task out of `open` (no completion, no question
   * parked, no checkout that stuck) would otherwise be respawned on that task forever — the exact
   * spin this cap exists to stop. The task is not touched: it stays servable for a human or a
   * later run.
   *
   * BACK-TO-BACK, not cumulative-for-the-session: serving another task in between is progress, and
   * a lane that IS serving work is not spinning. Counting every offer of a task across a whole
   * session is what silently killed the task lane in a busy window — the observed failure was
   * `task:jt19978c7ddrw7ji82qk is still servable after 3 attempts`, reached with two OTHER tasks
   * served in between, after which the lane painted "cannot start" with a full backlog.
   *
   * WITHOUT MOVING IT means without leaving the state it was claimed in: an attempt that finished
   * a session's unit of work — completed, parked a question, sent it back — resets the streak (see
   * `taskMovedSince` at the end of `drainOnce`), because a long task worked in sessions is served
   * back-to-back BY DESIGN under resume-first. A `work_log` line alone does not: a resumed worker
   * writes one before it starts, so counting it as movement makes this cap unreachable, which is
   * how task:tmmhvmhc5ply524j9wp2 was respawned 30 times in 45 minutes with nothing to show.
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

const DEFAULT_MAX_ATTEMPTS = 3;

export function createTaskSupervisor(deps: TaskSupervisorDeps): TaskSupervisor {
  const maxAttempts = deps.maxAttemptsPerTask ?? DEFAULT_MAX_ATTEMPTS;

  let started = false;
  let stopped = false;
  let state: TaskState = TaskState.stopped;
  let attached: null | { db: Surreal; watch: TableWatch } = null;
  let attaching = false;
  let draining: null | Promise<void> = null;
  /**
   * THE ONE VARIABLE THIS LANE REACTS TO: the task it would serve right now, or null for "nothing".
   *
   * Two writers and one reader, which is the whole supervision model. The writers are the two
   * selects the ask names — the plain SELECT (`pickServable`) that `start()` runs so a pool that
   * existed before this window opened is not invisible, and the LIVE SELECT on `task`, whose
   * callback re-runs that same SELECT so an event and a start-up are indistinguishable downstream.
   * The reader is `drainOnce`. Empty means nothing is spawned and nothing waits; non-empty means
   * one worker for that one row; and the same variable is re-read after the worker returns, which
   * is how "more work → a FRESH agent, otherwise idle" falls out without anybody scheduling it.
   */
  let servable: null | TaskRecord = null;
  /**
   * The CONSECUTIVE attempt streak on one task — the anti-spin cap, see `maxAttemptsPerTask`.
   * Reset the moment a different task is served, so only a true back-to-back spin can reach it.
   * `noProgress` means EVERY worked attempt so far left the row unmoved (state unchanged AND the
   * `work_log` gained no entry); it flips to false the first time an attempt moves anything. A
   * worker that returns without a footprint is a spin, and a held lane that cannot say so hides
   * the difference between "the task is hard" and "the worker is not doing anything" — the failure
   * mode measured on `jyq2cjbh1zkl3j2gfdtz`, where a resumed worker never ran the pending step
   * and never logged, and the lane just said "still servable after 3 attempts".
   */
  let streak: { count: number; key: string; noProgress: boolean } = {
    count: 0,
    key: '',
    noProgress: false,
  };

  /**
   * The task a worker is running on RIGHT NOW, or null between dispatches. Set before `deps.spawn`
   * and cleared after it returns — the subject `enforceClaim` checks on every live event.
   */
  let inFlight: null | TaskRecord = null;
  /** The task we have already signalled about, so a burst of live events signals once, not once per
   *  event. Cleared with `inFlight`. */
  let signalled: null | string = null;

  /**
   * A WORKER ONLY RUNS WHILE ITS TASK IS `in_progress`. The moment the row leaves that state the
   * worker is asked to stop.
   *
   * This is the lane's rule, not a cleanup: a task worker is spawned for ONE unit of work, and
   * `in_progress` is the tracker saying that unit is still outstanding and held by a process. When
   * the worker submits the completion the row becomes `validating` — a verdict the VALIDATE lane
   * owns, on its own worker — and when it parks a question or hands the task back, the row is
   * somebody else's again. In all three cases the process has no task left, so anything it still
   * does is done to a task it does not hold.
   *
   * MEASURED 2026-09-17 on `task:hjgbyv256knbd2d0l4cg`: the worker's last tracker write was at
   * 08:49:40Z and the process was still alive 24 minutes later. `deps.spawn` resolves on process
   * EXIT, so the lane held its one-worker slot the whole time — no error, no state change, the board
   * simply quiet with 55 tasks open. A ceiling would not have caught it either: the run was well
   * inside the 30-minute worker timeout.
   *
   * Driven by the live `task` subscription, so there is no timer here — the state change IS the
   * event, which is the same rule the rest of this lane runs on (task e8psvvpneuj8kpyyx6bx).
   */
  const enforceClaim = async (db: Surreal): Promise<void> => {
    const running = inFlight;
    if (!running || signalled === String(running.id)) return;
    const row = await getTask(db, running.id).catch(() => undefined);
    const now = row?.state ?? 'gone';
    if (now === 'in_progress') return;
    signalled = String(running.id);
    deps.stopWorker?.(running, now);
    // AND SAY SO ON THE BOARD. Until the signalled process actually exits the lane is still holding
    // it, and `task worker on <id>` is no longer true — the task is not in progress any more, and a
    // `done` one is not even ON the Tasks tab (`listActiveTasks` selects live states only). That is
    // the contradiction the user hit on 2026-09-17: the Board naming a task the Tasks tab could not
    // show. The lane is still `working` — a process is still running — it just says WHAT it is
    // waiting for instead of pretending the work is still outstanding.
    setState(
      TaskState.working,
      `finishing up on ${String(running.id)} — the task is "${now}" now, so its worker was asked to stop and the lane is waiting for it to exit`,
    );
  };

  /**
   * Did serving this task actually MOVE it, and HOW? Re-read the row and compare.
   *
   * `state` — the row left the state it was claimed in (done / questions / feedback / reopened),
   * or the row is gone. That is a session that finished its unit of work, and the streak resets.
   *
   * `log` — the row is where it was, but the worker appended to the `work_log`. That is a
   * footprint, so the held line must not claim the worker left none; it is NOT a reset. A resumed
   * worker writes its "resumed here — next: X" line BEFORE doing the thing, so a log entry on its
   * own is a plan, not a result. Treating it as a reset made the cap unreachable: observed
   * 2026-09-17 on task:tmmhvmhc5ply524j9wp2, where 30 consecutive workers logged an almost
   * identical next-step line, returned inside a minute and left the task exactly where it was —
   * 45 minutes of respawning that no cap could stop, because every attempt "moved" the row.
   *
   * `none` — the worker returned having left nothing at all.
   */
  const taskMovedSince = async (
    db: Surreal,
    before: TaskRecord,
  ): Promise<'state' | 'log' | 'none'> => {
    const after = await getTask(db, before.id);
    if (!after) return 'state';
    if (after.state !== before.state) return 'state';
    return (after.work_log?.length ?? 0) > (before.work_log?.length ?? 0)
      ? 'log'
      : 'none';
  };

  /**
   * THE DISPATCH IS THE CLAIM — the lane marks the task `in_progress` itself, before the worker runs.
   *
   * It used to wait for the WORKER to claim its own task with `{"page":"start"}`, which is a
   * subprocess boot, a system prompt, a brief and however many turns of reading later — measured at
   * six minutes on 59gzbw4ch76qw3y3uh1a (spawned 00:05:24Z, first tracker write 00:11:38Z). For
   * that whole window the board said "task worker on 59gzbw…" while the tracker still said `open`,
   * so the Tasks tab showed nothing in progress and the two halves of the panel contradicted each
   * other. Worse than cosmetic: `in_progress` is what tells every OTHER reader — this lane's own
   * resume half, a plugin session on the same store, the "in progress, but not in a lane here" row
   * — that somebody is holding this task. An unclaimed dispatched task is servable to all of them.
   *
   * The claim is the truth as soon as the spawn exists: a process is being started for this task.
   * The row goes back to `open` if the spawn declines or throws (below), and a worker that dies
   * holding it is released by the stranded-task sweep (`stranded-tasks.ts`).
   *
   * `resume` is decided from the row as it was READ, before this runs, so a freshly claimed open
   * task is still briefed as a fresh start and not as a resume.
   */
  const claimForDispatch = async (
    db: Surreal,
    task: TaskRecord,
  ): Promise<TaskRecord> => {
    if (task.state === 'in_progress') return task;
    await setTaskState(db, task.id, 'in_progress');
    // Re-read, because this row is also the BASELINE the no-progress check compares against: left
    // as the pre-claim snapshot, the claim itself would read as the worker having moved the task
    // and the anti-spin cap would never see a spin again.
    return (await getTask(db, task.id)) ?? task;
  };

  /** Hand a claim back when no worker will run after all — an unworked `in_progress` row is a
   *  hold nobody is holding, and the next reader has no way to tell that from live work. */
  const unclaim = async (
    db: Surreal,
    claimed: TaskRecord,
    original: TaskRecord,
  ): Promise<void> => {
    if (original.state === 'in_progress' || claimed.state !== 'in_progress')
      return;
    await setTaskState(db, claimed.id, 'open').catch(() => undefined);
  };

  /**
   * The held line, so a human can see what actually blocked the lane — not just the task id and a
   * count. The board renders this verbatim (RightNowPanel's reason line / useBoard's heldTitle).
   */
  const heldDetail = (
    task: TaskRecord,
    key: string,
    streakOf: { noProgress: boolean },
  ): string => {
    const bits = [
      `${key} "${task.title ?? task.summary ?? 'untitled'}" is still servable after ${maxAttempts} back-to-back attempts — not respawning`,
    ];
    bits.push(
      streakOf.noProgress
        ? 'resumed workers returned without logging progress or moving the task'
        : 'resumed workers logged a next step but never moved the task out of the state they claimed it in',
    );
    if (task.pending_review) {
      bits.push(
        'pending_review is set — a triage-lane change must be reconciled before complete is allowed',
      );
    }
    if (task.work_log && task.work_log.length > 0) {
      bits.push(`last log entry: ${task.work_log[task.work_log.length - 1]}`);
    }
    return bits.join(' — ');
  };

  // Only (state, detail) transitions reach `onState`. A burst of live events re-runs the same
  // SELECT and lands on the same annotation repeatedly; replaying idle/held would spam the log AND
  // re-push a snapshot the Board already has. A NEW task line (`task worker on <id>`) still emits, because
  // its detail differs.
  let last: { state: TaskState; detail: string } = {
    state: TaskState.stopped,
    detail: '',
  };
  const setState = (next: TaskState, detail: string): void => {
    if (last.state === next && last.detail === detail) return;
    last = { state: next, detail };
    state = next;
    deps.onState?.(next, detail);
  };

  const ensureAttached = async (): Promise<null | Surreal> => {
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
      // The authoritative answer is the `pickServable` SELECT `drain` runs, never the event itself.
      // Two things happen on a `task` event, in this order: the worker that no longer holds its task
      // is asked to stop, and then the lane looks for work. The order matters — the second half is
      // absorbed by the in-flight promise while a worker runs, so checking the claim after it would
      // never run until that worker exited, which is the exact wait being fixed.
      const watch = await watchTables(db, ['task'], () => {
        void enforceClaim(db).finally(() => void drain());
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

  /**
   * The one servable task right now: the in-progress (interrupted) task first, else the next open
   * leaf. The RESUME half is what keeps an interrupted worker's task reachable — see the header.
   * The parked-gate (`hasOpenQuestion`) mirrors the router, which also refuses to resume a task
   * parked on an answer the worker cannot supply.
   */
  const pickServable = async (db: Surreal): Promise<null | TaskRecord> => {
    const active = await activeTask(db);
    if (active && !hasOpenQuestion(active)) return active;
    return nextLeaf(db);
  };

  const drainOnce = async (): Promise<void> => {
    while (!stopped) {
      const db = attached?.db ?? (await ensureAttached());
      if (!db || stopped) return;

      servable = await pickServable(db);
      const next = servable;
      if (!next) {
        setState(
          TaskState.idle,
          'no servable task — waiting on the live subscription',
        );
        return;
      }
      const key = String(next.id);
      // A fresh streak STARTs "no progress yet seen" and flips to false the first time an attempt
      // moves the row — so the flag means "every worked attempt so far left nothing", which is the
      // thing a human reading the held line cares about.
      if (streak.key !== key) streak = { count: 0, key, noProgress: true };
      if (streak.count >= maxAttempts) {
        setState(TaskState.held, heldDetail(next, key, streak));
        return;
      }

      streak = { count: streak.count + 1, key, noProgress: streak.noProgress };
      setState(TaskState.working, `task worker on ${key}`);
      // A spawn that THREW is not a spawn that declined: folding both into `skipped` made every
      // crash read as "lane unconfigured?" on the board, an explanation for a cause that did not
      // happen. Each holds, and each says which one it was.
      const claimed = await claimForDispatch(db, next);
      let outcome: TaskSpawn;
      inFlight = claimed;
      signalled = null;
      try {
        outcome = await deps.spawn(next);
      } catch (err) {
        inFlight = null;
        await unclaim(db, claimed, next);
        const why = err instanceof Error ? err.message : String(err);
        setState(
          TaskState.held,
          `the task worker for ${key} failed to start: ${why}`,
        );
        return;
      }
      inFlight = null;
      if (outcome === TaskSpawn.skipped) {
        await unclaim(db, claimed, next);
        setState(
          TaskState.held,
          `no task worker could be started for ${key} — the task lane has no profile bound (Profiles tab)`,
        );
        return;
      }
      // A worker returned without completing, parking a question, or logging anything at all
      // is a spin — the very failure `maxAttempts` exists to stop. Detecting it requires a
      // single re-read: if the row still says `in_progress` and the `work_log` is the same
      // length the worker started with, the run left no footprint. A completed or question-parked
      // task has necessarily moved, so this gate is only hit by the resume-no-progress case.
      // Progress is sticky: one attempt that DID move the row means the streak is not a silent
      // spin, whatever the last attempt returned.
      //
      // A STATE CHANGE resets the count; a log line only clears the flag. An attempt that took the
      // row out of the state it was claimed in finished a unit of work, and the next dispatch is
      // the next step of that work rather than the fourth try at the same wall. An attempt that
      // only wrote to the `work_log` announced a next step — which is what a resuming worker does
      // before it does anything — so it still counts toward the cap, and the held line stops
      // saying the workers left no footprint when they left exactly one. See `taskMovedSince`.
      const moved = await taskMovedSince(db, claimed);
      if (moved === 'state') streak = { count: 0, key, noProgress: false };
      else if (moved === 'log') streak = { ...streak, noProgress: false };
    }
  };

  /**
   * Attach the live subscription, then run the plain SELECT once through `drain`. Both halves feed
   * `servable`; a failure here is reported, not retried on a timer (see the header).
   */
  const attachAndSelect = (): void => {
    void ensureAttached()
      .then(() => {
        if (!stopped) void drain();
      })
      .catch((err: unknown) => {
        const why = err instanceof Error ? err.message : String(err);
        setState(TaskState.held, `cannot watch the tracker: ${why}`);
      });
  };

  return {
    start: () => {
      if (started) return;
      started = true;
      stopped = false;
      setState(TaskState.idle, 'task supervisor started');
      attachAndSelect();
    },
    retry: () => {
      streak = { count: 0, key: '', noProgress: true };
      // Also the recovery path for a lane that never managed to attach: `ensureAttached` runs
      // again here, which is what the deleted tick used to be for.
      if (!stopped) attachAndSelect();
    },
    stop: async () => {
      stopped = true;
      started = false;
      servable = null;
      // The worker itself is left to finish (`stop` detaches, it does not kill), but this lane is no
      // longer the thing watching its claim — so it must not signal one after it has stopped either.
      inFlight = null;
      signalled = null;
      const stale = attached;
      attached = null;
      setState(TaskState.stopped, 'task supervisor stopped');
      await stale?.watch.kill().catch(() => undefined);
    },
    state: () => state,
  };
}
