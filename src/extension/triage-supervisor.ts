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
 *     WHY NOT PARALLEL, though triage is read-only (asked on task scuy1v9jb68cjhx84dr4): triage is
 *     head-only (`runTriage` in tracker/step.ts). A later message can amend or follow up an
 *     earlier one, and its worker reads everything before the head as already triaged. A second
 *     worker would have to triage the next message before the one it may depend on, and would
 *     file a duplicate task or miss the amendment. So there is only ever one processable message,
 *     and only one worker has anything to do.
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
import {
  addressFulfilledMessages,
  listUnprocessedMessages,
  releaseTriageCheckout,
  requeueUntaskedMessages,
} from '../tracker/db/messages.ts';
import { type TableWatch, watchTables } from '../tracker/watch.ts';
import { NO_RULING_WAIT_MS, UNATTENDED_HOLD_MS, waitInWords } from './retry-wait.ts';
import type { AdoptedRun } from './worker-registry.ts';

/** What one spawn attempt did. `skipped` stops the drain: retrying instantly would spin. */
export const TriageSpawn = {
  /** A worker ran to completion (whatever verdict it reached). */
  worked: 'worked',
  /** No worker could be run right now — e.g. the triage lane has no profile bound. */
  skipped: 'skipped',
  /**
   * THE ACCOUNT RAN OUT MID-RUN AND THE LANE'S CHAIN HAS A STEP THAT CAN TAKE OVER NOW. The host
   * has put the capped pair on hold, so the next spawn walks past it: the lane goes straight round
   * instead of waiting out `UNATTENDED_HOLD_MS` beside a stand-in that is free. User message,
   * 2026-09-25: "If a model runs out of tokens, the other model should take over right away."
   */
  rerouted: 'rerouted',
} as const;
export type TriageSpawn = (typeof TriageSpawn)[keyof typeof TriageSpawn];

/** Coarse supervisor state, for logs and for the Board's lane panel. */
export const TriageState = {
  stopped: 'stopped',
  /** Attached, backlog empty — waiting on the LIVE SELECT. */
  idle: 'idle',
  /** A worker is running. Exactly one, by construction. */
  working: 'working',
  /** Nothing can be spawned AT ALL — an unconfigured lane, a tracker that cannot be watched. Never
   *  an attempt count: a message that keeps coming back is waited on, not given up on. */
  held: 'held',
  /**
   * MESSAGES WAITING, NEXT WORKER ON A TIMER — a message (or the lane) is serving out its wait
   * after coming back unprocessed. The task lane's `supervised` twin. Separate from `idle` since
   * 2026-10-05: the board painted "watching for work" beside "1 waiting".
   */
  supervised: 'supervised',
} as const;
export type TriageState = (typeof TriageState)[keyof typeof TriageState];

export interface TriageSupervisorDeps {
  /**
   * The worker a previous window left running in this lane, taken over at activation — asked once
   * per pass, before anything is picked. Absent, or `undefined`, when there is none left to take.
   */
  adopted?: () => AdoptedRun | undefined;
  /** The shared tracker connection. Called on every (re)attach so a swapped runtime is picked up. */
  connect: () => Promise<Surreal>;
  /** Run ONE triage worker on this ONE message, resolving when it has returned. */
  spawn: (message: MessageRecord) => Promise<TriageSpawn>;
  /** Told on every state change, so the host can log it / paint it. */
  onState?: (state: TriageState, detail: string) => void;
  /** The wait before re-serving a message that came back unprocessed. Test seam only — the default
   *  is the flat `NO_RULING_WAIT_MS` (see retry-wait.ts). */
  retryWaitMs?: number;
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
   * Stop the worker running on this message — it has left the queue, so its triage is over. See
   * `enforceClaim` below.
   */
  stopWorker?: (message: MessageRecord) => void;
  /**
   * Run ONE triage worker on an approved FINDING while the head worker runs (msg
   * i0oeepcyyew4ej7pw2ku): a finding never amends a user message, so head order does not bind it,
   * and it must not wait out a run that may take an hour. The worker pins the finding — the triage
   * page serves a pinned finding off-head. Absent = findings wait their turn in the one slot.
   */
  spawnFinding?: (message: MessageRecord) => Promise<TriageSpawn>;
}

