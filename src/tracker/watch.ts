import type { Surreal, Uuid } from 'surrealdb';
import type { MessageRecord, TaskRecord } from './db/schema.ts';
import { isRetryableConflict } from './db/conflict.ts';
import {
  listFulfillmentReadyMessages,
  listUnprocessedMessages,
  requeueUntaskedMessages,
} from './db/messages.ts';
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
 * How the caller got (or did not get) its one item.
 *
 * NOTHING HERE BLOCKS ANY MORE (task e8psvvpneuj8kpyyx6bx). This used to open a `LIVE SELECT` and
 * sit on it for a bound, so an idle lane spent minutes per wake doing nothing — observed three
 * consecutive 240s empty waits, reported by the user as "if there's nothing to triage, the agent
 * must die, not wait!". The subscription half of the design did not disappear, it MOVED to the
 * side that can act on it: the supervisor (`src/extension/{task,triage}-supervisor.ts`) holds one
 * LIVE SELECT per lane for the whole session, feeds it into the lane's one reactive variable, and
 * SPAWNS a worker on the event. A worker therefore only ever asks one question — "is there an item
 * for me right now?" — and an empty answer is a reason to return, never a reason to wait.
 */
export const WatchOutcome = {
  /** An eligible row was there. */
  hit: 'hit',
  /**
   * Nothing eligible. Distinct from a `hit` carrying a null row so a caller can never read a
   * failed read as "there was nothing to do": this outcome means the tracker answered, and the
   * answer was empty. The instruction it carries is RETURN — the lane is idle and an idle lane
   * dies; the supervisor's live subscription is what starts the next one.
   */
  empty: 'empty',
  /**
   * A RETRYABLE transaction conflict outlived every retry (db/conflict.ts), so this check never
   * ran. Distinct from `empty` for the reason `empty` is distinct from a null `hit`: both carry a
   * null row, but they instruct the caller differently. `empty` says the tracker is healthy and
   * had nothing. `conflict` says the tracker is FINE but busy and this lane learned nothing —
   * respawn. Reporting one as the other is the exact failure this outcome exists to stop: the
   * conflict escaped raw, the caller's `--json` parse died, and a lenient caller read the non-hit
   * as a satisfied check and moved on.
   */
  conflict: 'conflict',
  /**
   * Anything else the check could not survive — a tracker that is actually down. Separate from
   * `conflict` because the instruction is the opposite one: STOP and report, do not respawn. It
   * exists so `--json` is parseable even here (a caller that gets no envelope at all cannot tell a
   * dead tracker from an empty queue), and it never replaces the raw diagnostics: the engine's own
   * message still goes to stderr and the exit code is still non-zero.
   */
  error: 'error',
} as const;
export type WatchOutcome = (typeof WatchOutcome)[keyof typeof WatchOutcome];

export interface WatchResult {
  outcome: WatchOutcome;
  role: WatchRole;
  /** The single item to work, or `null` on `empty`/`conflict`/`error`. A `message` row for
   * `triage`, a `task` row for `task` — the role the caller passed says which. */
  row: MessageRecord | null | TaskRecord;
  /** Only on `conflict`/`error`: the engine's own message, so the envelope never has LESS
   * information than the bare string it replaced. */
  error?: string;
}

/**
 * The ONE item this role would work right now, or null. Deliberately the same questions the rest
 * of the CLI already answers — so a watching subagent can never be handed work the tracker would
 * not have served it, and just as importantly is never told there is none when it would have.
 *
 * The triage lane owns MESSAGE work end to end, which is TWO pools in the same order the router
 * serves them (`runRouter`, step.ts): the oldest untriaged user message first, then the oldest
 * message whose linked tasks are all finished and which still owes a fulfillment verdict. Only the
 * first was asked here until task 71cd20ht71ytonzc71cp — so a worker was told `empty`, returned,
 * and the very next triage call handed it a fulfillment board for a message that had been eligible
 * the whole time. A fulfillment check has `processed_at` SET, so it is not in the unprocessed pool
 * by construction: this was never a race, and no amount of re-asking would have found it.
 *
 * The task lane stays one question — the router's own next open leaf.
 */
export async function eligibleRow(
  db: Surreal,
  role: WatchRole,
): Promise<MessageRecord | null | TaskRecord> {
  if (role === WatchRole.triage) {
    await requeueUntaskedMessages(db);
    const unprocessed = await listUnprocessedMessages(db);
    if (unprocessed[0]) return unprocessed[0];
    const fulfillmentReady = await listFulfillmentReadyMessages(db);
    return fulfillmentReady[0] ?? null;
  }
  return nextLeaf(db);
}

/**
 * ASK ONCE, ANSWER AT ONCE. One SELECT, no subscription, no bound, no timer: `hit` with the row,
 * or `empty`. There is no third, slower path — see `WatchOutcome` for where the live query went.
 */
export async function watchLane(db: Surreal, role: WatchRole): Promise<WatchResult> {
  const existing = await eligibleRow(db, role);
  return existing
    ? { outcome: WatchOutcome.hit, role, row: existing }
    : { outcome: WatchOutcome.empty, role, row: null };
}

/**
 * The envelope for a check that never happened. Callers of `guide watch --json` parse stdout, so
 * every exit has to leave a well-formed result there — a bare engine string on stderr and an empty
 * stdout is indistinguishable, to a lenient caller, from an answered check.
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
 * own. `message` backs the unprocessed/triaging counts. `claude_note` backs the notes list
 * (`listAnsweredUnacknowledgedNotes`) — a worker answering a Mechanism B note (`answerNote`) is a
 * write to `claude_note`, so without it the Notes surface repaints only when some OTHER board
 * table happens to change. `setting` backs the Findings tab's autoaccept switch and capture policy,
 * which a terminal `findings` call can change too. `liveLane` comes off the filesystem sentinels, not the store, so it is
 * NOT live here — it is refreshed by whatever snapshot a store write triggers.
 */
export const BOARD_TABLES = ['task', 'message', 'claude_note', 'setting'] as const;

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
