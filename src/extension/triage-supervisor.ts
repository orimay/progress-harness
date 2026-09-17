/**
 * The TRIAGE supervisor: triage runs because a message is waiting, never because somebody pressed
 * a button.
 *
 * Two mechanisms, both named explicitly in the ask, and they answer two different questions:
 *
 *   - a **SELECT** (`listUnprocessedMessages`) answers "what is already waiting?" — the backlog
 *     that exists at start-up, after a resume, and after every worker returns. A subscription can
 *     never report rows that were written before it was opened, so without this half a tracker
 *     with a full queue sits idle until the next arrival.
 *   - a **LIVE SELECT** on the `message` table (`watchTables`) answers "what just arrived?" — so a
 *     message captured from anywhere (another terminal, another window, a worker agent) wakes this
 *     supervisor on the write, with no poll interval between the arrival and the spawn.
 *
 * The invariants:
 *
 *   - ONE triage worker alive at a time. Enforced by a single `inFlight` promise, not by a lock in
 *     the store: the extension host is one JavaScript thread, so a boolean checked and set without
 *     an intervening `await` cannot race, and a second lock (in the gate or in a row) would only be
 *     a second thing to get out of sync with this one.
 *   - ONE message per worker. `drain()` takes the OLDEST eligible message, hands that single row to
 *     `spawn`, and does not look at the queue again until that worker has returned.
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
import type { MessageRecord } from '../tracker/db/schema.ts';
import { listUnprocessedMessages } from '../tracker/db/messages.ts';
import { type TableWatch, watchTables } from '../tracker/watch.ts';

/** What one spawn attempt did. `skipped` stops the drain: retrying instantly would spin. */
export const TriageSpawn = {
  /** A worker ran to completion (whatever verdict it reached). */
  worked: 'worked',
  /** No worker could be run right now — e.g. the triage lane has no profile bound. */
  skipped: 'skipped',
} as const;
export type TriageSpawn = (typeof TriageSpawn)[keyof typeof TriageSpawn];

/** Coarse supervisor state, for logs and for the Board's lane panel. */
export const TriageState = {
  stopped: 'stopped',
  /** Attached, backlog empty — waiting on the LIVE SELECT. */
  idle: 'idle',
  /** A worker is running. Exactly one, by construction. */
  working: 'working',
  /** Nothing can be spawned (unconfigured lane, or every waiting message hit the attempt cap). */
  held: 'held',
} as const;
export type TriageState = (typeof TriageState)[keyof typeof TriageState];

export interface TriageSupervisorDeps {
  /** The shared tracker connection. Called on every (re)attach so a swapped runtime is picked up. */
  connect: () => Promise<Surreal>;
  /** Run ONE triage worker on this ONE message, resolving when it has returned. */
  spawn: (message: MessageRecord) => Promise<TriageSpawn>;
  /** Told on every state change, so the host can log it / paint it. */
  onState?: (state: TriageState, detail: string) => void;
  /**
   * How many times the SAME message may be handed to a worker before the supervisor gives up on
   * it. A worker that returns without marking its message processed would otherwise be respawned
   * on that message forever — the exact spin this cap exists to stop. The message is not touched:
   * it stays in the queue for a human or for a later run.
   */
  maxAttemptsPerMessage?: number;
}

export interface TriageSupervisor {
  /** Attach the live subscription and drain whatever is already waiting. Idempotent. */
  start: () => void;
  /**
   * Forget the per-message attempt counts and look again. What this is for: a message can only be
   * `held` because no worker managed to process it, and the usual reason is a configuration the
   * user then FIXES (an unbound lane, a model the CLI rejects). Without this, fixing it would
   * leave the queue stuck until the window reloads — a button by another name.
   */
  retry: () => void;
  /** Detach and stop spawning. Any worker already running is left to finish. */
  stop: () => Promise<void>;
  /** Current state — the same value the last `onState` reported. */
  state: () => TriageState;
}

const DEFAULT_MAX_ATTEMPTS = 3;

