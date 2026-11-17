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
import { NO_RULING_WAIT_MS, UNATTENDED_HOLD_MS, waitInWords } from './retry-wait.ts';
import { SERVER_ERROR_WAIT_MS } from './server-error.ts';
import type { AdoptedRun } from './worker-registry.ts';

export const ValidateSpawn = {
  /** A validate worker ran and FILED something — a verdict, a rejection, a revision. Whatever it
   *  decided, this id is answered and leaves the queue. */
  worked: 'worked',
  /**
   * A validate worker ran and left NO footprint on the tracker: it read the task and filed no
   * verdict at all. The task is still sitting in `validating`, which means nobody has checked it —
   * and re-running the same validator on the same evidence is how that becomes a loop.
   *
   * By the time the lane sees this word the host has already asked the judge what the next run
   * gets (`ruleOnStalledExit` in `index.ts`): a handoff note on the task, a decomposition, or a
   * question parked for the user. The id keeps its place and the lane looks again — at a task that
   * has changed, or at one that has left `validating` and is dropped by the gate below.
   */
  stalled: 'stalled',
  /** The same, except NO RULING could be made (no judge reachable, an unreadable answer). The one
   *  case where this lane waits — see `NO_RULING_WAIT_MS`. Nothing is dropped. */
  deferred: 'deferred',
  /** No worker could be run right now — e.g. the validate lane has no profile bound. */
  skipped: 'skipped',
  /**
   * THE ACCOUNT RAN OUT MID-RUN AND THE LANE'S CHAIN HAS A STEP THAT CAN TAKE OVER NOW. The host
   * has put the capped pair on hold, so the next spawn walks past it: the lane goes straight round, the id still first in its queue,
   * instead of waiting out `UNATTENDED_HOLD_MS` beside a stand-in that is free. User message,
   * 2026-09-25: "If a model runs out of tokens, the other model should take over right away."
   */
  rerouted: 'rerouted',
  /**
   * NOTHING TO RE-CHECK, AND THAT IS THE ANSWER. The host read the task before spawning anything
   * and found it carries no work done and no claimed checks, so there is nothing a validator could
   * read or verify — and it has already landed the task `done` and reported it. The id is dropped
   * like a `worked` one: the validation is answered. No worker ever touched this task.
   */
  unneeded: 'unneeded',
  /** OPENCODE'S SERVER FAILED THE RUN BEFORE IT GOT A TURN (`server-error.ts`). The id keeps its
   *  place and waits `serverErrorWaitMs.retry` before it is run again; nothing is judged. */
  crashed: 'crashed',
  /** The same, `SERVER_ERRORS_BEFORE_THE_PAUSE` times in a row: the wait is `serverErrorWaitMs.pause`. */
  serverDown: 'serverDown',
} as const;
export type ValidateSpawn = (typeof ValidateSpawn)[keyof typeof ValidateSpawn];

/** Coarse supervisor state, for logs and for the Board's lane panel. */
export const ValidateState = {
  stopped: 'stopped',
  /** Nothing queued — waiting for the task lane to finish something. */
  idle: 'idle',
  /** A worker is running. Exactly one, by construction. */
  working: 'working',
  /** Work is queued but cannot be spawned AT ALL — an unconfigured lane, an exclusive check. Never
   *  an attempt count: an id no worker can validate is waited on, not given up on. */
  held: 'held',
  /**
   * BETWEEN RUNS, UNDER A RULING — every queued id is serving out the wait a supervisor ruling
   * left on it. Not `idle`: the queue is not empty and the lane knows exactly what it is coming
   * back to. See `TaskState.supervised`.
   */
  supervised: 'supervised',
} as const;
export type ValidateState = (typeof ValidateState)[keyof typeof ValidateState];

