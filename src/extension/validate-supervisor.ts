/**
 * The VALIDATE supervisor: a lane of its own, running INDEPENDENTLY of the task lane.
 *
 * Why it exists as a third supervisor rather than as a step inside the task lane. The validate pass
 * used to run inline in the task lane's `spawn` promise — `await runWorker(task)` then
 * `await runWorker(validate)` — which made it invisible on the Board (no lane row of its own, only a
 * stray worker dot borrowing the task row) and, worse, made it BLOCK the backlog: the next servable
 * task could not start until the previous task's validation had returned, even though the two touch
 * different tasks and have nothing to say to each other. The user's ruling is that while one task is
 * being validated another may be worked (2026-09-16).
 *
 * So the handoff is a QUEUE, not an await: the task lane finishes a task, drops its id here, and
 * goes back for the next one. This lane serves the queue one worker at a time.
 *
 * WHERE ITS WORK COMES FROM: the tracker, not the handoff. A task whose own worker has called it
 * finished sits in state `validating` — live, not done — and `backlog` is the SELECT for exactly
 * those rows. `enqueue` is still there, but it is only a WAKE plus a head start: it saves this lane
 * a round trip on the task the lane just finished. Everything it is asked to validate is a row the
 * backlog query would have found anyway.
 *
 * SO THE LANE IS PAIRED LIKE ITS TWINS: `backlog()` is its SELECT and `wake()` is its LIVE half —
 * called by the host off the `task` LIVE SELECT the board watch already holds, rather than from a
 * fourth subscription of this lane's own. Before that pairing existed the only wake was this
 * window's own `enqueue`, so a task another window (or a plugin session on the same store) moved
 * to `validating` sat there unheard until a reload or a `retry()`.
 *
 * The invariants, deliberately the same shape as its two twins:
 *
 *   - ONE validate worker alive at a time. One `draining` promise, checked and set without an
 *     intervening `await`, exactly as `triage-supervisor.ts` does it.
 *   - ONE task per worker, oldest first. The queue is FIFO: validation order follows completion
 *     order, so the receipt a user reads next is the one for the work they saw finish.
 *   - A VALIDATOR ONLY RUNS WHILE ITS TASK IS `validating`. That state is the whole unit of work
 *     here: once the row says `done` (it passed), `open`/`feedback` (it was sent back) or anything
 *     else, there is nothing left for this process to check, so it is asked to stop instead of
 *     being left to own the lane until it happens to exit. The same invariant the task lane holds
 *     on `in_progress` — see `enforceClaim` there and here.
 *   - IT NO LONGER COUNTS AGAINST THE TASK LANE'S CAP. Two agent subprocesses can now be alive at
 *     once — one working, one validating — which is the point of the change. Each lane is still
 *     one-at-a-time within itself.
 *
 * NOTHING IS PERSISTED HERE, and that is the point of the `validating` state. This lane used to
 * keep the pending ids in the extension's own storage, because a finished task was already `done`
 * and no SELECT could tell a validated one from a dropped one — so a lost queue was a validation
 * that silently never happened, and a task nobody had checked still counted as finished. The state
 * moved onto the row instead: the task is not done until a validator says so, the backlog IS the
 * query, and a reload resumes simply by asking again. A queue file that disagrees with the tracker
 * is one more thing that can be wrong, so there no longer is one.
 */

/** What one spawn attempt did. `skipped` stops the drain: retrying instantly would spin. */
export const ValidateSpawn = {
  /** A validate worker ran to completion (whatever verdict it reached). */
  worked: 'worked',
  /** No worker could be run right now — e.g. the validate lane has no profile bound. */
  skipped: 'skipped',
} as const;
export type ValidateSpawn = (typeof ValidateSpawn)[keyof typeof ValidateSpawn];

/** Coarse supervisor state, for logs and for the Board's lane panel. */
export const ValidateState = {
  stopped: 'stopped',
  /** Nothing queued — waiting for the task lane to finish something. */
  idle: 'idle',
  /** A worker is running. Exactly one, by construction. */
  working: 'working',
  /** Work is queued but cannot be spawned (unconfigured lane, or the attempt cap was reached). */
  held: 'held',
} as const;
export type ValidateState = (typeof ValidateState)[keyof typeof ValidateState];

