import { RecordId, type Surreal } from 'surrealdb';
import type { ContextRecord } from './schema.ts';
import { cosineSimilarity, embed } from '../embed.ts';
import { msOf } from './schema.ts';

/**
 * Context table write/read helpers (spec "Context sub-flow" + "`context` table" schema section).
 * Mirrors `db/tasks.ts`'s conventions: options.embedding lets tests skip the real model,
 * NULL ≠ NONE (optional fields omitted, never passed as null), single write path per operation.
 */

/** `text + tags` embedding source — context has no title, so this can't reuse `embed.ts`'s
 * `embeddingText()` (which is typed for task's title/summary/tags shape). */
function contextEmbeddingText(t: { text: string; tags: string[] }): string {
  return `${t.text} | ${t.tags.join(',')}`;
}

/**
 * Every whole-table read of `context`, oldest first — the ONE ordering the table's readers share.
 *
 * A bare `SELECT * FROM context` returns rows in NO defined order, and it is not insertion order
 * in practice: spawning the `{"page":"context","view":"duplicates"}` path 30x on identical seed
 * data returned the two rows swapped in 2 of 30 runs (measured, `635mdwg911rcgx6yhij9`), which is
 * what made `findNearDuplicateContextPairs` label the NEWER row `older` and emit a
 * `supersede-context` call that retired the keeper.
 *
 * `id` is the tie-break because `created_at` resolves to MILLISECONDS (`time::format(...,"%9f")`
 * prints zeros below `.000`), so two rows written inside one millisecond share the key and
 * `ORDER BY created_at` alone has nothing left to sort by. Record ids are RANDOM, not monotonic,
 * so the tie-break buys determinism — the same rows always come back in the same order — but NOT
 * chronology: no reader may treat the relative order of two same-millisecond rows as "which came
 * first". A test that needs that distinction has to write the rows in different milliseconds
 * (`test-utils.ts`'s `clockTick()`).
 */
const CONTEXT_OLDEST_FIRST = 'SELECT * FROM context ORDER BY created_at ASC, id ASC';

/** Resolves a set of context ids in one primary-key lookup (`FROM $ids`, not `WHERE id IN $ids`
 * — the latter degrades to a table scan). Ids with no row are simply absent from the result, which
 * is what the callers' `if (row)` guards already expect. */
async function contextsByIds(
  db: Surreal,
  ids: RecordId<'context'>[],
): Promise<Map<string, ContextRecord>> {
  if (ids.length === 0) return new Map();
  const [rows] = await db.query<[ContextRecord[]]>('SELECT * OMIT embedding FROM $ids', { ids });
  return new Map((rows ?? []).map(c => [c.id.toString(), c] as const));
}

export interface InsertContextOptions {
  /** Pre-computed embedding — lets tests skip loading the real model. */
  embedding?: number[];
  /** `user` = written by the user; such a row never starts an orphan countdown. */
  author?: 'user';
}

/** Insert a context entry. Embedding computed from `text + tags` unless `options.embedding` is given. */
export async function insertContext(
  db: Surreal,
  fields: { text: string; tags?: string[] },
  options: InsertContextOptions = {},
): Promise<ContextRecord> {
  const tags = fields.tags ?? [];
  const embedding =
    options.embedding ?? (await embed(contextEmbeddingText({ text: fields.text, tags })));
  const [rows] = await db.query<[ContextRecord[]]>(
    'CREATE context SET text = $text, tags = fn::tag_refs($tags), embedding = $embedding, author = $author',
    { text: fields.text, tags, embedding, author: options.author },
  );
  const row = rows?.[0];
  if (!row) throw new Error('insertContext: CREATE returned no row');
  return row;
}

/**
 * Fetches the context records behind a task's `context_refs` array, in the array's order —
 * the `context` page's "Context: [N entries]" display needs each entry's text/tags, and the task record
 * only carries record ids. Ids whose record no longer exists are silently skipped (REFERENCE ON
 * DELETE THEN keeps the arrays clean, so a miss here is a same-instant race at worst).
 */
export async function getContexts(
  db: Surreal,
  ids: RecordId<'context'>[],
): Promise<ContextRecord[]> {
  const entries: ContextRecord[] = [];
  for (const id of ids) {
    const [rows] = await db.query<[ContextRecord[]]>('SELECT * FROM $id', { id });
    const row = rows?.[0];
    if (row) entries.push(row);
  }
  return entries;
}