export interface ValidateSupervisorDeps {
  /**
   * The worker a previous window left running in this lane, taken over at activation — asked once
   * per pass, before anything is picked. Absent, or `undefined`, when there is none left to take.
   */
  adopted?: () => AdoptedRun | undefined;
  /**
   * WHY the last spawn was skipped, when the host knows something the lane does not. `skipped` used
   * to be painted with one hardcoded guess — "the lane has no profile bound" — which is the right
   * answer to exactly one of its causes. A lane skipped because its ACCOUNT is out of budget until
   * a stated time was being told to check the Profiles tab (2026-09-22). The host answers instead,
   * in its own sentence; `undefined` keeps the old wording, which is still right when nothing
   * better is known.
   */
  skipReason?: () => string | undefined;
  /**
   * Run ONE validate worker on this ONE task id, resolving when it has returned. `started` is
   * called the moment a worker process is actually launched: the lane announces the worker from
   * it, and a `skipped` that never called it means the LANE cannot run, not this one task.
   */
  spawn: (taskId: string, started?: () => void) => Promise<ValidateSpawn>;
  /** Told on every state change, so the host can log it / paint it. */
  onState?: (state: ValidateState, detail: string) => void;
  /**
   * Every task the tracker currently holds in `validating`, oldest first — the lane's real backlog.
   * Asked again before each worker, so a task another window (or a previous life of this one) left
   * awaiting validation is picked up without anyone re-handing it over.
   */
  backlog?: () => Promise<string[]>;
  /**
   * The exclusive check holding the tree right now, or null — the twin of the task lane's gate.
   * This lane runs checks for a living, so starting a validator into somebody else's unisolated
   * window is the same mistake with the same cost: a verdict about an edit. See
   * tracker/exclusive.ts. Absent means "never held".
   */
  exclusiveHold?: () => null | { cmd: string };
  /** How often a lane held by such a window looks again — the window closes with no event. */
  exclusiveRecheckMs?: number;
  /** How long a crashed id waits — `SERVER_ERROR_WAIT_MS` unless a test sets it. */
  serverErrorWaitMs?: { retry: number; pause: number };
  /**
   * Why no validator may start on THIS task in this window, or null — a subject the loaded bundle
   * cannot prove, such as a spawn-env change rebuilt after the window started (`stale-window.ts`).
   * Held like `exclusiveHold`, and looked at again on the same timer, so a reload clears it.
   */
  staleWindow?: (taskId: string) => Promise<null | string>;
  /**
   * What the tracker says about this task RIGHT NOW — `validating` while the validator still holds
   * it, the word the row moved to otherwise, and `gone` for a row that no longer exists. Used by
   * the pre-spawn gate in `drainOnce` and by `enforceClaim`; a lane with no reader does neither.
   */
  taskState?: (taskId: string) => Promise<string>;
  /**
   * A task the host has taken out of this lane for the session — a supervisor `stop` that the
   * tracker would not park. Without it the row stays `validating` and the lane re-serves it
   * seconds later, into the same ruling (task:aaajausn95c0kcauaa2e, 2026-09-26: ~100 times).
   */
  heldOut?: (taskId: string) => boolean;
  /**
   * What the validator decided, read after its run — logged as `verdict on <id>: …` so the lane's
   * log shows what was checked and decided (msg 7veczs8r). Absent: no verdict line.
   */
  verdict?: (taskId: string) => Promise<string>;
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
  /** Drop any wait and look again — the fix-the-config path, as in the other lanes. */
  retry: () => void;
  /** Detach and stop spawning. Any worker already running is left to finish, and is not waited for. */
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

/** How often a lane held by an exclusive check looks again. Seconds: it is waiting on a suite. */
const DEFAULT_EXCLUSIVE_RECHECK_MS = 2_000;

export function createValidateSupervisor(deps: ValidateSupervisorDeps): ValidateSupervisor {
  const recheckMs = deps.exclusiveRecheckMs ?? DEFAULT_EXCLUSIVE_RECHECK_MS;
  const serverErrorWait = deps.serverErrorWaitMs ?? SERVER_ERROR_WAIT_MS;
  /** The pending "look again" timer — an exclusive window that may have closed, a wait that may
   *  be up, or a hold nothing else will wake. The SOONER deadline wins (see task-supervisor.ts). */
  let recheck: null | ReturnType<typeof setTimeout> = null;
  let recheckAt = Infinity;
  const lookAgainIn = (ms: number): void => {
    if (stopped) return;
    const at = Date.now() + ms;
    if (recheck !== null) {
      if (at >= recheckAt) return;
      clearTimeout(recheck);
    }
    recheckAt = at;
    recheck = setTimeout(() => {
      recheck = null;
      recheckAt = Infinity;
      if (!stopped && started) void drain();
    }, ms);
  };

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
  const queue: string[] = [];
  /** Ids this lane is waiting on because no ruling could be made about the last run on them, and
   *  the moment each may be tried again. Never a count of failures: the judge decides, this only
   *  covers the case where the judge could not be asked at all. */
  const waiting = new Map<string, number>();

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
   * never a kill — `worker-registry.ts`) and the queue moves on when the promise settles. Nothing is
   * logged or painted for it: that is the ordinary end of every validator, not an event (see the
   * ruling in `task-supervisor.ts`). Signalling is idempotent per task: the stop is a request, and
   * the board repaints far more often than a worker exits.
   */
  const enforceClaim = async (): Promise<void> => {
    const running = inFlight;
    if (!running || signalled === running || !deps.taskState) return;
    const now = await deps.taskState(running).catch(() => undefined);
    if (now === undefined || now === 'validating') return;
    signalled = running;
    deps.stopWorker?.(running, now);
    // Silently, like the task lane's twin — see `task-supervisor.ts` for the ruling.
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
    // A held-out id is left where it is: taking it back only to drop it again spins this loop.
    for (const id of rows) if (!queue.includes(id) && !deps.heldOut?.(id)) queue.push(id);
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
      // A WORKER A PREVIOUS WINDOW LEFT RUNNING IS THIS LANE'S ONE WORKER until it ends: starting
      // another beside it is two workers in a lane that runs one.
      const adopted = deps.adopted?.();
      if (adopted) {
        setState(
          ValidateState.working,
          `validate worker on ${adopted.subject ?? 'its last subject'} — taken over from a previous window`,
        );
        await adopted.done.catch(() => undefined);
        continue;
      }
      // HOLD THE NEXT SPAWN, never the running validator — the task lane's gate, same reason.
      const held = deps.exclusiveHold?.() ?? null;
      if (held) {
        setState(
          ValidateState.held,
          `holding the next validator while an exclusive check runs in the project root (${held.cmd}) — one started now would judge a tree being edited under it`,
        );
        lookAgainIn(recheckMs);
        return;
      }
      if (queue[0] === undefined) {
        // Ask the tracker before declaring the lane idle: a task another window left `validating`,
        // or one this window completed before the last refresh, is work nobody will hand over.
        await refresh();
        if (stopped || !started) return;
      }
      if (queue[0] === undefined) {
        setState(ValidateState.idle, 'nothing to validate');
        return;
      }
      // An id nobody could rule on is SKIPPED, not blocking: the validations queued behind it are
      // not held up by the one the judge could not be asked about.
      const at = Date.now();
      const next = queue.find(id => (waiting.get(id) ?? 0) <= at);
      if (next === undefined) {
        const soonest = Math.min(...queue.map(id => waiting.get(id) ?? 0));
        setState(
          ValidateState.supervised,
          `${queue.length} waiting — none of them can be tried yet, the next comes back in ${waitInWords(soonest - at)}`,
        );
        lookAgainIn(soonest - at);
        return;
      }
      /** Take THIS id out of the queue — it is not always the head any more. */
      const drop = (): void => {
        const at = queue.indexOf(next);
        if (at >= 0) queue.splice(at, 1);
      };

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
      if (deps.heldOut?.(next)) {
        drop();
        setState(
          ValidateState.working,
          `dropped ${next} — held out: a supervisor stopped it and the question could not be parked`,
        );
        continue;
      }
      if (deps.taskState) {
        const now = await deps.taskState(next).catch(() => undefined);
        if (now !== undefined && now !== 'validating') {
          drop();
          setState(
            ValidateState.working,
            `dropped ${next} — it is "${now}" now, no longer awaiting validation`,
          );
          continue;
        }
      }

      const stale = (await deps.staleWindow?.(next).catch(() => null)) ?? null;
      if (stale) {
        setState(ValidateState.held, stale);
        lookAgainIn(recheckMs);
        return;
      }

      waiting.delete(next);
      // Claimed from here until the process is gone: `enforceClaim` needs to know WHICH task the
      // live worker was spawned for, and `signalled` is per-worker, not per-task.
      inFlight = next;
      signalled = null;
      let launched = false;
      let outcome: ValidateSpawn;
      try {
        outcome = await deps.spawn(next, () => {
          launched = true;
          setState(ValidateState.working, `validate worker on ${next}`);
        });
      } finally {
        inFlight = null;
      }
      if (stopped) return;
      if (launched && deps.verdict) {
        const said = await deps.verdict(next).catch(() => undefined);
        if (said) setState(ValidateState.working, `verdict on ${next}: ${said}`);
      }

      if (outcome === ValidateSpawn.skipped) {
        // The id is KEPT — the usual cause is a configuration the user fixes and then `retry()`s —
        // and given the unattended wait, so that the drain neither spins on it nor blocks the
        // validations queued behind it. No worker launched means the LANE cannot run (no profile
        // bound, every account capped or signed out): every queued id waits, and the reason is
        // said once — not a cap line per queued task (2026-10-19: 14 ids, 28 lines every 5m).
        const until = Date.now() + UNATTENDED_HOLD_MS;
        for (const id of launched ? [next] : queue) waiting.set(id, until);
        setState(
          ValidateState.held,
          deps.skipReason?.() ?? `${next} is waiting — no validate worker could be started`,
        );
        const now = Date.now();
        if (queue.some(id => id !== next && (waiting.get(id) ?? 0) <= now)) continue;
        // Held, but not LATCHED: binding a profile is a change no live event reports.
        lookAgainIn(UNATTENDED_HOLD_MS);
        return;
      }

      if (outcome === ValidateSpawn.unneeded) {
        // NOTHING TO RE-CHECK — the case is not "a run filed nothing" (that is `stalled`) but "the
        // task had nothing behind it to check": the host read it, found no work done and no checks
        // claimed, landed it `done` and said so. The id is answered and dropped like any `worked`
        // one; no validator runs, no judge is asked.
        drop();
        setState(
          ValidateState.working,
          `dropped ${next} — nothing to re-check: no work done, no checks claimed`,
        );
        continue;
      }

      // A RUN THAT FILED NOTHING IS NOT AN ANSWER. The host has already put it to the judge by the
      // time this returns (see `ValidateSpawn.stalled`), so the id keeps its place and the loop
      // goes round to a task the ruling has changed — or to one that has left `validating`, which
      // the gate above drops. Only `deferred` waits, and only because nothing could be decided.
      if (outcome === ValidateSpawn.deferred) {
        waiting.set(next, Date.now() + NO_RULING_WAIT_MS);
        continue;
      }
      if (outcome === ValidateSpawn.crashed || outcome === ValidateSpawn.serverDown) {
        const wait = outcome === ValidateSpawn.crashed ? serverErrorWait.retry : serverErrorWait.pause;
        waiting.set(next, Date.now() + wait);
        continue;
      }
      if (outcome === ValidateSpawn.stalled || outcome === ValidateSpawn.rerouted) continue;
      // A RUN CANNOT END SILENTLY: `worked` only says the validator left a footprint. Row still
      // `validating` means no verdict was filed — keep the id, say why, run it again after a wait.
      if (deps.taskState && (await deps.taskState(next).catch(() => undefined)) === 'validating') {
        waiting.set(next, Date.now() + NO_RULING_WAIT_MS);
        setState(
          ValidateState.working,
          `${next} ended without a verdict — runs again in ${waitInWords(NO_RULING_WAIT_MS)}`,
        );
        continue;
      }
      // Done with this one whatever the verdict was: the validate worker's job is to report, and a
      // report it stands behind is not a reason to re-run it.
      drop();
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
      if (queue.includes(taskId)) return;
      queue.push(taskId);
      if (started && !stopped) void drain();
    },
    wake: () => {
      if (started && !stopped) void drain();
    },
    retry: () => {
      waiting.clear();
      if (recheck !== null) clearTimeout(recheck);
      recheck = null;
      if (started && !stopped) void drain();
    },
    stop: () => {
      stopped = true;
      started = false;
      if (recheck !== null) clearTimeout(recheck);
      recheck = null;
      // DETACH, DO NOT WAIT — the task lane's `stop`, for the same reason. This used to await the
      // running pass, i.e. the validator's EXIT, so switching the board to another folder hung
      // until a validator in the folder being left had finished. And the claim goes with the lane:
      // after a switch `taskState` reads the NEW folder's tracker, where this task id is `gone`, so
      // a claim kept past `stop` would SIGTERM a validator that is still working its own folder.
      inFlight = null;
      signalled = null;
      setState(ValidateState.stopped, 'stopped');
      // The queue itself is NOT cleared: a pause is not a decision to skip the validations that
      // were already earned, and the tracker still holds every one of them in `validating` anyway.
      return Promise.resolve();
    },
    state: () => state,
    pending: () => queue.length,
    enforceClaim,
  };
}
