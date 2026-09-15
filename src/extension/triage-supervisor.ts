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
 * Deliberately NOT a poll loop. Nothing here spawns on a timer, and the optional `recheckMs` tick
 * never spawns by itself: it re-asks whether the live subscription is still attached to the current
 * connection (the runtime can be swapped under us when the project root changes) and, only if the
 * supervisor is idle, re-runs the same backlog SELECT the events would have triggered. A tick that
 * finds no message does nothing at all — which is why turning it up or down cannot make a worker
 * blink in and out of the Board.
 */
import type { Surreal } from 'surrealdb';
import type { MessageRecord } from '../tracker/db/schema.ts';
import { listUnprocessedMessages } from '../tracker/db/messages.ts';
import { watchTables, type TableWatch } from '../tracker/watch.ts';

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
  /** Re-attach + idle-backlog re-check tick. Never spawns on its own; see the header. */
  recheckMs?: number;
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

const DEFAULT_RECHECK_MS = 5_000;
const DEFAULT_MAX_ATTEMPTS = 3;

export function createTriageSupervisor(deps: TriageSupervisorDeps): TriageSupervisor {
  const recheckMs = deps.recheckMs ?? DEFAULT_RECHECK_MS;
  const maxAttempts = deps.maxAttemptsPerMessage ?? DEFAULT_MAX_ATTEMPTS;

  let started = false;
  let stopped = false;
  let state: TriageState = TriageState.stopped;
  let attached: { db: Surreal; watch: TableWatch } | null = null;
  let attaching = false;
  let draining: Promise<void> | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;
  /** Attempts per message id — the anti-spin cap, see `maxAttemptsPerMessage`. */
  const attempts = new Map<string, number>();

  // Only (state, detail) transitions reach `onState`. The recheck tick re-runs the same SELECT
  // and lands on the same annotation every 5s; replaying idle/held would spam the log AND re-push a
  // snapshot the Board already has. A NEW task line (`triage worker on <id>`) still emits, because
  // its detail differs.
  let last: { state: TriageState; detail: string } = { state: TriageState.stopped, detail: '' };
  const setState = (next: TriageState, detail: string): void => {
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
    draining = drainOnce().finally(() => {
      draining = null;
    });
    return draining;
  };

  const drainOnce = async (): Promise<void> => {
    while (!stopped) {
      const db = attached?.db ?? (await ensureAttached());
      if (!db || stopped) return;

      const waiting = await listUnprocessedMessages(db);
      const next = waiting.find(m => (attempts.get(String(m.id)) ?? 0) < maxAttempts);
      if (!next) {
        if (waiting.length > 0) {
          setState(TriageState.held, `${waiting.length} message(s) waiting, all past the ${maxAttempts}-attempt cap`);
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

  const tick = (): void => {
    void ensureAttached()
      .then(() => {
        // Only a re-check, never a spawn decision of its own: `drain` returns immediately when a
        // worker is in flight, and does nothing when the backlog SELECT comes back empty.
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
      setState(TriageState.idle, 'triage supervisor started');
      tick();
      timer = setInterval(tick, recheckMs);
    },
    retry: () => {
      attempts.clear();
      if (!stopped) void drain();
    },
    stop: async () => {
      stopped = true;
      started = false;
      clearInterval(timer);
      timer = undefined;
      const stale = attached;
      attached = null;
      setState(TriageState.stopped, 'triage supervisor stopped');
      await stale?.watch.kill().catch(() => undefined);
    },
    state: () => state,
  };
}