/**
 * Resolves a display-form context short id (what `display.ts`'s `shortId()` prints, with or
 * without the `context:` prefix) back to its row — the context twin of `db/tasks.ts`'s
 * `findTaskByShortId`. A step page naming a context entry has nothing but that short id, and
 * `getContexts` needs a `RecordId` it cannot build.
 */
export async function findContextByShortId(
  db: Surreal,
  shortId: string,
): Promise<ContextRecord | null> {
  const bare = shortId.startsWith('context:') ? shortId.slice('context:'.length) : shortId;
  const [rows] = await db.query<[ContextRecord[]]>('SELECT * FROM $id', {
    id: new RecordId('context', bare),
  });
  return rows?.[0] ?? null;
}

export interface ContextSearchResult {
  entry: ContextRecord;
  similarity: number;
  /** Count of tasks currently referencing this entry via `task.context_refs`. */
  taskCount: number;
}

/**
 * Count of tasks currently referencing `ctxId` via `task.context_refs` — the ONLY working
 * reverse-lookup form on this build: `<~(task FIELD context_refs)` (`.refs()` and
 * `<~table(field)` are broken, see spike/references.ts). Shared by `searchContext`'s per-match
 * count and `context-flow.ts`'s post-edit "N open tasks may be affected" prompt.
 */
export async function contextTaskCount(db: Surreal, ctxId: RecordId<'context'>): Promise<number> {
  const [rows] = await db.query<[{ tasks: RecordId<'task'>[] }[]]>(
    'SELECT <~(task FIELD context_refs) AS tasks FROM $id',
    { id: ctxId },
  );
  return rows?.[0]?.tasks?.length ?? 0;
}

/**
 * Full task records referencing `ctxId` via `task.context_refs` — a context search needs to show
 * WHICH tasks reference a match, not just `contextTaskCount`'s number.
 *
 * ADJUDICATED (y7zj3nj9lsk3yk7ea6mk): NOT unreferenced — the "NO step page calls this today"
 * claim this docblock used to carry is stale, and the name it was audited under
 * (`getTasksReferencingContext`) never existed. Live production callers: four in `step.ts`
 * (`link-context`, its `clear` unlink branch, `supersede-context`, `delete-context`) plus
 * `unlinkContext`, `supersedeContexts` and `mergeContexts` in this module. No verdict needed.
 *
 * Same reverse-lookup query as `contextTaskCount`, re-fetched as full task ids since the caller
 * needs titles to display.
 */
export async function getReferencingTasks(
  db: Surreal,
  ctxId: RecordId<'context'>,
): Promise<RecordId<'task'>[]> {
  const [rows] = await db.query<[{ tasks: RecordId<'task'>[] }[]]>(
    'SELECT <~(task FIELD context_refs) AS tasks FROM $id',
    { id: ctxId },
  );
  return rows?.[0]?.tasks ?? [];
}

export interface SearchContextOptions {
  /** Pre-computed query embedding — lets tests skip loading the real model. */
  embedding?: number[];
}

/**
 * Semantic search over the context table (spec "Context sub-flow" — "Similar existing" list, and
 * the `context` page's search). KNN candidate selection via the HNSW `<|K,COSINE|>` operator
 * (`k` is interpolated as a literal, matching every existing
 * `<|N,COSINE|>` call site; it's an internal integer, never user text), exact score via
 * `vector::similarity::cosine`. Reverse task-reference count per entry via the ONLY working
 * reverse-lookup form on this build: `<~(task FIELD context_refs)` (`.refs()` and
 * `<~table(field)` are broken — see spike/references.ts).
 */
export async function searchContext(
  db: Surreal,
  text: string,
  k = 5,
  options: SearchContextOptions = {},
): Promise<ContextSearchResult[]> {
  const emb = options.embedding ?? (await embed(text));
  const kInt = Math.max(1, Math.trunc(k));
  const [rows] = await db.query<[(ContextRecord & { similarity: number })[]]>(
    `SELECT *, vector::similarity::cosine(embedding, $emb) AS similarity FROM context
     WHERE embedding <|${kInt},COSINE|> $emb
     ORDER BY similarity DESC`,
    { emb },
  );

  const results: ContextSearchResult[] = [];
  for (const row of rows ?? []) {
    const { similarity, ...entry } = row;
    const taskCount = await contextTaskCount(db, entry.id);
    results.push({ entry: entry as ContextRecord, similarity, taskCount });
  }
  return results;
}

