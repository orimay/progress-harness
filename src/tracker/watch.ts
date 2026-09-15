import type { Surreal, Uuid } from 'surrealdb';
import type { MessageRecord, TaskRecord } from './db/schema.ts';
import { isRetryableConflict } from './db/conflict.ts';
import { listUnprocessedMessages } from './db/messages.ts';
import { nextLeaf } from './db/tasks.ts';

/**
 * The LANE a spawned subagent serves — the one thing it is allowed to look at, so its context can
 * never mix two items of work (`triage` reads the message queue, `task` reads the task pool).
 */
export const WatchRole = {
  triage: 'triage',
  task: 'task',
} as const;
export type WatchRole = (typeof WatchRole)[keyof typeof WatchRole];

/**
 * How the caller got (or did not get) its one item. Every outcome here is DISTINCT on purpose: a
 * timeout must never be reported as an empty hit, because "nothing appeared within the bound"
 * (respawn me, or stop) and "there was nothing to do" are the same VALUE but different
 * instructions, and a `null` row alone cannot tell them apart from a failed read. `conflict` and
 * `error` extend that same principle to the two ways a wait can fail to happen at all — see their
 * own comments for why THEY are not one outcome either.
 */
export const WatchOutcome = {
  /** An eligible row was already there — returned without ever opening a live query. */
  hit: 'hit',
  /** Nothing was there; a row was CREATEd during the wait and woke us. */
  woken: 'woken',
  /** The bound elapsed with nothing eligible. Not an error. */
  timeout: 'timeout',
  /**
   * A RETRYABLE transaction conflict outlived every retry (db/conflict.ts), so this wait never
   * ran. Distinct from `timeout` for the same reason `timeout` is distinct from an empty `hit`:
   * both carry a null row, but they instruct the caller differently. `timeout` says the tracker is
   * healthy and had nothing — go idle if you like. `conflict` says the tracker is FINE but busy
   * and this lane learned nothing — respawn, because a message that landed in this window was
   * handed to nobody. Reporting one as the other is the exact failure this outcome exists to stop:
   * the conflict escaped raw, the caller's `--json` parse died, and a lenient caller read the
   * non-hit as a satisfied wait and moved on.
   */
  conflict: 'conflict',
  /**
   * Anything else the wait could not survive — a tracker that is actually down. Separate from
   * `conflict` because the instruction is the opposite one: STOP and report, do not respawn. It
   * exists so `--json` is parseable even here (a caller that gets no envelope at all cannot tell a
   * dead tracker from a satisfied wait), and it never replaces the raw diagnostics: the engine's
   * own message still goes to stderr and the exit code is still non-zero.
   */
  error: 'error',
} as const;
export type WatchOutcome = (typeof WatchOutcome)[keyof typeof WatchOutcome];

/** The table each role watches — a live query needs a table name, and only these two exist. */
const ROLE_TABLE = {
  [WatchRole.triage]: 'message',
  [WatchRole.task]: 'task',
} as const;

/** The default bound: tens of seconds, never unbounded. A subagent that blocks forever is
 * indistinguishable from a hung one, and the spawning main thread needs its worker to come back
 * (with `timeout`) so it can decide whether to respawn or go idle. */
export const WATCH_TIMEOUT_MS = 30000;

export interface WatchResult {
  outcome: WatchOutcome;
  role: WatchRole;
  /** The single item to work, or `null` on `timeout`/`conflict`/`error`. A `message` row for
   * `triage`, a `task` row for `task` — the role the caller passed says which. */
  row: MessageRecord | null | TaskRecord;
  /** Only on `conflict`/`error`: the engine's own message, so the envelope never has LESS
   * information than the bare string it replaced. */
  error?: string;
}

export interface WatchOptions {
  /** Override the bound (tests use a few hundred ms). */
  timeoutMs?: number;
}

/**
 * The ONE item this role would work right now, or null. Deliberately the same questions the rest
 * of the CLI already answers — the oldest untriaged user message, and the router's own next open
 * leaf — so a watching subagent can never be handed work the tracker would not have served it.
 */
export async function eligibleRow(
  db: Surreal,
  role: WatchRole,
): Promise<MessageRecord | null | TaskRecord> {
  if (role === WatchRole.triage) {
    const unprocessed = await listUnprocessedMessages(db);
    return unprocessed[0] ?? null;
  }
  return nextLeaf(db);
}

/**
 * Check, then (only if empty) WAIT — the primitive the LIVE-SELECT orchestration is built on.
 *
 * 1. Ask for an eligible row. If there is one, return it as `hit` and never open a live query:
 *    the common case must cost one SELECT, not a subscription and a teardown.
 * 2. Otherwise open a `LIVE SELECT` on this role's table over the caller's EXISTING connection
 *    (the daemon socket from `db/daemon.ts`; no second connection, no second server) and block for
 *    at most `timeoutMs`. Every CREATE re-asks the eligibility question rather than trusting the
 *    reported row — a live query sees rows the lane must ignore (a `claude` note is a `message`
 *    row but never triage work), and the answer is authoritative where the raw event is not.
 * 3. If the bound elapses first, return `timeout` with `row: null`.
 *
 * Waking on CREATE only is deliberate and sufficient: an existing row that becomes eligible by
 * UPDATE (a question answered, a blocker cleared) is caught by the next check after the bound —
 * which is what the bound is for.
 */
