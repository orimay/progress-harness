import type { Surreal } from 'surrealdb';
import { readSessionState, writeSessionState } from './session-state.ts';

/**
 * What THIS actor already wrote — the record a killed worker's successor has no other way to get.
 *
 * Measured 2026-08-31: a triage worker was terminated by an API 529 half-way through writing a
 * shared-context row, and its successor was handed no record of which of its steps had landed.
 * Reconstructing took FIVE read calls plus inference from side effects — `{page:order}` showed two
 * rankings had landed and that a new task existed, a `[blocked]` state revealed a `depends` call
 * had landed, and only listing the context table newest-first proved the context row had not been
 * superseded. Every one of those inferences worked only because the operation happens to surface
 * in some listing of CURRENT state; an operation whose effect is invisible there (or has since
 * been overwritten) is simply unknowable. Re-sending because the worker could not tell is what
 * produced a duplicate task on tqo7n15jvhm85mp47ja0.
 *
 * So this is a log of what LANDED, per actor, newest-first — deliberately not an audit trail of
 * the tracker. It answers one question ("did my last call go through?") and carries only what
 * answering it needs: the page, the short id it addressed, and when. Who changed a given task, and
 * to what, is a different question that the task's own history already answers.
 *
 * WHERE IT LIVES: one `session_state` row per actor, scope `write-log`, value a JSON array. Not a
 * table of its own, and not a row per write, for three reasons. (1) `session_state` already has
 * exactly the lifecycle this wants — a seven-day TTL swept by `evictStaleSessionState`, so the log
 * is bounded by the same eviction that bounds the counters instead of needing a policy of its own.
 * (2) A new table means new DDL, and `DEFINE FIELD` does not backfill: every row written before it
 * would read back `NONE`. A JSON value in an existing table has no such edge — a store upgraded
 * mid-flight simply has no log for actors that never wrote under the new code, which reads
 * identically to "this actor has written nothing yet", the honest answer in both cases.
 * (3) One row per write would need a compound id carrying a timestamp to stay unique, and reading
 * it back would be a range scan; one row per actor is a single read and a single upsert, and the
 * write path is on EVERY mutating step call, so its cost is not free-floating.
 */
export interface WriteLogEntry {
  /** The `step` page whose handler committed the write — `capture`, `enrich`, `complete`, … */
  page: string;
  /** Short id of what it addressed: the task/message the request named, or the record it created.
   *  `''` when the page writes nothing addressable by a short id (`archive-done` sweeps many). */
  target: string;
  /** ISO-8601, stamped when the log entry is appended — i.e. AFTER the write committed. */
  at: string;
  /**
   * What the write DID, when `page` + `target` cannot say it — one short clause, already rendered.
   *
   * Added for the triage page (f3s4igjgv20lkld5dcd6, ported from packages/guide-cli), where the
   * pair is genuinely ambiguous: an AC board, an extract, a link and a `done` verdict all log as
   * `triage` against the SAME message id, so a worker resuming mid-triage read identical rows and
   * could not tell which of its calls had landed. It also carries the id a triage write PRODUCES
   * (the task an extract created, the task a link attached to), which `target` structurally
   * cannot: the request named the message, so the message is the target.
   *
   * Optional, and old rows have none — `readWriteLog` requires only `page` and `at`, so a log
   * written before this field reads back intact and simply renders without the clause.
   */
  effect?: string;
}

/** Scope under which each actor's log is filed. The KEY inside it is the actor. */
export const WRITE_LOG_SCOPE = 'write-log';

/**
 * How many entries an actor's log keeps. A resuming worker is asking about the handful of calls it
 * made before it died, never about last Tuesday, and the value is one string in one row — so the
 * cap exists to keep that string small, not to express a retention policy (the table's seven-day
 * TTL is the retention policy). Oldest entries fall off the end.
 */
export const WRITE_LOG_LIMIT = 50;

/** The actor when the environment does not name one — see `resolveActor` in step.ts. */
export const UNATTRIBUTED_ACTOR = 'unattributed';

/** Append one landed write to `actor`'s log, newest-first. Called only after the write committed. */
export async function recordWrite(db: Surreal, actor: string, entry: WriteLogEntry): Promise<void> {
  const existing = await readWriteLog(db, actor);
  const next = [entry, ...existing].slice(0, WRITE_LOG_LIMIT);
  await writeSessionState(db, WRITE_LOG_SCOPE, actor, JSON.stringify(next));
}

/** What `actor` wrote, newest first. `[]` for an actor that has written nothing (or was evicted). */
export async function readWriteLog(db: Surreal, actor: string): Promise<WriteLogEntry[]> {
  const raw = await readSessionState(db, WRITE_LOG_SCOPE, actor);
  if (raw === '') return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (e): e is WriteLogEntry =>
        typeof e === 'object' &&
        e !== null &&
        typeof (e as WriteLogEntry).page === 'string' &&
        typeof (e as WriteLogEntry).at === 'string',
    );
  } catch {
    // A value this process cannot parse is a log from a shape that no longer exists. Answering
    // "nothing recorded" is wrong-but-safe; throwing would take down the page that reports it.
    return [];
  }
}

/**
 * Other actors that have a write log, newest-written first — the answer to "I was resumed and my
 * log is empty". Ported from packages/guide-cli (f3s4igjgv20lkld5dcd6): a worker cannot guess a
 * predecessor's uuid, so naming the ids that DID write recently is the only form of this answer
 * it can act on. Scoped by recency rather than listed whole — a resumed worker's predecessor died
 * minutes ago, not last week.
 */
export async function recentWriteLogActors(
  db: Surreal,
  options: { exclude?: string; limit?: number } = {},
): Promise<{ actor: string; at: string }[]> {
  const [rows] = await db.query<[{ actor: string; at: string }[]]>(
    `SELECT record::id(id)[1] AS actor, updated_at AS at FROM session_state
     WHERE record::id(id)[0] = $scope ORDER BY updated_at DESC LIMIT $limit`,
    { scope: WRITE_LOG_SCOPE, limit: (options.limit ?? 5) + 1 },
  );
  return (rows ?? [])
    .filter(r => typeof r.actor === 'string' && r.actor !== options.exclude)
    .slice(0, options.limit ?? 5)
    .map(r => ({ actor: r.actor, at: String(r.at) }));
}