/**
 * Links a task to a context entry (spec "Context sub-flow"): adds `ctxId` to
 * `task.context_refs` (read-modify-write, deduped — the field has no DEFAULT, so a blind `+=`
 * would fail on a task that has never referenced any context yet) AND resets that context's
 * `counter` to NONE (spec "Counter maintenance": "any mutation that adds a context_refs
 * reference resets that context's counter = NONE" — it's referenced again, no longer orphaned).
 */
export async function linkContext(
  db: Surreal,
  taskId: RecordId<'task'>,
  ctxId: RecordId<'context'>,
): Promise<void> {
  const [rows] = await db.query<[{ context_refs?: RecordId<'context'>[] }[]]>(
    'SELECT context_refs FROM $id',
    { id: taskId },
  );
  const existing = rows?.[0]?.context_refs ?? [];
  if (!existing.some(r => r.toString() === ctxId.toString())) {
    await db.query('UPDATE $id SET context_refs = $refs', {
      id: taskId,
      refs: [...existing, ctxId],
    });
  }
  await db.query('UPDATE $id SET counter = NONE', { id: ctxId });
}

/**
 * Unlinks a task from a context entry — the symmetric write path to `linkContext` (spec: "unlink
 * from a referencing task").
 *
 * ADJUDICATED (y7zj3nj9lsk3yk7ea6mk): NOT unreferenced — the "NO step page exposes it today"
 * claim this docblock used to carry is stale. `{"page":"link-context","task":"<id>",
 * "context":"<id>","clear":true}` calls it (`step.ts`), and re-arms the countdown only when no
 * other task still references the row. No verdict needed.
 *
 * Read-modify-write
 * strip of `ctxId` out of `taskId.context_refs` (mirrors `db/tasks.ts`'s `removeBlockers`), then,
 * if no OTHER task still references `ctxId` afterward, starts its orphan countdown (`counter =
 * 1000`) — mirroring `db/tasks.ts`'s `orphanCheckContexts` (used by completion/delete/merge), but
 * scoped to just this one entry since the caller already knows exactly which entry changed.
 */
export async function unlinkContext(
  db: Surreal,
  taskId: RecordId<'task'>,
  ctxId: RecordId<'context'>,
): Promise<void> {
  const [rows] = await db.query<[{ context_refs?: RecordId<'context'>[] }[]]>(
    'SELECT context_refs FROM $id',
    { id: taskId },
  );
  const remaining = (rows?.[0]?.context_refs ?? []).filter(r => r.toString() !== ctxId.toString());
  await db.query('UPDATE $id SET context_refs = $refs', { id: taskId, refs: remaining });

  const stillReferenced = (await getReferencingTasks(db, ctxId)).length > 0;
  if (!stillReferenced) {
    await db.query('UPDATE $id SET counter = $counter', {
      counter: CONTEXT_ORPHAN_COUNTER,
      id: ctxId,
    });
  }
}

export interface SupersedeResult {
  /** Number of tasks whose `context_refs` were moved off the retired row onto the replacement. */
  repointed: number;
}

/**
 * Marks `newId` as superseding `oldId` (spec "Contradiction? Mark old as superseded?") AND MOVES
 * every task reference from the retired row onto the replacement.
 *
 * The mark alone was not enough, measured live on a FIVE-deep working-rules chain: retiring a row
 * left every citing task pointing at it, so tasks kept being briefed from a row the page itself
 * flags "do not act on it", while the only live row in the chain reported `referenced by no task —
 * orphan countdown` and was ticking toward deletion. The references were the whole point of the
 * refresh, and they never moved. So the repoint happens HERE, at the single write point, rather
 * than as a forward-resolve at read time: `task.context_refs` has many readers (the `context`
 * page, `display.ts`'s `[+N ctx]` marker, every briefing that loads a task's context) and a
 * read-side redirect would have to be re-implemented, correctly, in each of them.
 *
 * `linkContext` does the adding half — it also resets the replacement's `counter` to NONE, which
 * is exactly the orphan-countdown cure. The removal half is written directly rather than through
 * `unlinkContext`, because that would start the RETIRED row's countdown at 1000: a retirement is
 * not an orphan, and this page promises the row "stays readable" (`orphanCheckContexts` in
 * db/tasks.ts holds the same exemption for the same reason).
 *
 * NOT undone by `unsupersedeContext`: `"clear": true` restores the flag's absence, but nothing
 * records WHICH tasks were repointed, so the moved references stay moved.
 */