export async function watchLane(
  db: Surreal,
  role: WatchRole,
  options: WatchOptions = {},
): Promise<WatchResult> {
  const timeoutMs = options.timeoutMs ?? WATCH_TIMEOUT_MS;

  const existing = await eligibleRow(db, role);
  if (existing) return { outcome: WatchOutcome.hit, role, row: existing };

  const [queryId] = await db.query<[Uuid]>(`LIVE SELECT * FROM ${ROLE_TABLE[role]}`);
  const subscription = await db.liveOf(queryId);
  try {
    // Re-check now that the subscription exists: a row created between the check above and this
    // point would be reported by nobody, and waiting out the whole bound for work that is already
    // sitting there is the one failure this primitive exists to prevent. Still a `hit` — no wake
    // happened.
    const raced = await eligibleRow(db, role);
    if (raced) return { outcome: WatchOutcome.hit, role, row: raced };

    const row = await new Promise<MessageRecord | null | TaskRecord>(resolve => {
      let settled = false;
      // `timer`/`unsubscribe` are declared below and only ever read from an async callback, so
      // they are assigned long before `finish` can run.
      const finish = (result: MessageRecord | null | TaskRecord): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        unsubscribe();
        resolve(result);
      };
      const timer = setTimeout(() => {
        finish(null);
      }, timeoutMs);
      const unsubscribe = subscription.subscribe(message => {
        if (message.action !== 'CREATE' || settled) return;
        void eligibleRow(db, role)
          .then(candidate => {
            if (candidate) finish(candidate);
          })
          .catch(() => {
            // A read that failed mid-wait is not a reason to report work: keep waiting, and let
            // the bound end the wait as a clean timeout.
          });
      });
    });

    return row
      ? { outcome: WatchOutcome.woken, role, row }
      : { outcome: WatchOutcome.timeout, role, row: null };
  } finally {
    // Never leave a live query on the shared daemon behind — one per spawned subagent would
    // accumulate for the daemon's whole lifetime.
    await subscription.kill().catch(() => {
      // Already dead (connection closed under us) — nothing to clean up.
    });
  }
}

/**
 * The envelope for a wait that never happened. Callers of `guide watch --json` parse stdout, so
 * every exit has to leave a well-formed result there — a bare engine string on stderr and an empty
 * stdout is indistinguishable, to a lenient caller, from a satisfied wait, and that is precisely
 * how a collapsed 1-second "wait" got read as a served 240-second one.
 *
 * The two failure outcomes are NOT merged: `conflict` means the tracker is healthy and merely
 * busy (respawn me), `error` means it is not (stop). See `WatchOutcome`.
 */
export function watchFailure(error: unknown, role: WatchRole): WatchResult {
  return {
    outcome: isRetryableConflict(error) ? WatchOutcome.conflict : WatchOutcome.error,
    role,
    row: null,
    error: error instanceof Error ? error.message : String(error),
  };
}

/**
 * The tables every Board surface is painted from. `task` carries the task rows AND the embedded
 * `questions` array (schema.ts defines no `question` table — `listOpenQuestions` walks `task`
 * rows), so parking and answering a question are UPDATEs on `task`, not writes to a table of their
 * own. `message` backs the unprocessed/triaging counts. `liveLane` comes off the filesystem
 * sentinels, not the store, so it is NOT live here — it is refreshed by whatever snapshot a store
 * write triggers.
 */
export const BOARD_TABLES = ['task', 'message'] as const;

/** A set of live queries, killed together. Never leave these behind on the shared daemon. */
export interface TableWatch {
  kill: () => Promise<void>;
}

/**
 * Notify `onChange` on EVERY write to `tables` — the push side a dashboard needs, as opposed to
 * `watchLane` above, which waits for one eligible row and then stops.
 *
 * Deliberately unfiltered by action: a CREATE-only subscription (all `watchLane` can afford,
 * because it only ever waits for work to APPEAR) looks correct while a count climbs and never lets
 * it fall again — answering a question UPDATEs its task row, and only an UPDATE-aware listener can
 * repaint that. The callback carries no row payload on purpose: the authoritative answer is a
 * fresh read, exactly as in `watchLane`; a live event is only the trigger.
 */
export async function watchTables(
  db: Surreal,
  tables: readonly string[],
  onChange: (table: string, action: string) => void,
): Promise<TableWatch> {
  const subscriptions: Awaited<ReturnType<Surreal['liveOf']>>[] = [];
  const kill = async (): Promise<void> => {
    for (const subscription of subscriptions) {
      await subscription.kill().catch(() => {
        // Already dead (connection closed under us) — nothing to clean up.
      });
    }
  };
  try {
    for (const table of tables) {
      const [queryId] = await db.query<[Uuid]>(`LIVE SELECT * FROM ${table}`);
      const subscription = await db.liveOf(queryId);
      subscriptions.push(subscription);
      subscription.subscribe(message => {
        onChange(table, message.action);
      });
    }
  } catch (err) {
    // A partially opened set is still a set of live queries on the shared daemon.
    await kill();
    throw err;
  }
  return { kill };
}
