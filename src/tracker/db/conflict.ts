/**
 * SurrealDB's RETRYABLE transaction conflict, and the one place that decides what to do about it.
 *
 * WHY THIS EXISTS AT ALL — the surprising part, measured for task qfhvf4fq5ubiimra7bpj:
 * `connectDb` calls `applySchema` on EVERY connect, and that batch does not only DEFINE things.
 * It ends with several UNCONDITIONAL, table-wide repair passes (`UPDATE task SET started_at =
 * NONE WHERE ...`, the questions-state sweep, the TaskQuestion.id backfill, the legacy-state
 * migrations — see db/schema.ts). Each is idempotent by construction, which is why they are
 * unguarded; but idempotent is not the same as free, and every one of them is a WRITE. So EVERY
 * guide-cli invocation opens a write transaction over the whole `task` table before it runs the
 * page the caller asked for — which is how a READ-ONLY `{"help":"ops"}` page, and a `watch` that
 * had not yet reached its live query, both came back with
 * `Transaction conflict: Transaction write conflict. This transaction can be retried`
 * while another lane was writing. The page is read-only; the CONNECTION is not.
 *
 * SINCE task 4g2oqoz24wng44nwrlax those repair passes only run when a read-only probe finds a row
 * that still needs one (`schemaRepairsPending`), so a converged tracker no longer writes `task` on
 * connect and this retry covers what is left: the connect that genuinely has migrating to do, and
 * a collision with some other lane's page write.
 *
 * THE POLICY, and why it is retry rather than report:
 *  · The engine itself states the transaction can be retried, and the observed conflicts were
 *    resolved by nothing more than running the identical command again seconds later.
 *  · The conflicting work is the startup batch, whose statements are idempotent by construction,
 *    so re-running it is safe by the same argument that lets them run unguarded in the first place.
 *  · It is BOUNDED (`CONFLICT_RETRY_BACKOFF_MS.length` re-attempts, ~575ms of backoff in total)
 *    and it retries ONLY the retryable conflict — never a connection failure, never a query the
 *    engine refused on its merits. A tracker that is genuinely down still fails fast and loudly,
 *    because a worker reading "the tracker is down" must stop rather than fabricate progress.
 *  · Backoff is jittered. Two lanes that collided once are, by definition, running at the same
 *    moment; a fixed delay makes them collide again on every attempt.
 *  · It is not unlimited, because a caller that can never get through needs to be TOLD that
 *    (`WatchOutcome.conflict` in watch.ts) rather than hang inside a retry loop.
 */

/** Escalating, and long enough in total to outlast the startup batch of a colliding process
 * (measured: a single `applySchema` against 60 seeded tasks takes tens of ms). Four re-attempts —
 * one is demonstrably not enough, since 8 simultaneous connects lost ALL 8 first attempts. */
const CONFLICT_RETRY_BACKOFF_MS = [25, 50, 150, 350];

/**
 * Is this the engine's own retryable write conflict?
 *
 * Matched on the message rather than a code because the driver surfaces it as a plain `Error`
 * whose text is the engine's, and deliberately NARROW: `Transaction conflict` alone would also
 * swallow a genuine read/write conflict the engine did not call retryable, and treating a
 * non-retryable failure as transient is how a real fault turns into a silent retry loop.
 */
export function isRetryableConflict(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes('Transaction conflict') && message.includes('can be retried');
}

/**
 * Run `operation`, re-running it on a retryable conflict with jittered backoff. Anything else —
 * and a conflict that survives every attempt — is rethrown unchanged, so the caller still sees the
 * engine's own message and can decide whether to represent it or fail.
 */
export async function retryOnConflict<T>(operation: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (attempt >= CONFLICT_RETRY_BACKOFF_MS.length || !isRetryableConflict(error)) throw error;
      const base = CONFLICT_RETRY_BACKOFF_MS[attempt] ?? 0;
      await new Promise(resolve => setTimeout(resolve, base + Math.random() * base));
    }
  }
}

/**
 * Can this query be re-sent after it lost a conflict without applying anything twice? Each
 * statement of a bare multi-statement query is its own transaction, so earlier ones may already
 * have landed; one statement, or one BEGIN…COMMIT block, rolls back whole. Any `;` short of the
 * end counts as a second statement, even inside a string — a missed retry is safe, a double write
 * is not.
 */
export function replaySafe(sql: string): boolean {
  const text = sql.trim().replace(/;\s*$/, '');
  if (/^BEGIN\b/i.test(text)) return /\bCOMMIT(\s+TRANSACTION)?$/i.test(text) && text.match(/\bCOMMIT\b/gi)?.length === 1;
  return !text.includes(';');
}

/**
 * Make every replay-safe query on `db` re-send itself on the engine's retryable conflict, the way
 * connect already does for the schema batch. A page write used to fail outright with the engine's
 * `Transaction conflict … can be retried` whenever another lane wrote at the same moment.
 * The predicate is ours, by message: the driver's own matches only 3.1.0+ servers.
 */
export function retryConflictingQueries<D extends { query: (...args: never[]) => unknown }>(db: D): D {
  const query = db.query.bind(db) as (q: unknown, b?: unknown) => { retry: (o: object) => unknown };
  db.query = ((q: unknown, b?: unknown) => {
    const sent = query(q, b);
    const text = typeof q === 'string' ? q : (q as { query: string }).query;
    return replaySafe(text)
      ? sent.retry({ attempts: CONFLICT_RETRY_BACKOFF_MS.length, retryDelay: 25, retryDelayMax: 350, retryDelayMultiplier: 2, retryDelayJitter: 0.5, retryable: isRetryableConflict })
      : sent;
  }) as unknown as D['query'];
  return db;
}