export async function supersedeContext(
  db: Surreal,
  oldId: RecordId<'context'>,
  newId: RecordId<'context'>,
): Promise<SupersedeResult> {
  await db.query('UPDATE $id SET supersedes = $old', { id: newId, old: oldId });

  const referencing = await getReferencingTasks(db, oldId);
  for (const taskId of referencing) {
    await linkContext(db, taskId, newId);
    const [rows] = await db.query<[{ context_refs?: RecordId<'context'>[] }[]]>(
      'SELECT context_refs FROM $id',
      { id: taskId },
    );
    const remaining = (rows?.[0]?.context_refs ?? []).filter(
      r => r.toString() !== oldId.toString(),
    );
    await db.query('UPDATE $id SET context_refs = $refs', { id: taskId, refs: remaining });
  }
  return { repointed: referencing.length };
}

export interface CorrectionEntry {
  /** The row that is stale on ONE point — everything else in it still stands. */
  stale: ContextRecord;
  /** The row whose `corrects` array names `stale`. */
  correctedBy: ContextRecord;
}

/**
 * Marks `correctionId` as PARTLY correcting `staleId` — the lighter relation next to
 * `supersedeContext`, for a row that is right except on one sentence.
 *
 * `supersedeContext` is all-or-nothing by design: the retired row prints "do not act on it" and
 * sorts below every live match, which retracts everything in it that is still TRUE. That is why
 * two known-stale rows were deliberately left unmarked rather than retired whole. This relation
 * annotates without demoting: nothing is retracted, nothing is re-sorted, and no task reference
 * is moved (the corrected row is still the right row to be briefed from).
 *
 * The pointer lives on the CORRECTING row, the same direction `supersedes` does — but as an
 * ARRAY, because one correction commonly overturns the same sentence in several rows, and a
 * single-valued field would force one duplicate correction row per stale row. Read-modify-write
 * deduped, mirroring `linkContext`: the field has no DEFAULT, so a blind `+=` would fail on a row
 * that has never corrected anything.
 */
export async function correctContext(
  db: Surreal,
  staleId: RecordId<'context'>,
  correctionId: RecordId<'context'>,
): Promise<void> {
  if (staleId.toString() === correctionId.toString()) {
    throw new Error(`correctContext: ${staleId.toString()} cannot correct itself`);
  }
  const [rows] = await db.query<[{ corrects?: RecordId<'context'>[] }[]]>(
    'SELECT corrects FROM $id',
    { id: correctionId },
  );
  const existing = rows?.[0]?.corrects ?? [];
  if (existing.some(r => r.toString() === staleId.toString())) return;
  await db.query('UPDATE $id SET corrects = $corrects', {
    id: correctionId,
    corrects: [...existing, staleId],
  });
}

/** Drops one partial-correction pointer — the symmetric write path to `correctContext`, and what
 * the `correct-context` page's `"clear": true` calls. Read-modify-write strip, so the correcting
 * row's OTHER corrections survive (that is the difference from `unsupersedeContext`, whose target
 * relation is single-valued). */
export async function uncorrectContext(
  db: Surreal,
  staleId: RecordId<'context'>,
  correctionId: RecordId<'context'>,
): Promise<void> {
  const [rows] = await db.query<[{ corrects?: RecordId<'context'>[] }[]]>(
    'SELECT corrects FROM $id',
    { id: correctionId },
  );
  const remaining = (rows?.[0]?.corrects ?? []).filter(r => r.toString() !== staleId.toString());
  await db.query('UPDATE $id SET corrects = $corrects', { id: correctionId, corrects: remaining });
}

/** Every partial-correction pair in the table — derived, like `listSupersededContexts`, by reading
 * each row's own pointers rather than a stored back-reference. `corrects` is `option<array<...>>`
 * and `DEFINE FIELD` does not backfill, so every row written before the column existed reads it
 * as NONE: the `?? []` is load-bearing, not defensive. */