export interface TriageSupervisor {
  /** Attach the live subscription and drain whatever is already waiting. Idempotent. */
  start: () => void;
  /**
   * Look again NOW: drop whatever wait a fruitless streak has earned and re-attach. The lane
   * recovers on its own since the cap went away, so this is no longer the only way out of a stuck
   * queue — it is the way to skip the wait when the user has just FIXED the cause (bound the lane,
   * changed the model) and does not want to sit it out.
   */
  retry: () => void;
  /** Detach and stop spawning. Any worker already running is left to finish. */
  stop: () => Promise<void>;
  /** Current state — the same value the last `onState` reported. */
  state: () => TriageState;
}

/**
 * The lane's whole queue: unprocessed messages only. A message whose tasks are all done is
 * addressed here by the machine (no verdict worker) — this runs at startup (the backfill) and on
 * every task change, since the lane watches `task` as well as `message`.
 */
async function messageWork(db: Surreal): Promise<MessageRecord[]> {
  await addressFulfilledMessages(db);
  return listUnprocessedMessages(db);
}

export function createTriageSupervisor(deps: TriageSupervisorDeps): TriageSupervisor {
  const waitFor = deps.retryWaitMs ?? NO_RULING_WAIT_MS;

  let started = false;
  let stopped = false;
  let state: TriageState = TriageState.stopped;
  let attached: null | { db: Surreal; watch: TableWatch } = null;
  let attaching = false;
  let draining: null | Promise<void> = null;
  /** A `drain()` call absorbed by the in-flight pass — it may carry a write that pass never read. */
  let drainAgain = false;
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
  /**
   * The message the last worker was given, and the flat wait before that ONE message is served
   * again after coming back unprocessed.
   *
   * NOT a cap and NOT a punishment that grows (user ruling, 2026-09-21: skipping more and more time
   * decides nothing). The other two lanes answer an empty-handed run by putting it to the judge,
   * which writes the next worker a handoff; a MESSAGE has no task context to enrich, nothing to
   * split and nothing to freeze, so there is no ruling to ask for here — only a steady re-look.
   * It never removes the message from the queue and never blocks a different one (see `drainOnce`).
   */
  let attempted: null | string = null;
  const resting = new Map<string, { count: number; until: number }>();
  // Unprocessed come-backs in a row, across whatever messages were served. Two different messages
  // failing back to back is the LANE failing (a dead MCP server, a stale host), and resting only the
  // message let the lane walk the whole backlog: 1099 sessions in two hours on 2026-09-26.
  let unprocessedInARow = 0;
  let laneRestUntil = 0;
  /** The pending "the wait is up, look again" timer, or null. */
  let wake: null | ReturnType<typeof setTimeout> = null;
  /** The message a worker is running on RIGHT NOW, or null between spawns. */
  let inFlight: null | MessageRecord = null;
  /** The message already signalled, so a burst of live events stops its worker once. */
  let signalled: null | string = null;

  /**
   * A TRIAGE WORKER ONLY RUNS WHILE ITS MESSAGE IS IN THE QUEUE — the task lane's `enforceClaim`,
   * one lane earlier. Only the final triage verdict (done, zero-work, covered_by) stamps
   * `processed_at`; per-AC extract/link leave the message the head. So the message leaving the
   * queue IS the last triage step landing, and whatever the worker does after it is a closing
   * summary turn nobody reads. AUDIT 2026-10-04: 26 of 29 triage runs spent that turn. Stopped
   * silently, same ruling as the task lane: the verdict is the event, not the process ending.
   */
  const enforceClaim = async (db: Surreal): Promise<void> => {
    const running = inFlight;
    if (!running || signalled === String(running.id)) return;
    // Held to the half it was served from: a message landing mid-verdict empties neither.
    const waiting = await listUnprocessedMessages(db).catch(() => undefined);
    if (!waiting || waiting.some(m => String(m.id) === String(running.id))) return;
    // Re-checked after the read: a burst of live events runs this concurrently.
    if (inFlight !== running || signalled === String(running.id)) return;
    signalled = String(running.id);
    deps.stopWorker?.(running);
  };

  /** The finding a second worker is on beside the head worker, or null. */
  let findingInFlight: null | MessageRecord = null;

  /**
   * THE FINDING SLOT: while the head worker runs, the oldest approved finding it is not on gets a
   * worker of its own — one at a time, and only while the head slot is busy (idle, the head slot
   * serves findings in order like any message). Re-run on every live event and when a finding
   * worker returns.
   */
  const serveFinding = async (db: Surreal): Promise<void> => {
    if (!deps.spawnFinding || findingInFlight || stopped || !inFlight) return;
    const waiting = await listUnprocessedMessages(db).catch(() => []);
    if (findingInFlight || stopped || !inFlight) return;
    const head = String(inFlight.id);
    const at = Date.now();
    const next = waiting.find(
      m =>
        m.author === 'agent' &&
        String(m.id) !== head &&
        (resting.get(String(m.id))?.until ?? 0) <= at,
    );
    if (!next) return;
    findingInFlight = next;
    await deps
      .spawnFinding(next)
      .catch(() => TriageSpawn.skipped)
      .finally(() => {
        findingInFlight = null;
      });
    await releaseTriageCheckout(db, next.id).catch(() => undefined);
    const after = await listUnprocessedMessages(db).catch(() => []);
    // Came back unprocessed: rest it, so the slot does not spin on one stuck finding.
    if (after.some(m => String(m.id) === String(next.id))) {
      resting.set(String(next.id), { count: 2, until: Date.now() + waitFor });
    }
    void drain();
    void serveFinding(db);
  };

  // The SOONER deadline wins (see task-supervisor.ts `lookAgainIn`).
  let wakeAt = Infinity;
  const scheduleWake = (ms: number): void => {
    if (stopped) return;
    const at = Date.now() + ms;
    if (wake !== null) {
      if (at >= wakeAt) return;
      clearTimeout(wake);
    }
    wakeAt = at;
    wake = setTimeout(() => {
      wake = null;
      wakeAt = Infinity;
      if (!stopped) void drain();
    }, ms);
  };

  // Only (state, detail) transitions reach `onState`. A burst of live events re-runs the same
  // SELECT and lands on the same annotation repeatedly; replaying idle/held would spam the log AND
  // re-push a snapshot the Board already has. A NEW task line (`triage worker on <id>`) still emits, because
  // its detail differs.
  let last: { state: TriageState; detail: string } = {
    state: TriageState.stopped,
    detail: '',
  };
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
      // Claim first, then drain: a running worker absorbs `drain` into the in-flight promise.
      const watch = await watchTables(db, ['message', 'task'], () => {
        void enforceClaim(db).finally(() => {
          void drain();
          void serveFinding(db);
        });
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
    // ABSORBED, NOT DROPPED — the task lane's twin, same lost wakeup: a message event landing while
    // a pass concludes "no unprocessed messages" bought nothing, and with no later write the lane
    // sat idle beside it. One more pass after a pass that ended idle; a supervised pass is waiting
    // on its own timer.
    if (draining) {
      drainAgain = true;
      return draining;
    }
    drainAgain = false;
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
        if (drainAgain && !stopped && state === TriageState.idle) void drain();
      });
    return draining;
  };

  const drainOnce = async (): Promise<void> => {
    while (!stopped) {
      // A WORKER A PREVIOUS WINDOW LEFT RUNNING IS THIS LANE'S ONE WORKER until it ends: starting
      // another beside it is two workers in a lane that runs one.
      const adopted = deps.adopted?.();
      if (adopted) {
        setState(
          TriageState.working,
          `triage worker on ${adopted.subject ?? 'its last subject'} — taken over from a previous window`,
        );
        await adopted.done.catch(() => undefined);
        continue;
      }
      const db = attached?.db ?? (await ensureAttached());
      if (!db || stopped) return;

      // A message with criteria but no linked task is not triaged — back into the queue it goes.
      await requeueUntaskedMessages(db);
      queue = await messageWork(db);

      // DID THE LAST WORKER PROCESS THE MESSAGE IT WAS GIVEN? Asked HERE, about the id that was
      // actually served, and not — as it was until 2026-09-21 — about whatever id the selection
      // below then landed on. With one stuck message the two are the same; with TWO, the lane
      // served A, asked about B, overwrote A's wait with B's and served A again, which is a hot
      // loop wearing a wait's clothes. Measured in the extension log: message:y9l4he… and
      // message:4jx2ny… alternating every six seconds, for as long as the window was open.
      if (attempted !== null) {
        const stillWaiting = queue.some(m => String(m.id) === attempted);
        if (stillWaiting) {
          const count = (resting.get(attempted)?.count ?? 0) + 1;
          // FIRST COME-BACK IS SERVED AGAIN AT ONCE (user, 2026-10-05: "pick it into work, not wait
          // for a message already waiting"). A run that stopped mid-triage leaves the message the
          // head; the next worker carries on. Only a second come-back rests it, and only that
          // counts toward the lane's streak — so a dead lane still costs four runs a minute.
          if (count === 1) {
            resting.set(attempted, { count, until: 0 });
          } else {
            resting.set(attempted, { count, until: Date.now() + waitFor });
            unprocessedInARow += 1;
            if (unprocessedInARow >= 2) laneRestUntil = Date.now() + waitFor;
          }
        } else {
          // It was processed (or deleted). Whatever it earned before, it is answered now.
          resting.delete(attempted);
          unprocessedInARow = 0;
        }
        attempted = null;
      }

      if (queue.length === 0) {
        setState(TriageState.idle, 'no unprocessed messages — waiting on the live subscription');
        return;
      }

      // A message serving out its wait DOES NOT BLOCK the ones behind it: anything else is
      // served first, and the lane comes back to it when its wait is up.
      const at = Date.now();
      if (laneRestUntil > at) {
        setState(
          TriageState.supervised,
          `${queue.length} unprocessed — the last ${unprocessedInARow} runs came back unprocessed in a row, so the lane, not the message, is failing — next worker in ${waitInWords(laneRestUntil - at)}`,
        );
        scheduleWake(laneRestUntil - at);
        return;
      }
      const next = queue.find(
        m =>
          String(m.id) !== String(findingInFlight?.id) &&
          (resting.get(String(m.id))?.until ?? 0) <= at,
      );
      if (next === undefined) {
        // Only the finding the side slot is on is left: its return drains again.
        if (queue.every(m => String(m.id) === String(findingInFlight?.id))) {
          setState(TriageState.working, `triage worker on ${String(findingInFlight?.id)}`);
          return;
        }
        const soonest = Math.min(
          ...queue
            .filter(m => String(m.id) !== String(findingInFlight?.id))
            .map(m => resting.get(String(m.id))?.until ?? 0));
        const worst = queue
          .map(m => ({ key: String(m.id), rest: resting.get(String(m.id)) }))
          .find(m => m.rest?.until === soonest);
        setState(
          TriageState.supervised,
          `${queue.length} unprocessed — ${worst?.key ?? 'the next one'} has come back unprocessed ${worst?.rest?.count ?? 1}× — trying it again in ${waitInWords(soonest - at)}`,
        );
        scheduleWake(soonest - at);
        return;
      }
      const key = String(next.id);

      attempted = key;
      setState(TriageState.working, `triage worker on ${key}`);
      inFlight = next;
      void serveFinding(db);
      const outcome = await deps
        .spawn(next)
        .catch(() => TriageSpawn.skipped)
        .finally(() => {
          inFlight = null;
          signalled = null;
        });
      // The worker is gone: a checkout it left on an unprocessed message is held by nobody, and
      // would otherwise keep the message "Being triaged" and refuse the next worker for the rest of
      // its lease (task scuy1v9jb68cjhx84dr4).
      await releaseTriageCheckout(db, next.id).catch(() => undefined);
      if (stopped) return;
      if (outcome === TriageSpawn.rerouted) {
        // Not an unprocessed come-back: nothing ran long enough to process it, so it earns no rest.
        attempted = null;
        continue;
      }
      if (outcome === TriageSpawn.skipped) {
        setState(
          TriageState.held,
          deps.skipReason?.() ?? 'no triage worker could be started (lane unconfigured?)',
        );
        // Held, but not LATCHED: binding a profile is a change no live event reports, so the lane
        // looks again by itself rather than waiting for a human to press "Look again" — same
        // ruling as the cap it replaced.
        scheduleWake(UNATTENDED_HOLD_MS);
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
      attempted = null;
      resting.clear();
      unprocessedInARow = 0;
      laneRestUntil = 0;
      if (wake !== null) clearTimeout(wake);
      wake = null;
      // Also the recovery path for a lane that never managed to attach: `ensureAttached` runs
      // again here, which is what the deleted tick used to be for.
      if (!stopped) attachAndSelect();
    },
    stop: async () => {
      stopped = true;
      started = false;
      if (wake !== null) clearTimeout(wake);
      wake = null;
      queue = [];
      const stale = attached;
      attached = null;
      setState(TriageState.stopped, 'triage supervisor stopped');
      await stale?.watch.kill().catch(() => undefined);
    },
    state: () => state,
  };
}