export function createTriageSupervisor(deps: TriageSupervisorDeps): TriageSupervisor {
  const maxAttempts = deps.maxAttemptsPerMessage ?? DEFAULT_MAX_ATTEMPTS;

  let started = false;
  let stopped = false;
  let state: TriageState = TriageState.stopped;
  let attached: null | { db: Surreal; watch: TableWatch } = null;
  let attaching = false;
  let draining: null | Promise<void> = null;
  /**
   * THE ONE VARIABLE THIS LANE REACTS TO: the messages waiting to be triaged right now.
   *
   * Two writers and one reader, which is the whole supervision model. The writers are the two
   * selects the ask names — the plain SELECT (`listUnprocessedMessages`) that `start()` runs so a
   * queue that existed before this window opened is not invisible, and the LIVE SELECT on
   * `message`, whose callback re-runs that same SELECT so an arrival and a start-up are
   * indistinguishable downstream. The reader is `drainOnce`. Empty means nothing is spawned and
   * nothing waits; non-empty means one worker for one row; and the same variable is re-read after
   * the worker returns, which is how "more work → a FRESH agent, otherwise idle" falls out without
   * anybody scheduling it.
   */
  let queue: MessageRecord[] = [];
  /** Attempts per message id — the anti-spin cap, see `maxAttemptsPerMessage`. */
  const attempts = new Map<string, number>();

  // Only (state, detail) transitions reach `onState`. A burst of live events re-runs the same
  // SELECT and lands on the same annotation repeatedly; replaying idle/held would spam the log AND
  // re-push a snapshot the Board already has. A NEW task line (`triage worker on <id>`) still emits, because
  // its detail differs.
  let last: { state: TriageState; detail: string } = { state: TriageState.stopped, detail: '' };
  const setState = (next: TriageState, detail: string): void => {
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
      // Unfiltered on purpose: a message can become eligible by UPDATE too (a triage run that
      // released it), and the authoritative answer is the SELECT `drain` runs, never the event.
      const watch = await watchTables(db, ['message'], () => {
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
   * Take the oldest eligible message, run ONE worker on it, repeat until the queue is empty.
   * Re-entrant calls (a live event arriving mid-run) do not start a second pass — they are
   * absorbed by the in-flight promise, which is the one-at-a-time invariant.
   */
  const drain = (): Promise<void> => {
    if (draining) return draining;
    // See the task lane's twin: every caller discards this promise (`void drain()`), so a pass that
    // throws is reported here or nowhere at all — and "nowhere at all" is a lane that silently
    // starts nothing while the board keeps painting the state it was already in.
    draining = drainOnce()
      .catch((err: unknown) => {
        setState(
          TriageState.held,
          `the triage lane stopped on an error and started nothing: ${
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
    while (!stopped) {
      const db = attached?.db ?? (await ensureAttached());
      if (!db || stopped) return;

      queue = await listUnprocessedMessages(db);
      const waiting = queue;
      const next = waiting.find(m => (attempts.get(String(m.id)) ?? 0) < maxAttempts);
      if (!next) {
        if (waiting.length > 0) {
          setState(
            TriageState.held,
            `${waiting.length} message(s) waiting, all past the ${maxAttempts}-attempt cap`,
          );
        } else {
          setState(TriageState.idle, 'no unprocessed messages — waiting on the live subscription');
        }
        return;
      }

      const key = String(next.id);
      attempts.set(key, (attempts.get(key) ?? 0) + 1);
      setState(TriageState.working, `triage worker on ${key}`);
      const outcome = await deps.spawn(next).catch(() => TriageSpawn.skipped);
      if (outcome === TriageSpawn.skipped) {
        setState(TriageState.held, 'no triage worker could be started (lane unconfigured?)');
        return;
      }
    }
  };

  /**
   * Attach the live subscription, then run the plain SELECT once through `drain`. Both halves feed
   * `queue`; a failure here is reported, not retried on a timer (see the header).
   */
  const attachAndSelect = (): void => {
    void ensureAttached()
      .then(() => {
        if (!stopped) void drain();
      })
      .catch((err: unknown) => {
        const why = err instanceof Error ? err.message : String(err);
        setState(TriageState.held, `cannot watch the tracker: ${why}`);
      });
  };

  return {
    start: () => {
      if (started) return;
      started = true;
      stopped = false;
      setState(TriageState.idle, 'triage supervisor started');
      attachAndSelect();
    },
    retry: () => {
      attempts.clear();
      // Also the recovery path for a lane that never managed to attach: `ensureAttached` runs
      // again here, which is what the deleted tick used to be for.
      if (!stopped) attachAndSelect();
    },
    stop: async () => {
      stopped = true;
      started = false;
      queue = [];
      const stale = attached;
      attached = null;
      setState(TriageState.stopped, 'triage supervisor stopped');
      await stale?.watch.kill().catch(() => undefined);
    },
    state: () => state,
  };
}