export async function listContextCorrections(db: Surreal): Promise<CorrectionEntry[]> {
  const [rows] = await db.query<[ContextRecord[]]>(
    'SELECT * OMIT embedding FROM context WHERE corrects != [] AND corrects != NONE ORDER BY created_at ASC, id ASC',
  );
  const all = rows ?? [];
  const byId = await contextsByIds(
    db,
    all.flatMap(c => c.corrects ?? []),
  );

  const result: CorrectionEntry[] = [];
  for (const entry of all) {
    for (const staleRef of entry.corrects ?? []) {
      const stale = byId.get(staleRef.toString());
      if (stale) result.push({ stale, correctedBy: entry });
    }
  }
  return result;
}

export interface UpdateContextTextOptions {
  /** Pre-computed embedding — lets tests skip loading the real model. */
  embedding?: number[];
}

/**
 * Rewrites a context entry's text (spec "extend"/"edit"/"replace" — all three end up here: the
 * only difference between them is how the caller composed `newText`). Text and embedding are
 * ALWAYS updated together (spec "Embedding and text fields always updated together — no way to
 * update summary/tags without recomputing embedding") — tags are read from the current record
 * unless the embedding is supplied pre-computed.
 */
export async function updateContextText(
  db: Surreal,
  id: RecordId<'context'>,
  newText: string,
  options: UpdateContextTextOptions = {},
): Promise<ContextRecord> {
  let embedding = options.embedding;
  if (!embedding) {
    const [rows] = await db.query<[{ tags: string[] }[]]>('SELECT tags FROM $id', { id });
    const tags = rows?.[0]?.tags ?? [];
    embedding = await embed(contextEmbeddingText({ text: newText, tags }));
  }
  const [rows] = await db.query<[ContextRecord[]]>(
    'UPDATE $id SET text = $text, embedding = $embedding',
    { id, text: newText, embedding },
  );
  const row = rows?.[0];
  if (!row) throw new Error(`updateContextText: context ${id.toString()} not found`);
  return row;
}

/**
 * The whole context table, newest first — the browse view behind `{"page":"context"}`.
 *
 * Every other lister here filters to one review pool (`listCountingDownContexts` = orphaned,
 * `listSupersededContexts` = superseded), and `getContexts` needs the ids up front. A reader who
 * has no id and no pool in mind — the case the table was unreadable in — had nothing to call.
 */
export async function listContexts(db: Surreal): Promise<ContextRecord[]> {
  const [rows] = await db.query<[ContextRecord[]]>(
    'SELECT * OMIT embedding FROM context ORDER BY created_at DESC, id DESC',
  );
  return rows ?? [];
}

/** The `expiring` page's context review pool: every context entry with an active countdown (`counter IS NOT NONE` —
 * orphaned, ticking toward deletion), sorted ascending so the closest-to-expiry entry (including
 * any already at/below zero) reviews first. */
/** The counter orphaning stamps on a context row (`counter = 1000`), and therefore the ceiling of
 * every live countdown — a horizon of this value selects the whole counting-down pool. */
export const CONTEXT_ORPHAN_COUNTER = 1000;

export async function listCountingDownContexts(
  db: Surreal,
  within: number,
): Promise<ContextRecord[]> {
  // Filtered and sorted BY THE DATABASE, not by JS over the whole table. `created_at, id` trails
  // `counter` so that entries sharing a countdown keep `CONTEXT_OLDEST_FIRST`'s order — which is
  // what the old JS did, since `Array.prototype.sort` is stable over the order that query returned.
  //
  // `counter > -1e308` and NOT `counter != NONE`, though they select the same rows: only the range
  // test can use the `context_counter` index. `!=` and `IS NOT NONE` both compile to a table scan
  // (`EXPLAIN`), the same trap `LIVE_STATES` documents for `state` in db/tasks.ts. The bound is the
  // bottom of the double range rather than `0`, so a counter that ever goes negative still counts
  // as counting down instead of silently dropping out of the review pool.
  //
  // `counter <= $within` bounds the read to rows actually near expiry — a RANGE on the indexed
  // column rather than a `LIMIT`, which would still sort the whole pool before throwing the tail
  // away. The totals the `expiring` page prints come from `countCountingDownContexts` instead.
  // `OMIT embedding` because none of these rows' 384 floats are read: the page prints a counter
  // and a clamped snippet of `text`.
  const [rows] = await db.query<[ContextRecord[]]>(
    'SELECT * OMIT embedding FROM context WHERE counter > -1e308 AND counter <= $within ' +
      'ORDER BY counter ASC, created_at ASC, id ASC',
    { within },
  );
  return rows ?? [];
}