export interface ValidateSupervisorDeps {
  /** Run ONE validate worker on this ONE task id, resolving when it has returned. */
  spawn: (taskId: string) => Promise<ValidateSpawn>;
  /** Told on every state change, so the host can log it / paint it. */
  onState?: (state: ValidateState, detail: string) => void;
  /**
   * Every task the tracker currently holds in `validating`, oldest first — the lane's real backlog.
   * Asked again before each worker, so a task another window (or a previous life of this one) left
   * awaiting validation is picked up without anyone re-handing it over.
   */
  backlog?: () => Promise<string[]>;
  /**
   * How many times the SAME task may be handed to a validate worker before the supervisor gives up
   * on it. A worker that cannot run (unbound profile, a model the CLI rejects) would otherwise be
   * respawned on that id forever. The id is DROPPED when the cap is reached — unlike its twins,
   * there is no row left holding the work, and keeping a poisoned id at the head of a FIFO queue
   * would block every later validation behind it.
   */
  maxAttemptsPerTask?: number;
  /**
   * What the tracker says about this task RIGHT NOW — `validating` while the validator still holds
   * it, the word the row moved to otherwise, and `gone` for a row that no longer exists. Used by
   * the pre-spawn gate in `drainOnce` and by `enforceClaim`; a lane with no reader does neither.
   */
  taskState?: (taskId: string) => Promise<string>;
  /** Stop the validator running on this task — it no longer has one. See `enforceClaim`. */
  stopWorker?: (taskId: string, state: string) => void;
}

export interface ValidateSupervisor {
  /** Begin serving. Picks up whatever the tracker still holds in `validating`. Idempotent. */
  start: () => void;
  /** The task lane handing over a task it just finished. Wakes the lane. */
  enqueue: (taskId: string) => void;
  /**
   * A TRACKER ROW CHANGED — re-run the backlog SELECT. This is the LIVE half of this lane, and it
   * is why the lane is not the one surface that only ever hears about its work second-hand: the
   * host calls it on the `task` LIVE SELECT it already holds for the board (`scheduleLivePush` in
   * `index.ts`), so a task moved to `validating` by ANOTHER window, another terminal or a plugin
   * session wakes this lane on the write. Without it the only wake was a local `enqueue` — this
   * window's own task lane — and a validating row nobody here handed over sat untouched until a
   * reload or a `retry()`.
   *
   * Deliberately NOT a fourth LIVE SELECT of its own: the board watch already subscribes to
   * `task`, and a second subscription would be a second thing to keep attached across a runtime
   * swap. Safe at any rate the board repaints — an already-draining pass absorbs it, and an idle
   * pass is one backlog query.
   */
  wake: () => void;
  /** Forget the attempt counts and look again — the fix-the-config path, as in the other lanes. */
  retry: () => void;
  /** Stop spawning. Any worker already running is left to finish. */
  stop: () => Promise<void>;
  /** Current state — the same value the last `onState` reported. */
  state: () => ValidateState;
  /** How many task ids are waiting, the running one included. For the Board's lane row. */
  pending: () => number;
  /**
   * "Does the validator that is running still have a task to validate?" — asked by the host on
   * every tracker change. Safe to call at any time and as often as the board repaints: it does
   * nothing when no worker is running and signals a given worker at most once.
   */
  enforceClaim: () => Promise<void>;
}

const DEFAULT_MAX_ATTEMPTS = 3;