/** How many rows `listCountingDownContexts` is showing the head of, and how many of those are
 * already at zero — the `expiring` page wants both as NUMBERS (a total and an "already expired"
 * tally), so the database counts and the wire carries two integers. */
export async function countCountingDownContexts(
  db: Surreal,
): Promise<{ atZero: number; total: number }> {
  const [totals, zeros] = await db.query<[{ n: number }[], { n: number }[]]>(
    'SELECT count() AS n FROM context WHERE counter > -1e308 GROUP ALL;' +
      'SELECT count() AS n FROM context WHERE counter > -1e308 AND counter <= 0 GROUP ALL;',
  );
  return { atZero: zeros?.[0]?.n ?? 0, total: totals?.[0]?.n ?? 0 };
}

export interface SupersededEntry {
  /** The OLDER entry — the one actually superseded. */
  old: ContextRecord;
  /** The NEWER entry whose `supersedes` field points at `old`. */
  supersededBy: ContextRecord;
}

/** The `supersede-context` page's review pool: every context entry that is superseded by another — derived (there's no
 * stored `is_superseded` flag) by finding, for each entry, whichever OTHER entry's `supersedes`
 * points back at it. */
export async function listSupersededContexts(db: Surreal): Promise<SupersededEntry[]> {
  const [rows] = await db.query<[ContextRecord[]]>(
    'SELECT * OMIT embedding FROM context WHERE supersedes != NONE ORDER BY created_at ASC, id ASC',
  );
  const all = rows ?? [];
  const byId = await contextsByIds(
    db,
    all.flatMap(c => (c.supersedes ? [c.supersedes] : [])),
  );

  const result: SupersededEntry[] = [];
  for (const entry of all) {
    if (!entry.supersedes) continue;
    const old = byId.get(entry.supersedes.toString());
    if (old) result.push({ old, supersededBy: entry });
  }
  return result;
}

/** The `supersede-context` page's un-supersede op — clears whichever entry's `supersedes` points at `oldId`, so `oldId`
 * no longer shows up in `listSupersededContexts` (spec: "mark active again"). */
export async function unsupersedeContext(db: Surreal, oldId: RecordId<'context'>): Promise<void> {
  await db.query('UPDATE context SET supersedes = NONE WHERE supersedes = $old', { old: oldId });
}

/** The one context-table delete path (mirrors `db/tasks.ts`'s `deleteTaskDeep` single-path
 * invariant) — used by the `delete-context` page and by `mergeContexts`'s fold side. The
 * `supersedes` field's `REFERENCE ON DELETE UNSET` clause handles cleanup on the referencing side
 * automatically; `task.context_refs`'s `REFERENCE ON DELETE THEN` strips this id from every task
 * that referenced it. */
export async function deleteContext(db: Surreal, id: RecordId<'context'>): Promise<void> {
  await db.query('DELETE $id', { id });
}

export interface TaskContextNode {
  taskId: RecordId<'task'>;
  parentId?: RecordId<'task'>;
  linkedMessageIds: RecordId<'message'>[];
}

export interface LoadedTaskContext {
  task: TaskContextNode;
  parentContext?: LoadedTaskContext;
}

/**
 * Recursively loads task context: loads the task, its linked messages, parent task, and continues
 * upward to grandparent. Handles null parents (root), circular references via visited set,
 * and recursion depth limit (max 100 levels).
 *
 * Returns a chain where each node contains the task, its linked messages, and a reference to its
 * parent's context for upward traversal.
 */
export async function loadTaskContextRecursively(
  db: Surreal,
  taskId: RecordId<'task'>,
  visited = new Set<string>(),
  depth = 0,
  maxDepth = 100,
): Promise<LoadedTaskContext> {
  const taskIdStr = taskId.toString();

  // Prevent circular references and limit recursion depth
  if (visited.has(taskIdStr) || depth > maxDepth) {
    return { task: { taskId, linkedMessageIds: [] } };
  }

  visited.add(taskIdStr);

  // Load the task, its parent link and its linked messages. The link lives on the TASK
  // (`task.messages`, schema.ts) — a message carries no back-pointer — so one row answers both,
  // the same way db/messages.ts getMessagesForTask reads it.
  const [taskRows] = await db.query<
    [{ id: RecordId<'task'>; parent?: RecordId<'task'>; messages?: RecordId<'message'>[] }[]]
  >('SELECT id, parent, messages FROM task WHERE id = $id', { id: taskId });
  const taskRecord = taskRows?.[0];
  if (!taskRecord) {
    return { task: { taskId, linkedMessageIds: [] } };
  }
  const linkedMessageIds = taskRecord.messages ?? [];

  const currentContext: LoadedTaskContext = {
    task: {
      taskId,
      parentId: taskRecord.parent,
      linkedMessageIds,
    },
  };

  // Recursively load parent context if it exists
  if (taskRecord.parent) {
    currentContext.parentContext = await loadTaskContextRecursively(
      db,
      taskRecord.parent,
      visited,
      depth + 1,
      maxDepth,
    );
  }

  return currentContext;
}

export interface ContextMergeResult {
  /** Number of tasks whose `context_refs` were re-pointed from `foldId` onto `keepId`. */
  repointed: number;
}

/** Merge context B into A (spec: "tasks re-pointed, B deleted"); NO step page exposes it today,
 * there is no context-merge page. Every task referencing
 * `foldId` gets `keepId` linked via `linkContext` (also resets `keepId`'s counter — it's
 * referenced again), then `foldId` is deleted; the `context_refs` REFERENCE cascade strips the
 * now-dangling `foldId` entry from those same tasks' arrays.
 *
 * ADJUDICATED (y7zj3nj9lsk3yk7ea6mk): DEAD CODE, kept — the other pre-adjudication GAP guess that
 * turned out WRONG. A merge is expressible today as two calls that compose to the same end state:
 * `{"page":"supersede-context","context":"<fold>","to":"<keep>"}` repoints every task reference
 * onto the keeper (`supersedeContexts` above), then
 * `{"page":"delete-context","context":"<fold>","confirm":true}` removes the emptied row. So there
 * is no missing capability — and superseding is the BETTER spelling of it, because it leaves the
 * `supersedes` pointer and the frozen orphan counter that make the retirement auditable, which
 * this function destroys.
 *
 * Kept, not deleted, as the executable statement of the one thing that ordering has to get right:
 * repoint BEFORE the delete. Reversed, `task.context_refs`'s `REFERENCE ON DELETE THEN` cascade
 * strips `foldId` from every task first and the references are gone with nothing to move. */
export async function mergeContexts(
  db: Surreal,
  keepId: RecordId<'context'>,
  foldId: RecordId<'context'>,
): Promise<ContextMergeResult> {
  const referencingTaskIds = await getReferencingTasks(db, foldId);
  for (const taskId of referencingTaskIds) {
    await linkContext(db, taskId, keepId);
  }
  await deleteContext(db, foldId);
  return { repointed: referencingTaskIds.length };
}

export interface NearDuplicatePair {
  a: ContextRecord;
  b: ContextRecord;
  similarity: number;
}

/**
 * Which half of a near-duplicate pair was written first — `[older, newer]`.
 *
 * Its own function, and NOT `pair.a.created_at <= pair.b.created_at`, because `created_at` is a
 * `Timestamp` (SurrealDB's `DateTime` — see the alias in `schema.ts`, which used to say `Date`
 * and was wrong twice over) with no numeric primitive, so a relational operator compares the two
 * ISO strings `toString()` returns. Those have their trailing millisecond zeros TRIMMED, so
 * `"…:43.47Z"` and `"…:43.474Z"` are one millisecond apart but sort the wrong way under `<=`
 * (`Z` is 0x5A, `4` is 0x34). The `context` page renders these two as `older`/`newer` and offers
 * `{"page":"supersede-context","context":<older>,"to":<newer>}` — inverted, that call retires the
 * row meant to be KEPT. Measured at 5 of 40 spawns on identical seed data
 * (`635mdwg911rcgx6yhij9`), which is exactly the ~1-in-10 chance that the earlier write landed on
 * a millisecond ending in 0.
 */
export function olderFirst(pair: NearDuplicatePair): [ContextRecord, ContextRecord] {
  return msOf(pair.a.created_at) <= msOf(pair.b.created_at) ? [pair.a, pair.b] : [pair.b, pair.a];
}