export function createValidateSupervisor(
  deps: ValidateSupervisorDeps,
): ValidateSupervisor {
  const maxAttempts = deps.maxAttemptsPerTask ?? DEFAULT_MAX_ATTEMPTS;

  let started = false;
  let stopped = false;
  let state: ValidateState = ValidateState.stopped;
  let draining: null | Promise<void> = null;
  /** Set when work arrives mid-pass; makes the running pass look at the queue once more. */
  let wake = false;
  /**
   * THE ONE VARIABLE THIS LANE REACTS TO: the task ids waiting to be validated right now. Written
   * by `enqueue` (the task lane's handoff) and by `start` (the restored queue), read by `drainOnce`.
   */
  let queue: string[] = [];
  /** Attempts per task id — the anti-spin cap, see `maxAttemptsPerTask`. */
  const attempts = new Map<string, number>();
  /**
   * Ids this lane has given up on. They are STILL `validating` in the tracker — nothing here moves a
   * task it could not validate — so without this set the backlog query would hand each one straight
   * back and the cap would mean nothing. Session-scoped on purpose: `retry()` and a reload both
   * clear it, which is exactly when a user has changed something worth trying again.
   */
  const abandoned = new Set<string>();

  /** The task the running validator was spawned for, while its process is still alive. */
  let inFlight: null | string = null;
  /** The id already signalled, so one leaving row cannot send a second SIGTERM on every repaint. */
  let signalled: null | string = null;

  /**
   * THE LANE'S CLAIM, CHECKED AGAINST THE TRACKER. `deps.spawn` resolves when the validator PROCESS
   * EXITS, not when it has reached a verdict — so a validator that has already written its verdict
   * and then keeps going holds this lane's one slot, and the Board goes on naming a task the row no
   * longer says is being validated. That is what the user saw on 2026-09-17: a task opened from the
   * validate lane painted "open" on the Tasks tab, because the validator had sent it back and was
   * still running.
   *
   * A row that left `validating` means the verdict is IN. So the process is asked to stop (SIGTERM,
   * never a kill — `worker-registry.ts`), the lane says what it is waiting for, and the queue moves
   * on when the promise settles. Signalling is idempotent per task: the stop is a request, and the
   * board repaints far more often than a worker exits.
   */
  const enforceClaim = async (): Promise<void> => {
    const running = inFlight;
    if (!running || signalled === running || !deps.taskState) return;
    const now = await deps.taskState(running).catch(() => undefined);
    if (now === undefined || now === 'validating') return;
    signalled = running;
    deps.stopWorker?.(running, now);
    setState(
      ValidateState.working,
      `finishing up on ${running} — the task is "${now}" now, so its validator was asked to stop and the lane is waiting for it to exit`,
    );
  };

  /**
   * Fold the tracker's `validating` rows into the queue. Additive only: ids already queued keep
   * their place (FIFO by completion order is what a reader expects), and a failed backlog read
   * leaves the queue exactly as it was rather than emptying the lane on a transient DB blip.
   */
  const refresh = async (): Promise<void> => {
    if (!deps.backlog) return;
    let rows: string[];
    try {
      rows = await deps.backlog();
    } catch {
      return;
    }
    for (const id of rows)
      if (!queue.includes(id) && !abandoned.has(id)) queue.push(id);
  };

  // Only (state, detail) transitions reach `onState` — the same de-duplication the other two lanes
  // do, so a burst of handoffs does not replay one line into the log and re-push a settled snapshot.
  let last: { state: ValidateState; detail: string } = {
    state: ValidateState.stopped,
    detail: '',
  };
  const setState = (next: ValidateState, detail: string): void => {
    if (last.state === next && last.detail === detail) return;
    last = { state: next, detail };
    state = next;
    deps.onState?.(next, detail);
  };

  /**
   * Take the oldest queued id, run ONE worker on it, repeat until the queue is empty. Re-entrant
   * calls (a handoff arriving mid-run) do not start a second pass — they are absorbed by the
   * in-flight promise, which is the one-at-a-time invariant.
   */
  const drain = (): Promise<void> => {
    // A handoff that arrives while a pass is in flight sets `wake` instead of starting a second
    // pass, and the running pass loops again before it settles. Without the re-check, an `enqueue`
    // landing in the SAME TICK as a pass that just emptied the queue would be swallowed: the
    // `finally` that clears `draining` is a microtask, so `draining` is still set and the handoff
    // would join a promise that is already done — the id sits in the queue and nothing wakes it.
    if (draining) {
      wake = true;
      return draining;
    }
    draining = (async () => {
      do {
        wake = false;
        await drainOnce();
      } while (wake && !stopped && started);
    })()
      // See the task lane's twin: every caller discards this promise (`void drain()`), so a pass
      // that throws is reported here or nowhere at all — and a lane that goes quiet looks exactly
      // like a lane with nothing to do.
      .catch((err: unknown) => {
        setState(
          ValidateState.held,
          `the validate lane stopped on an error and started nothing: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      })
      .finally(() => {
        draining = null;
      });
    return draining;
  };

  const drainOnce = async (): Promise<void> => {
    while (!stopped && started) {
      if (queue[0] === undefined) {
        // Ask the tracker before declaring the lane idle: a task another window left `validating`,
        // or one this window completed before the last refresh, is work nobody will hand over.
        await refresh();
        if (stopped || !started) return;
      }
      const next = queue[0];
      if (next === undefined) {
        setState(ValidateState.idle, 'nothing to validate');
        return;
      }

      const tried = attempts.get(next) ?? 0;
      if (tried >= maxAttempts) {
        // Dropped, not retried and not kept: see `maxAttemptsPerTask`. The row stays `validating`,
        // so `abandoned` is what stops the backlog query from handing it straight back. Said out
        // loud, because a validation that silently never happened is exactly the thing this lane
        // exists to prevent.
        queue.shift();
        abandoned.add(next);
        setState(
          ValidateState.held,
          `${next} could not be validated after ${maxAttempts} attempts — giving up on it`,
        );
        continue;
      }

      // IS IT STILL VALIDATING? The queue is a record of what WAS awaiting a verdict — an id is put
      // there by the task lane's handoff or by a `backlog()` read, both of which describe a moment
      // that has since passed. By the time the id reaches the head the row may be `in_progress`
      // again (a previous pass sent it back and a task worker picked it up), `done`, or gone, and
      // spawning a validator on it puts TWO agents on one task: the user saw exactly that on
      // 2026-09-17 — task:tmmhvmhc5ply524j9wp2 painted in the task lane and the validate lane at
      // once, one second apart. `enforceClaim` is the same rule applied a moment too late; it can
      // only SIGTERM a validator that is already running. This is the gate at the front.
      //
      // A lane with no `taskState` reader cannot ask, and keeps the old behaviour — the dep is
      // optional and its absence must not silence the lane.
      if (deps.taskState) {
        const now = await deps.taskState(next).catch(() => undefined);
        if (now !== undefined && now !== 'validating') {
          queue.shift();
          setState(
            ValidateState.working,
            `dropped ${next} — it is "${now}" now, not awaiting validation; nothing to check`,
          );
          continue;
        }
      }

      attempts.set(next, tried + 1);
      setState(ValidateState.working, `validate worker on ${next}`);
      // Claimed from here until the process is gone: `enforceClaim` needs to know WHICH task the
      // live worker was spawned for, and `signalled` is per-worker, not per-task.
      inFlight = next;
      signalled = null;
      let outcome: ValidateSpawn;
      try {
        outcome = await deps.spawn(next);
      } finally {
        inFlight = null;
      }
      if (stopped) return;

      if (outcome === ValidateSpawn.skipped) {
        // The lane cannot run right now (no profile bound). The id STAYS at the head — this is a
        // configuration the user fixes and then `retry()`s — and the drain stops rather than
        // spinning on it.
        setState(
          ValidateState.held,
          `${next} is waiting — no validate worker could be started`,
        );
        return;
      }

      // Done with this one whatever the verdict was: the validate worker's job is to report, and a
      // report it stands behind is not a reason to re-run it. The attempt count is deliberately NOT
      // cleared — a worker that ran but left the task in `validating` comes back through the backlog
      // query, and only the surviving count can tell that apart from a fresh task.
      if (queue[0] === next) queue.shift();
    }
  };

  return {
    start: () => {
      if (started && !stopped) return;
      stopped = false;
      started = true;
      // Nothing is restored: whatever a previous session left unvalidated is still `validating` in
      // the tracker, and the first drain's `refresh` finds it.
      setState(ValidateState.idle, `started — ${queue.length} waiting`);
      void drain();
    },
    enqueue: (taskId: string) => {
      // Already queued (or running) is already answered: a task validated once does not need a
      // second pass because the lane was told about it twice.
      if (queue.includes(taskId) || abandoned.has(taskId)) return;
      queue.push(taskId);
      if (started && !stopped) void drain();
    },
    wake: () => {
      if (started && !stopped) void drain();
    },
    retry: () => {
      attempts.clear();
      abandoned.clear();
      if (started && !stopped) void drain();
    },
    stop: async () => {
      stopped = true;
      started = false;
      setState(ValidateState.stopped, 'stopped');
      // The queue itself is NOT cleared: a pause is not a decision to skip the validations that
      // were already earned, and the tracker still holds every one of them in `validating` anyway.
      await draining?.catch(() => undefined);
    },
    state: () => state,
    pending: () => queue.length,
    enforceClaim,
  };
}