/** Does this row carry a vector to compare AT ALL? A row written before the `embedding` column
 * existed has NONE there — `DEFINE FIELD` does not backfill in SurrealDB, its computed VALUE runs
 * only on write — so an UPGRADED store holds rows a fresh one never produces. `cosineSimilarity`
 * reads `b[i]` unguarded and throws `undefined is not an object` on the first such pair, which is
 * measured: it takes ONE legacy row to make the whole pass fail.
 *
 * The guard lives HERE and not on the page because it is a property of the DATA, not of one
 * reader: every caller of `findNearDuplicateContextPairs` needs it, and a page that also has to
 * report how many rows were skipped must ask the same question with the same answer. */
export function hasContextEmbedding(
  entry: ContextRecord,
): entry is ContextRecord & { embedding: number[] } {
  return Array.isArray(entry.embedding);
}

/** The same question as `hasContextEmbedding`, asked of the WHOLE TABLE as two numbers: how many
 * rows exist and how many of them carry a vector the duplicates pass can compare. The `context`
 * page prints exactly that ("Scanned N of M …"), and it must not read M rows to say it — the
 * rows it would read are the 384-float embeddings themselves, which is the one column no reader
 * of this line wants. `listContexts` cannot answer it either: that read `OMIT`s `embedding`, so
 * every row comes back looking unscannable. */
export async function countScannableContexts(
  db: Surreal,
): Promise<{ scannable: number; total: number }> {
  const [totals, withVector] = await db.query<[{ n: number }[], { n: number }[]]>(
    'SELECT count() AS n FROM context GROUP ALL;' +
      'SELECT count() AS n FROM context WHERE embedding != NONE GROUP ALL;',
  );
  return { scannable: withVector?.[0]?.n ?? 0, total: totals?.[0]?.n ?? 0 };
}

/** Near-duplicate discovery pass (spec: "finds pairs of context entries with cosine similarity
 * ≥ 0.85"). Exposed by `{"page":"context","view":"duplicates"}` (`step.ts`) since the GAP
 * verdict below was acted on; before that it fed the wizard's context-merge review.
 * The scan reads the table via `CONTEXT_OLDEST_FIRST`, and that is load-bearing rather than
 * tidy: `a`/`b` are `entries[i]`/`entries[j]` with `i < j`, and the `context` page renders them
 * as `older`/`newer` and emits `{"page":"supersede-context","context":<a>,"to":<b>}` from those
 * labels. Read off an unordered SELECT the labels invert, so the offered call retires the row
 * that should have been kept.
 *
 * Brute-force pairwise comparison over the table's own already-stored `embedding` column — no
 * re-embedding needed (mirrors `context-flow.ts`'s `CONTRADICTION_THRESHOLD = 0.85` precedent for
 * the same similarity cutoff). Each unordered pair reported once, similarity descending.
 *
 * ADJUDICATED (y7zj3nj9lsk3yk7ea6mk): GAP. Every page that RESOLVES a duplicate —
 * `supersede-context`, `correct-context`, `delete-context` — requires the caller to already name
 * both rows, and nothing in the protocol finds them: `{"page":"context","query":"..."}` only
 * scores rows against a query the caller types, never rows against each other. The table is
 * append-only from `{"page":"discovery"}`, so duplicates accumulate unnoticed and the only pool
 * `{"page":"context"}` can list besides `all` is `orphaned`.
 *
 * Consumer page: `{"page":"context","view":"duplicates"}` — a third `ContextView` member
 * (`step.ts`), which needs no new `StepSchema` key because `view` is already declared there as
 * `Type.Enum(ContextView)`. That page has since LANDED (`printContextDuplicates`, `step.ts`). */
export async function findNearDuplicateContextPairs(
  db: Surreal,
  threshold = 0.85,
): Promise<NearDuplicatePair[]> {
  const [rows] = await db.query<[ContextRecord[]]>(CONTEXT_OLDEST_FIRST);
  const entries = (rows ?? []).filter(hasContextEmbedding);
  const pairs: NearDuplicatePair[] = [];
  for (let i = 0; i < entries.length; i++) {
    for (let j = i + 1; j < entries.length; j++) {
      const similarity = cosineSimilarity(entries[i].embedding, entries[j].embedding);
      if (similarity >= threshold) pairs.push({ a: entries[i], b: entries[j], similarity });
    }
  }
  return pairs.sort((a, b) => b.similarity - a.similarity);
}
