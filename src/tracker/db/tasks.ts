import { DateTime, RecordId, type Surreal } from 'surrealdb';
import type {
  QuestionRevision,
  TaskMergeCandidate,
  TaskQuestion,
  TaskRecord,
  TaskState,
} from './schema.ts';
import { cosineSimilarity, embed, embeddingText } from '../embed.ts';
import { CONTEXT_ORPHAN_COUNTER } from './context.ts';
import { settleLaneQuestion } from './lane-questions.ts';
import { isUnresolved, msOf, ROOT_FINDING_WHERE, shortId } from './schema.ts';

/**
 * Optional TaskRecord keys that must be OMITTED from CREATE when absent (NULL ≠ NONE).
 *
 * EXPORTED because it is the SINGLE list of which optional fields survive a task CREATE — the test
 * seed loader's pinned-id path (`index.ts` `seedFromFile`) builds its row from `taskCreateSet`
 * below rather than a second, hand-maintained allowlist. It used to keep its own, the two drifted
 * (`archive_counter` on this one only, `change_notice` on that one only), and the result was that
 * the same seed entry kept a field when it let the id be generated and SILENTLY dropped it the
 * moment it pinned one.
 */
export const OPTIONAL_KEYS = [
  'parent',
  'original',
  'verify',
  'acs',
  'why',
  'dx_notes',
  'answer',
  'template',
  'targets',
  'legacy_id',
  'archive_counter',
  'blocked_by',
  'related_to',
  'context_refs',
  'questions',
  'work_log',
  'change_notice',
  'started_at',
  'entered_at',
  'deferred_until',
  'deferred_on',
  'deferred_reason',
  'completed_at',
  'priority',
  'finding',
] as const satisfies readonly (keyof TaskRecord)[];

/**
 * Which states are still WORK and which are finished — exhaustive over `TaskState`, so adding a
 * state is a type error here rather than a row that silently falls out of every listing below.
 */
const TASK_STATE_KIND: Record<TaskState, 'live' | 'terminal'> = {
  open: 'live',
  in_progress: 'live',
  feedback: 'live',
  questions: 'live',
  // Work is still owed on it — a check nobody has run yet. LIVE, so it is read by every board
  // query and counted as unfinished; see TaskState in schema.ts for what puts a task here.
  validating: 'live',
  done: 'terminal',
  archived: 'terminal',
};

/** The states of one kind as a SurrealQL list literal. Built from the constant above — never from
 * caller input — so interpolating it into query text is not a hole. */
function stateList(kind: 'live' | 'terminal'): string {
  const states = (Object.keys(TASK_STATE_KIND) as TaskState[]).filter(
    s => TASK_STATE_KIND[s] === kind,
  );
  return `[${states.map(s => `'${s}'`).join(', ')}]`;
}

/**
 * Tasks that are still work, as `state IN ${LIVE_STATES}`.
 *
 * ALWAYS spell a state filter positively. `!=` and `NOT IN` cannot use the `task_state` index —
 * `EXPLAIN` shows a bare table iteration with a `Filter` on top — while `IN` compiles to a
 * `UnionIndexScan` over one `IndexScan` per listed state. Measured 2026-09-16 against the live
 * tracker (3,503 task rows: 2,290 done, 1,149 archived, 64 live):
 *
 *   SELECT * FROM task                                       165 ms
 *   SELECT * OMIT embedding FROM task                        101 ms
 *   … OMIT embedding WHERE state != 'archived'                86 ms   full scan + filter
 *   … OMIT embedding WHERE state NOT IN ['done', 'archived']  45 ms   full scan + filter
 *   … OMIT embedding WHERE state IN <LIVE_STATES>             17 ms   UnionIndexScan
 *
 * The same measurement is why the whole-table walks below still cost what they do: reading the
 * 3,439 finished rows costs 55-67 ms whatever the projection (`SELECT id, state` is no cheaper
 * than five columns), because the price is VISITING the rows. Narrowing columns has a floor; only
 * not reading them at all breaks it, and `nextLeaf`/`counts` genuinely need them (see each).
 */
export const LIVE_STATES = stateList('live');

/**
 * HOW MANY FINISHED CHILDREN EACH TASK IN `$ids` HAS, one `{ parent, count }` row per parent that
 * has any. The board reads live rows only, so the finished half of a `2/5 subtasks done` total is
 * never in hand; this counts it without reading those rows. `parent IN` compiles to one
 * `task_parent` IndexScan per id (EXPLAIN, 2026-10-20), not a walk of the finished table.
 */
export const FINISHED_CHILDREN_QUERY = (ids: string): string =>
  `SELECT parent, count() AS count FROM task WHERE parent IN ${ids} AND state IN ${stateList('terminal')} GROUP BY parent`;

/** `FINISHED_CHILDREN_QUERY`'s rows by `parent.toString()`. */
export function foldFinishedChildren(
  rows: { parent: RecordId<'task'>; count: number }[],
): Map<string, number> {
  return new Map(rows.map(row => [row.parent.toString(), row.count]));
}

/** The TS twin of `state IN ${LIVE_STATES}`, for rows already read. */
export function isLiveState(state: TaskState): boolean {
  return TASK_STATE_KIND[state] === 'live';
}

/**
 * Every state except `archived`, as `state IN ${NON_ARCHIVED_STATES}` — the row set the five
 * forest walks (`nextLeaf`, `outrankingLeaf`, `explainPick`, `firstOpenLeafUnder`,
 * `prioritizeTask`) operate on.
 *
 * Each of them used to read the whole table and then drop the archived rows with a JS
 * `.filter(t => t.state !== 'archived')`, i.e. ship 1,149 rows across the wire for the sole
 * purpose of discarding them. Spelled positively for the reason `LIVE_STATES` documents: the `!=`
 * they were written as cannot use the `task_state` index.
 *
 * `done` stays IN. A done task is still a NODE of the forest — it carries its live children's
 * position and its subtree's priority mark — so dropping it would re-parent those children as
 * roots (see `groupByParent`'s orphan adoption) and change the order selection serves them in.
 * That is a semantic change, not an optimization, and it is not made here.
 */
const NON_ARCHIVED_STATES = `[${(Object.keys(TASK_STATE_KIND) as TaskState[])
  .filter(s => s !== 'archived')
  .map(s => `'${s}'`)
  .join(', ')}]`;

/** The forest the walks traverse: every non-archived task, read as such instead of filtered in JS. */
async function listNonArchived(db: Surreal): Promise<TaskRecord[]> {
  const [rows] = await db.query<[TaskRecord[]]>(
    `SELECT * OMIT embedding FROM task WHERE state IN ${NON_ARCHIVED_STATES}`,
  );
  return rows ?? [];
}

/**
 * Below every finite `priority`, so `priority > ${MIN_FINITE_PRIORITY}` means "carries a mark" —
 * the INDEXED spelling of `priority != NONE`.
 *
 * `!=` cannot use `task_priority` (`EXPLAIN`: `TableScan`, 41 ms for 21 rows) and neither can
 * `IS NOT NONE`; a range test compiles to an `IndexScan` and costs 2.8 ms. The bound has to be a
 * literal the planner can fold — `-math::inf` falls back to a table scan — and it cannot be `0` or
 * `-1`, because `prioritize --first` inserts BELOW the current head and the live table already
 * holds `-1` and `-0.5`. Ranks are floats, so this is the bottom of the double range rather than
 * an integer sentinel.
 */
const MIN_FINITE_PRIORITY = '-1e308';

export const TALLY_QUERY =
  'SELECT state, count() AS n, math::sum(array::len((questions ?? [])[WHERE !answer AND !settled])) AS q FROM task GROUP BY state';

/**
 * Every live task, oldest id first. ONE text for the three readers of that set (`counts`,
 * `listActiveTasks` and the harness board read), so none of them can come to disagree about what
 * "live" selects. See `listActiveTasks` for why `ORDER BY id` and a JS sort on `id.toString()`
 * produce the same order.
 */
export const LIVE_TASKS_QUERY = `SELECT * OMIT embedding FROM task WHERE state IN ${LIVE_STATES} ORDER BY id`;

/** The in-progress rows `activeTask` picks from, in the order it picks in. */
export const IN_PROGRESS_QUERY =
  "SELECT * OMIT embedding FROM task WHERE state = 'in_progress' ORDER BY created_at, id";

/** The pool `listOpenQuestions` reads — see there for why this is a `state` lookup, not a scan. */
export const OPEN_QUESTIONS_QUERY = "SELECT * OMIT embedding FROM task WHERE state = 'questions'";

/** Every task carrying a question at all, in any state — the pool the ANSWERED lists need. */
export const QUESTIONED_TASKS_QUERY =
  'SELECT * OMIT embedding FROM task WHERE array::len(questions ?? []) > 0';

/**
 * The rows the SELECTION walks need — live work, plus exactly the finished rows that still change
 * what those walks decide, and nothing else.
 *
 * `nextLeaf`, `outrankingLeaf` and `firstOpenLeafUnder` used to read every non-archived row: 2,354
 * of them against 64 tasks that are actually work, because a `done` task is still a NODE (it holds
 * its live children's place in the tree) and cannot simply be dropped. This computes the smallest
 * set that is EQUIVALENT rather than approximate — 84 rows, measured, for the same picks:
 *
 * - every LIVE task — the only rows `dfsLeaf` can ever return, since it serves `open` and a
 *   terminal task is never `open`;
 * - every PRIORITY-MARKED task, whatever its state — `subtreePriorities` propagates a mark UP from
 *   wherever it sits, so a mark on a finished row still orders its ancestors' siblings;
 * - every FINDING whose parent is live, whatever its own state — `servingRanks` keeps a finding's
 *   parent ahead of other work until the parent itself is finished;
 * - the ANCESTORS of all of these, so the tree above a retained row is intact and nothing is adopted as a
 *   root that was not a root before.
 *
 * Archived rows are fetched when they sit on an ancestor path but are then DROPPED, which is what
 * reproduces `groupByParent`'s orphan adoption exactly: a live task under an archived parent finds
 * its parent absent and becomes a root, precisely as it did when the caller filtered archived rows
 * out of a full read. The upward walk stops at them for the same reason — nothing above an
 * archived ancestor can be reached through it.
 *
 * What is left out is provably inert: a `done` row that is not an ancestor of retained work and
 * carries no mark contributes nothing to `subtreePriorities` (no mark below it either, or it would
 * have been seeded), is never returned by `dfsLeaf`, and as a sibling only takes up a slot the sort
 * skips. Removing an element from a sorted list does not reorder the rest.
 *
 * ONE QUERY, ONE INSTANT. The ancestors used to be climbed a level at a time, one round trip per
 * level, each seeing a DIFFERENT state of the table — a `move` landing between two of them could
 * hand the walk a forest that never existed. `ancestorWalk` follows the whole `parent`
 * chain inside the database, so the seeds and everything above them are read together; the levels
 * are then rebuilt in JS by `assembleSelectionForest`, which is also what reproduces the
 * archived-stop rule, since the recursive walk goes THROUGH an archived parent and this must not.
 */
/**
 * Every row above `<seeds>` along `parent`, as the ids `$above`, inside the caller's transaction.
 * The recursive walk starts only from parents that are not seeds themselves: a seed's ancestors
 * are its parent plus that parent's, and a parent that is a seed already hands in its own parent.
 * Walking from every seed re-climbed shared chains once per seed: measured 2026-11-06 on a
 * 5044-row tracker, 753 seeds took 4.4-16s (94% of every board read) against under 1ms here.
 */
export const ancestorWalk = (seeds: string): string => `
LET $seedIds = ${seeds}.map(|$t| $t.id);
LET $parents = array::distinct(${seeds}.map(|$t| $t.parent)).filter(|$p| $p != NONE);
LET $outside = array::complement($parents, $seedIds);
LET $above = array::distinct(array::concat($parents, array::flatten($outside.map(|$p| $p.{..+collect}.parent ?? [])))).filter(|$p| $p != NONE);`;

export const SELECTION_FOREST_STATEMENTS = `
LET $live = (${LIVE_TASKS_QUERY});
LET $marked = array::concat((SELECT * OMIT embedding FROM task WHERE priority > ${MIN_FINITE_PRIORITY}), (SELECT * OMIT embedding FROM task WHERE finding = true AND parent.state IN ${LIVE_STATES}));
LET $seed = array::concat($live, $marked)[WHERE state != 'archived'];
${ancestorWalk('$seed')}
LET $ancestors = (SELECT * OMIT embedding FROM $above);`;

/** The three row sets `assembleSelectionForest` folds into the forest. */
export interface SelectionRows {
  live: TaskRecord[];
  marked: TaskRecord[];
  /** The whole `parent` closure above the non-archived seeds — a SUPERSET: it walks through
   * archived rows, which the assembly then stops at. */
  ancestors: TaskRecord[];
}

/**
 * The statements behind `selectionForest`, plus the `RETURN` that hands them back, as ONE query.
 * Exported so a caller that needs the forest inside ITS OWN transaction (the harness board read)
 * can inline the same text rather than grow a second, drifting definition of what selection reads.
 */
export const SELECTION_FOREST_QUERY = `${SELECTION_FOREST_STATEMENTS}
RETURN { live: $live, marked: $marked, ancestors: $ancestors };`;

/**
 * Seeds first, then the tree above them a level at a time — the SAME order the round-trip version
 * produced, so a sort that ties between two rows still breaks the tie the way it did.
 *
 * `attempted` is what makes this terminate: a `parent` whose row is not in the closure (deleted, or
 * cut off by an archived row below it) would otherwise be asked for on every pass, forever.
 */
export function assembleSelectionForest(rows: SelectionRows): TaskRecord[] {
  const byKey = new Map<string, TaskRecord>();
  for (const task of [...(rows.live ?? []), ...(rows.marked ?? [])])
    byKey.set(task.id.toString(), task);
  const above = new Map<string, TaskRecord>();
  for (const task of rows.ancestors ?? []) above.set(task.id.toString(), task);

  const attempted = new Set<string>();
  for (;;) {
    const needed = new Set<string>();
    for (const task of byKey.values()) {
      if (task.state === 'archived') continue;
      const parent = task.parent;
      if (!parent) continue;
      const key = parent.toString();
      if (!byKey.has(key) && !attempted.has(key)) needed.add(key);
    }
    if (needed.size === 0) break;
    for (const key of needed) {
      attempted.add(key);
      const row = above.get(key);
      if (row) byKey.set(key, row);
    }
  }

  return [...byKey.values()].filter(t => t.state !== 'archived');
}

async function selectionForest(db: Surreal): Promise<TaskRecord[]> {
  const results = await db.query(SELECTION_FOREST_QUERY);
  return assembleSelectionForest(results[results.length - 1] as SelectionRows);
}

export interface InsertTaskOptions {
  /** Pre-computed embedding — lets tests skip loading the real model. Default: embed() is called. */
  embedding?: number[];
  /** Test-only: overrides the `embed()` call itself (e.g. a rejecting fn) so the embedding-failure
   * fallback (spec Error-Handling "Embedding failure") is exercisable without the real model
   * actually needing to fail. Ignored when `embedding` is given. */
  embedFn?: (text: string) => Promise<number[]>;
  /** The project root path owning this task. Defaults to `GUIDE_PROJECT_ROOT` (set by the CLI once
   * it resolves the tracker's project). Every task in a tracker carries the same creator — the
   * stable project identity, never the ephemeral session id (see `TaskRecord.creator`). */
  creator?: string;
}

/**
 * Two tasks are siblings if they share the same parent (or are both root tasks, when
 * `parent` is undefined for both). `RecordId` doesn't support `===`, so compare via string form.
 */
function sameParent(a: RecordId<'task'> | undefined, b: RecordId<'task'> | undefined): boolean {
  if (a === undefined || b === undefined) return a === undefined && b === undefined;
  return a.toString() === b.toString();
}

/**
 * Slot for a new task: its creation time in ms. Every sibling set then walks in creation order by
 * default, so new work queues behind everything already filed — including work that is blocked,
 * deferred or parked on a question when it lands — and a task moved under another parent keeps
 * its creation slot there. The `reorder` page renumbers live siblings 0..n, which keeps an
 * explicit order ahead of anything filed later.
 */
function nextSortOrder(): number {
  return Date.now();
}

/** `embedding`'s HNSW index (`schema.ts`'s `task_embedding`) enforces `DIMENSION 384` on every
 * write — SurrealDB rejects a literal `embedding: []` outright ("Incorrect vector dimension"), so
 * the spec's Error-Handling wording is realized as an all-zero 384-vector instead: the same
 * "no real embedding" placeholder already used everywhere else in this codebase (see
 * `test-utils.ts`'s zero-embedding convention). Cosine similarity against an all-zero vector is
 * never a real match, so this task is effectively unfindable via semantic search — same practical
 * outcome the spec describes — without crashing the write. */
const ZERO_EMBEDDING_DIM = 384;

/**
 * Spec "Error-Handling" table, "Embedding failure": a Xenova model error must not lose the task —
 * it's written with a zero embedding instead (see `ZERO_EMBEDDING_DIM` above), loudly warned
 * about (missed by semantic search until a later retry/re-embed, but never dropped).
 */
async function embedOrFallback(
  source: { title: string; summary: string; tags: string[]; acs?: string[]; dx_notes?: string },
  embedFn: (text: string) => Promise<number[]> = embed,
): Promise<number[]> {
  try {
    return await embedFn(embeddingText(source));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(
      `⚠ embedding failed (${message}) — task written with a zero embedding (won't appear in semantic search)`,
    );
    return new Array<number>(ZERO_EMBEDDING_DIM).fill(0);
  }
}

export interface TaskCreateBase {
  sortOrder: number;
  embedding: number[];
  /** The project root owning the row — omitted entirely when there is none (NULL ≠ NONE). */
  creator?: string;
}

/**
 * The SET clauses and bound params of a task CREATE — the one place that decides WHICH fields land
 * on a new row. `insertTask` runs it against `CREATE task`; the test seed loader runs the exact
 * same output against `CREATE type::record($fid)` when a seed pins its id, so pinning an id can no
 * longer change which fields survive (it used to, silently — see `OPTIONAL_KEYS`).
 */
export function taskCreateSet(
  fields: Partial<TaskRecord> & { title: string; summary: string },
  base: TaskCreateBase,
): { setClauses: string[]; params: Record<string, unknown> } {
  const setClauses: string[] = [
    'title = $title',
    'summary = $summary',
    'state = $state',
    'sort_order = $sort_order',
    'tags = fn::tag_refs($tags)',
    'files = $files',
    'embedding = $embedding',
  ];
  const params: Record<string, unknown> = {
    title: fields.title,
    summary: fields.summary,
    state: fields.state ?? 'open',
    sort_order: base.sortOrder,
    tags: fields.tags ?? [],
    files: fields.files ?? [],
    embedding: base.embedding,
  };

  for (const key of OPTIONAL_KEYS) {
    const value = fields[key];
    if (value !== undefined) {
      setClauses.push(`${key} = $${key}`);
      params[key] = value;
    }
  }

  if (base.creator) {
    setClauses.push('creator = $creator');
    params.creator = base.creator;
  }

  return { setClauses, params };
}

/**
 * Insert a task. `sort_order` is its creation time in ms (see `nextSortOrder`).
 * The embedding is computed from `embeddingText()` over the SAME five fields the enrichment path
 * uses (title/summary/tags/acs/dx_notes) before the write, so a task created WITH an AC or a
 * constraints note (e.g. `extract`) is embedded from the same text it would have had if that AC
 * had arrived one call later via `appendAcToTask` — creation and enrichment can't disagree about
 * what a task means (pass `options.embedding` in tests to skip loading the real model). Absent
 * optional fields are omitted from the CREATE entirely — never written as `null` (NULL ≠ NONE).
 */
export async function insertTask(
  db: Surreal,
  fields: Partial<TaskRecord> & { title: string; summary: string },
  options: InsertTaskOptions = {},
): Promise<TaskRecord> {
  const tags = fields.tags ?? [];
  const embedding =
    options.embedding ??
    (await embedOrFallback(
      {
        title: fields.title,
        summary: fields.summary,
        tags,
        ...(fields.acs ? { acs: fields.acs } : {}),
        ...(fields.dx_notes ? { dx_notes: fields.dx_notes } : {}),
      },
      options.embedFn,
    ));
  const sortOrder = nextSortOrder();

  const { setClauses, params } = taskCreateSet(fields, {
    sortOrder,
    embedding,
    creator: options.creator ?? process.env.GUIDE_PROJECT_ROOT,
  });

  const [rows] = await db.query<[TaskRecord[]]>(`CREATE task SET ${setClauses.join(', ')}`, params);
  const row = rows?.[0];
  if (!row) throw new Error('insertTask: CREATE returned no row');

  // Auto-reopen parent and ancestors if they are done (spec: "if we add subitems to task, or merge
  // with new (open) task, it must reopen"). The new child being open means the parent should reopen.
  if (fields.parent) {
    let ancestorId = fields.parent;
    for (;;) {
      const [ancestors] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id: ancestorId });
      const ancestor = ancestors?.[0];
      if (!ancestor) break;
      if (ancestor.state === 'done') {
        await setTaskState(db, ancestorId, 'open');
      }
      if (!ancestor.parent) break;
      ancestorId = ancestor.parent;
    }
  }

  return row;
}

export interface UpdateTaskFieldsOptions {
  /** Pre-computed embedding — lets tests skip loading the real model. Default: embed() is called
   * when title/summary/tags is part of this update. */
  embedding?: number[];
}

/**
 * Partial UPDATE for a task record — the write path for everything captured AFTER the
 * early-write insert (the capture/extract early-write rule: title+verify land via `insertTask`
 * immediately, every later answer enriches the record through here). A key PRESENT in `fields`
 * with value `undefined` explicitly UNSETS that column (`SET key = NONE`, the SurrealQL keyword
 * baked into the query text — never a bound `null`, per NULL ≠ NONE); a key simply ABSENT from
 * `fields` is left untouched. When title/summary/tags/acs/dx_notes is part of the update, the
 * embedding is recomputed from the FULL resulting text — merging in the current record's value
 * for whichever of the five wasn't included in this call — so the embedding and its source text
 * can never go stale independently (pass `options.embedding` in tests to skip the real model).
 * This is what keeps an ENRICHED task (new ACs via `appendAcToTask`'s own regen below, or new
 * `dx_notes` via `enrich`) semantically findable by `search`/dedup — automatic, no separate
 * regen step for any caller to remember.
 */
export async function updateTaskFields(
  db: Surreal,
  id: RecordId<'task'>,
  fields: Partial<TaskRecord>,
  options: UpdateTaskFieldsOptions = {},
): Promise<TaskRecord> {
  const keys = Object.keys(fields) as (keyof TaskRecord)[];
  if (keys.length === 0) {
    const [rows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id });
    const row = rows?.[0];
    if (!row) throw new Error(`updateTaskFields: task ${id.toString()} not found`);
    return row;
  }

  const setClauses: string[] = [];
  const params: Record<string, unknown> = { id };

  const needsEmbedding = keys.some(
    k => k === 'title' || k === 'summary' || k === 'tags' || k === 'acs' || k === 'dx_notes',
  );
  if (needsEmbedding) {
    const [currentRows] = await db.query<
      [{ title: string; summary: string; tags: string[]; acs?: string[]; dx_notes?: string }[]]
    >('SELECT title, summary, tags, acs, dx_notes FROM $id', { id });
    const current = currentRows?.[0];
    if (!current) throw new Error(`updateTaskFields: task ${id.toString()} not found`);
    const title = fields.title ?? current.title;
    const summary = fields.summary ?? current.summary;
    const tags = fields.tags ?? current.tags;
    const acs = fields.acs ?? current.acs;
    const dx_notes = fields.dx_notes ?? current.dx_notes;
    const embedding =
      options.embedding ?? (await embed(embeddingText({ title, summary, tags, acs, dx_notes })));
    setClauses.push('embedding = $embedding');
    params.embedding = embedding;
  }

  for (const key of keys) {
    const value = fields[key];
    if (value === undefined) {
      setClauses.push(`${key} = NONE`);
    } else {
      setClauses.push(key === 'tags' ? 'tags = fn::tag_refs($tags)' : `${key} = $${key}`);
      params[key] = value;
    }
  }

  // The `started_at` invariant, enforced HERE because this is the GENERIC field writer: a caller
  // that moves a task with a plain `{ state: ... }` never reaches `setTaskState`, where the
  // clear-on-leaving-in-progress rule otherwise lives — `capture`'s merge-into and `merge`'s
  // reopen-after-fold are both that shape. `started_at` marks the start of the CURRENT
  // in-progress run (see TaskRecord.started_at), so no other state may carry one. Skipped when
  // the caller names `started_at` itself: an explicit value wins over the default.
  if (
    fields.state !== undefined &&
    fields.state !== 'in_progress' &&
    !keys.includes('started_at')
  ) {
    setClauses.push('started_at = NONE');
  }

  const [rows] = await db.query<[TaskRecord[]]>(`UPDATE $id SET ${setClauses.join(', ')}`, params);
  const row = rows?.[0];
  if (!row) throw new Error(`updateTaskFields: task ${id.toString()} not found`);
  return row;
}

export interface AppendAcOptions {
  /** Pre-computed embedding — lets tests skip loading the real model. Default: embed() is called. */
  embedding?: number[];
  /** Test-only: overrides the `embed()` call itself. Ignored when `embedding` is given. */
  embedFn?: (text: string) => Promise<number[]>;
}

/**
 * Append an acceptance criterion to a task, deduplicated (`array::union`, same idiom as
 * `appendMessageToTask`). APPEND, never replace: a task linked to a second message must keep the
 * AC of the first — dropping it would silently narrow what the task is contracted to deliver.
 *
 * A new AC widens what the task means, not just what it must do — so it re-embeds the task from
 * the resulting FULL text (title/summary/tags/acs/dx_notes), the same automatic regen
 * `updateTaskFields` does for title/summary/tags. Done here (not via `updateTaskFields`) because
 * `array::union` needs to run server-side before the resulting `acs` can be read back for the
 * embed text.
 */
export async function appendAcToTask(
  db: Surreal,
  id: RecordId<'task'>,
  ac: string,
  options: AppendAcOptions = {},
): Promise<void> {
  await db.query('UPDATE $id SET acs = array::union(acs ?? [], [$ac])', { id, ac });
  const [rows] = await db.query<
    [{ title: string; summary: string; tags: string[]; acs?: string[]; dx_notes?: string }[]]
  >('SELECT title, summary, tags, acs, dx_notes FROM $id', { id });
  const row = rows?.[0];
  if (!row) throw new Error(`appendAcToTask: task ${id.toString()} not found`);
  const embedFn = options.embedFn ?? embed;
  const embedding = options.embedding ?? (await embedFn(embeddingText(row)));
  await db.query('UPDATE $id SET embedding = $embedding', { id, embedding });
}

/**
 * Append one timestamped entry to a task's handoff/work-done log (see `TaskRecord.work_log`).
 * Plain append (not `array::union`) — unlike ACs, two progress entries with the same text are two
 * genuine events (e.g. "still investigating"), never a duplicate to collapse.
 */
export async function appendWorkLog(
  db: Surreal,
  id: RecordId<'task'>,
  entry: string,
): Promise<void> {
  await db.query('UPDATE $id SET work_log = array::append(work_log ?? [], $entry)', { id, entry });
}

/**
 * Append one question to a task, server-side. Never `[...task.questions, q]` from a read the caller
 * made earlier: parallel parks on one task each wrote their own stale copy, and only the last
 * survived (4 parallel parks left 1).
 */
export async function appendTaskQuestion(
  db: Surreal,
  id: RecordId<'task'>,
  question: TaskQuestion,
): Promise<void> {
  await db.query('UPDATE $id SET questions = array::append(questions ?? [], $question)', {
    id,
    question,
  });
}

/** What a task waits for: a time, a condition the host clears, or both. */
export interface Deferral {
  until?: Date;
  on?: string;
  reason: string;
  /** What to redo when it comes back, and what follows — the resuming worker has only the log. */
  next?: string;
}

/**
 * DEFER A TASK: back to `open`, never served until `until` passes and `on` is cleared, with a line
 * in its work log. This is how a worker waits — it returns, and the lanes pick the task up again —
 * because a worker that sleeps holds its lane and serves nothing else meanwhile.
 */
export async function deferTask(
  db: Surreal,
  id: RecordId<'task'>,
  d: Deferral,
): Promise<TaskRecord> {
  const row = await updateTaskFields(db, id, {
    state: 'open',
    deferred_until: d.until ? new DateTime(d.until) : undefined,
    deferred_on: d.on,
    deferred_reason: d.reason,
  });
  const when = [d.until ? `until ${d.until.toISOString()}` : '', d.on ? `on ${d.on}` : '']
    .filter(Boolean)
    .join(' and ');
  const next = d.next ? ` Next: ${d.next}` : '';
  await appendWorkLog(
    db,
    id,
    `[${new Date().toISOString()}] [deferred] ${when}: ${d.reason}.${next}`,
  );
  return row;
}

/** Undo a deferral: the task is served again at once. */
export async function resumeTask(db: Surreal, id: RecordId<'task'>, why: string): Promise<void> {
  await updateTaskFields(db, id, {
    deferred_until: undefined,
    deferred_on: undefined,
    deferred_reason: undefined,
  });
  await appendWorkLog(db, id, `[${new Date().toISOString()}] resumed: ${why}`);
}

/** Every live task that carries a deferral, due or not. */
export async function listDeferred(db: Surreal): Promise<TaskRecord[]> {
  const [rows] = await db.query<[TaskRecord[]]>(
    `SELECT * OMIT embedding FROM task WHERE state = 'open' AND (deferred_until != NONE OR deferred_on != NONE)`,
  );
  return rows ?? [];
}

/**
 * EVERY TASK'S WORK LOG, most recently touched task first — the durable record the board's activity
 * dialog pages back through (`extension/activity-history.ts`).
 *
 * Three fields and nothing else: the row is otherwise a whole task, embedding and all, and this
 * walks finished and archived rows as well as live ones — the whole point is the past, which is
 * exactly where the board's own `listActiveTasks` stops. `limit` bounds the walk; the caller decides
 * how far back it is willing to go and tells the reader when it has reached that edge.
 *
 * ORDER BY `updated_at` orders the TASKS, not the lines: a task carries lines from across its whole
 * life, so the caller sorts the flattened entries by their own stamps. This ordering is only here so
 * that a `limit` keeps the tasks that were touched most recently rather than an arbitrary set.
 *
 * `updated_at` IS SELECTED, and it has to be: SurrealDB refuses an `ORDER BY` over a field the
 * projection leaves out — "Missing order idiom `updated_at` in statement selection" — so a two-field
 * select parses nowhere but in one's head. Nothing reads it off the row.
 */
export async function readWorkLogHistory(
  db: Surreal,
  limit: number,
): Promise<{ taskId: string; entries: string[] }[]> {
  const [rows] = await db.query<[{ id: RecordId<'task'>; work_log?: string[] }[]]>(
    `SELECT id, work_log, updated_at FROM task WHERE array::len(work_log ?? []) > 0
     ORDER BY updated_at DESC LIMIT $limit`,
    { limit },
  );
  return (rows ?? []).map(row => ({ taskId: shortId(row.id), entries: row.work_log ?? [] }));
}

/**
 * Record what a VALIDATE pass found unmet, APPENDING to whatever is already there — see
 * `TaskRecord.ac_gaps`. Additive on purpose: a second validation of a task that was sent back once
 * already adds what it found beside the earlier gaps rather than silently replacing them, so a
 * criterion that keeps failing reads as a pattern instead of as one fresh complaint.
 *
 * NOT routed through `updateTaskFields`, for the same reason `appendWorkLog` is not: the append has
 * to happen IN the database. A read-modify-write from here would lose one of two validators racing
 * on the same row, and losing a recorded gap is losing the only reason the task was reopened.
 */
export async function recordAcGaps(
  db: Surreal,
  id: RecordId<'task'>,
  gaps: { ac: number; gap: string }[],
): Promise<void> {
  if (gaps.length === 0) return;
  const at = new Date();
  await db.query('UPDATE $id SET ac_gaps = array::concat(ac_gaps ?? [], $gaps)', {
    id,
    gaps: gaps.map(g => ({ ...g, at })),
  });
}

/**
 * Drop every recorded gap. Called when a task is COMPLETED: the gaps named work that was still
 * owed, and a task that passed its check owes none — leaving them would send the next reader of
 * the row hunting for a hole that was filled. A task with no gaps is unaffected.
 */
export async function clearAcGaps(db: Surreal, id: RecordId<'task'>): Promise<void> {
  await db.query('UPDATE $id SET ac_gaps = NONE', { id });
}

/** Whitespace/case-insensitive form of an AC text. The triage board is retyped by hand on every
 * call (the AC list is not persisted on the message), so identity across calls has to survive
 * re-typing — otherwise a re-ask reads as a brand-new AC and gets a paraphrase task minted. */
export function acKey(ac: string): string {
  return ac.trim().toLowerCase().replace(/\s+/g, ' ');
}

/** Function words dropped before comparing two AC texts for restatement — they inflate token
 * overlap for unrelated sentences and dilute it for genuine paraphrases. */
const AC_STOPWORDS = new Set([
  'a',
  'an',
  'and',
  'are',
  'as',
  'at',
  'be',
  'been',
  'being',
  'but',
  'by',
  'for',
  'from',
  'in',
  'is',
  'it',
  'of',
  'on',
  'or',
  'that',
  'the',
  'this',
  'to',
  'was',
  'were',
  'with',
]);

/** Crude suffix stripping so "renders"/"rendering"/"rendered" compare equal — just enough to
 * catch the verb-form variation a hand-retyped restatement introduces, not a real stemmer. */
function stem(word: string): string {
  if (word.length > 6 && word.endsWith('ing')) return word.slice(0, -3);
  if (word.length > 5 && word.endsWith('ed')) return word.slice(0, -2);
  if (word.length > 4 && word.endsWith('es')) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith('s') && !word.endsWith('ss')) return word.slice(0, -1);
  return word;
}

/** Lowercased, punctuation-stripped, stopword-filtered, stemmed word set of an AC text — the
 * unit two texts are compared over in `acsRestate`.
 *
 * Tokens shorter than three characters are noise (`is`, `it`, `an`) EXCEPT when they are purely
 * numeric: a bare number is very often the whole of what distinguishes two demands ("retry after
 * 3 failures" / "retry after 5 failures", "1 of 3 resolved" / "2 of 3 resolved"), and dropping it
 * left those pairs with identical token sets. */
function acTokens(ac: string): Set<string> {
  return new Set(acTokenSequence(ac));
}

/** `acTokens` in reading order, duplicates kept — what `swapsOneSlot` aligns two ACs over. */
function acTokenSequence(ac: string): string[] {
  return ac
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(w => (w.length > 2 || /^[0-9]+$/.test(w)) && !AC_STOPWORDS.has(w))
    .map(stem);
}

/** True when every token of the smaller set also appears in the larger one — the test `acsRestate`
 * applies to two ACs.
 *
 * Containment, not a ratio, and the measurement says so (triage pkn8gvhx4rga2kl18q3h): a ratio at
 * whichever set is smaller RISES as the two texts get longer, so two genuinely different demands
 * built from one sentence template — "<Feature>'s Plus-gated parts are fully hidden when the flag
 * is in its default (hidden) state", one per feature — differ in exactly one content word and
 * score (n-1)/n, which crossed the old 0.8 ratio at n = 5 and climbed toward 1.0 as the shared
 * boilerplate grew. Adding boilerplate made two different demands look MORE identical. Under
 * containment one unmatched distinguishing token is enough to keep two ACs apart, whatever they
 * share.
 *
 * Asking it of the SMALLER set is what keeps a genuine restatement collapsing: "empty state
 * handled" is fully contained in "the empty state is now handled correctly", so a hand-retyped
 * re-ask that only drops or rewords filler still reads as the one demand already contracted. What
 * containment gives up is the reordered/reworded restatement that adds a word of its own ("user
 * can choose the embedding model" against "the embedding model can be chosen") — those missed the
 * old ratio too, and they are exactly what `findRestatedAcDeep`'s embedding pass exists to catch. */
function tokensContained(a: Set<string>, b: Set<string>): boolean {
  if (a.size === 0 || b.size === 0) return false;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const t of small) if (!large.has(t)) return false;
  return true;
}

/**
 * True when `a` and `b` are the same underlying acceptance criterion, whether byte-identical
 * (`acKey` match) or a word-variant restatement of it (one AC's content words all present in the
 * other's, see `tokensContained`). This is what a
 * `"triage":"link"` of a repeated ask must check BEFORE `appendAcToTask` — the SQL-side
 * `array::union` inside it only collapses exact strings, so retyping the same demand in
 * different words on each re-ask (the triage board is hand-typed per call, see `acKey`) used to
 * accumulate a duplicate AC per re-ask instead of covering the one already there.
 */
export function acsRestate(a: string, b: string): boolean {
  if (acKey(a) === acKey(b)) return true;
  return tokensContained(acTokens(a), acTokens(b));
}

/** First existing AC on `acs` that `ac` restates (see `acsRestate`), if any — the covering-AC
 * check the link path runs before widening a task's contract, so a repeated re-ask of the same
 * outcome enriches the one AC already there instead of appending a paraphrase beside it. */
export function findRestatedAc(acs: string[], ac: string): string | undefined {
  return acs.find(existing => acsRestate(existing, ac));
}

/** Cosine floor above which two AC texts are the same demand reworded, for `findRestatedAcDeep`.
 *
 * MEASURED 2026-09-17 against the live model (`Xenova/all-MiniLM-L6-v2`, the one `embed()` loads),
 * over hand-typed restatements of one outcome versus genuinely different criteria of one task:
 * restatements scored 0.713-0.907 (the three re-asks that reproduced this defect: 0.852-0.883),
 * different demands 0.092-0.501. 0.65 sits in that gap — it catches the weakest restatement
 * measured and still clears the strongest non-restatement by 0.15. `capture`'s whole-task
 * duplicate gate uses 0.68 for the same job one level up.
 */
const AC_RESTATE_SIMILARITY = 0.65;

/**
 * True when `a` and `b` are one sentence frame with ONE slot filled differently: their content
 * words (`acTokenSequence`) match in order except a single contiguous span on each side, and
 * neither span is longer than the frame they share. "Comments's Plus-gated parts are fully hidden
 * when the flag is in its default (hidden) state" against the same sentence about Sharing,
 * "retry after 3 failures" against "... 5 failures", "the sidebar can be collapsed" against "the
 * toolbar ...": the swapped slot IS the demand, and the shared frame is what makes the embedding
 * call them the same.
 *
 * MEASURED 2026-09-25 (task ejtcztmpvt7ubqiv2t9t, live `Xenova/all-MiniLM-L6-v2`, 21 hand-typed
 * restatements vs 29 different demands, 15 of them the six live template ACs pairwise): whole-
 * sentence cosine cannot separate the two — restatements 0.484-0.988, different demands
 * 0.174-0.925, and every template pair 0.692-0.810, above `AC_RESTATE_SIMILARITY`. Embedding only
 * the swapped words cannot either: synonym swaps (`shown`/`displayed` 0.737, `passes`/`succeeds`
 * 0.275) overlap sibling swaps (`3`/`5` 0.757, `sidebar`/`toolbar` 0.628). Shape does: every
 * different demand the floor let through is a one-slot swap, while restatements reorder or rewrite
 * ("the embedding model can be chosen" / "user can choose the embedding model" share no aligned
 * frame at all). Vetoing one-slot swaps took wrongly-merged different demands from 25/29 to 1/29
 * and caught restatements from 18/21 to 14/21 — the four lost are synonym swaps ("errors are shown"
 * / "errors are displayed"), which now append a visible duplicate that `revise`'s `acDrops`
 * removes, where a merge silently lost a demand nothing surfaced.
 */
function swapsOneSlot(a: string, b: string): boolean {
  const x = acTokenSequence(a);
  const y = acTokenSequence(b);
  let prefix = 0;
  while (prefix < x.length && prefix < y.length && x[prefix] === y[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < x.length - prefix &&
    suffix < y.length - prefix &&
    x[x.length - 1 - suffix] === y[y.length - 1 - suffix]
  )
    suffix++;
  const shared = prefix + suffix;
  const slotA = x.length - shared;
  const slotB = y.length - shared;
  return slotA > 0 && slotB > 0 && slotA <= shared && slotB <= shared;
}

/**
 * The covering AC for `ac`, lexically (`acsRestate`) or SEMANTICALLY — what the `"triage":"link"`
 * path asks before widening a task's contract.
 *
 * The lexical pass alone is not enough and the measurement says so: `the embedding model can be
 * chosen` vs `user can choose the embedding model` shares 3 of 4 content words (0.75, under the
 * lexical threshold) and `choosing the embedding model is supported` shares 2 of 4 (0.50) — three
 * retyped versions of ONE demand, all three of which used to land as separate criteria. The
 * embedding scores them 0.85-0.88.
 *
 * An AC that only swaps one slot of an existing one (`swapsOneSlot`) is never asked of the
 * embedding: the shared frame scores it as a restatement when the swapped slot makes it a
 * different demand.
 *
 * The lexical pass still runs FIRST because it is free: the model is only loaded when a link
 * would otherwise append, which is the same call that `appendAcToTask` would load it in anyway.
 * `embedFn` is the test seam — passing one keeps the real model out of a unit test.
 */
export async function findRestatedAcDeep(
  acs: string[],
  ac: string,
  options: { embedFn?: (text: string) => Promise<number[]> } = {},
): Promise<string | undefined> {
  const lexical = findRestatedAc(acs, ac);
  if (lexical !== undefined) return lexical;
  const candidates = acs.filter(existing => !swapsOneSlot(existing, ac));
  if (candidates.length === 0) return undefined;
  const embedFn = options.embedFn ?? embed;
  let target: number[];
  try {
    target = await embedFn(ac);
  } catch {
    // Same posture as `embedOrFallback`: an embedder that will not answer must not take the write
    // down. Falling back to the lexical verdict (no match) appends a criterion that may be a
    // duplicate — visible and fixable via `revise`'s `acDrops` — where throwing would lose the link.
    return undefined;
  }
  for (const existing of candidates) {
    let score: number;
    try {
      score = cosineSimilarity(await embedFn(existing), target);
    } catch {
      continue;
    }
    if (Number.isFinite(score) && score >= AC_RESTATE_SIMILARITY) return existing;
  }
  return undefined;
}

/**
 * Record `ac` as another wording of a criterion this task already carries (see
 * `TaskRecord.ac_aliases`) — the write the link path makes INSTEAD of `appendAcToTask` when the
 * re-ask restates something already contracted. `array::union`, so re-linking the same message
 * twice is idempotent. No re-embed: an alias adds no meaning the task vector does not already
 * have, and paying for one would defeat the point of not appending.
 */
export async function appendAcAliasToTask(
  db: Surreal,
  id: RecordId<'task'>,
  ac: string,
): Promise<void> {
  await db.query('UPDATE $id SET ac_aliases = array::union(ac_aliases ?? [], [$ac])', { id, ac });
}

/**
 * Live tasks already contracted to deliver `ac` (matched via `acKey`) — the dedupe lookup behind
 * triage's merge: an AC an existing task already covers must ENRICH that task, never mint a
 * paraphrase beside it. Archived and done tasks are excluded: a re-ask of finished work is a
 * genuinely new demand, not something to fold into a closed record.
 */
export async function findTasksCoveringAc(db: Surreal, ac: string): Promise<TaskRecord[]> {
  const [rows] = await db.query<[TaskRecord[]]>(
    `SELECT * OMIT embedding FROM task WHERE acs != NONE AND state IN ${LIVE_STATES} ORDER BY created_at ASC, id ASC`,
  );
  const key = acKey(ac);
  return (rows ?? []).filter(t => (t.acs ?? []).some(a => acKey(a) === key));
}

/**
 * Where a new mark goes in the standing order. The agent never supplies a NUMBER — it names a
 * neighbouring TASK (or asks for the front) and the rank is derived, which is the whole point:
 * there is no positional bookkeeping to get wrong and no way to hand in a rank that collides.
 * Absent = append behind every existing mark (the historical behaviour).
 */
export interface PriorityPlacement {
  /** Rank strictly ahead of this task's effective precedence. */
  before?: RecordId<'task'>;
  /** Rank strictly behind this task's effective precedence, ahead of whatever followed it. */
  after?: RecordId<'task'>;
  /** Rank ahead of every existing mark. */
  first?: boolean;
}

/** Refusals `prioritizeTask` reports instead of writing a nonsensical order. */
export class PriorityPlacementError extends Error {}

/**
 * Mark a task as taking precedence over unprioritized work (page `prioritize`).
 *
 * With no placement the rank is appended — max(existing)+1, first mark 0 — so naming several
 * priorities in a row serves them in that order, and re-sending on an already-marked task keeps
 * its rank (no demotion to the back of the queue).
 *
 * With a placement the rank is the MIDPOINT between the two neighbours the placement names
 * (6 and 7 → 6.5), so inserting never rewrites another row's rank; the front is `min - 1` and the
 * back is `max + 1`. A placement always MOVES an already-marked task — that is what it was asked
 * for.
 *
 * An anchor is measured by its OWN mark when it carries one, and only otherwise by EFFECTIVE
 * precedence (`effectiveRanks`) — so "before <unmarked subtask of a prioritized parent>" still
 * lands ahead of the rank that subtask experiences, while a MARKED anchor is measured where the
 * order actually puts it. Measuring a marked anchor by its effective rank is what inverted
 * `after`: `effectiveRanks` reports the stronger INHERITED rank for a marked row under a marked
 * parent, so the midpoint against the next RAW mark straddled the ANCESTOR and the new rank
 * landed AHEAD of the anchor. It also refused to anchor behind a marked row whose parent is
 * ARCHIVED, since the walk that builds `effectiveRanks` cannot reach it from any root.
 *
 * An unmarked SIBLING anchor places the task in plain sort order beside it, mark lifted (see
 * `plainSiblingOrder`). Any other anchor that carries no mark ANYWHERE is given one at the tail,
 * immediately next to the task
 * being placed: nothing can sit behind an unmarked task, and the point of a relative placement is
 * to keep the two adjacent, so both join the order at the bottom rather than the call being
 * refused (which left grouping inside the unranked pile with no expression at all).
 *
 * The mark is never written onto children: `nextLeaf` derives a subtree's precedence from it
 * (see `subtreePriorities`).
 */
export async function prioritizeTask(
  db: Surreal,
  id: RecordId<'task'>,
  placement: PriorityPlacement = {},
  why?: string,
): Promise<TaskRecord> {
  // The ORDER is derived over non-archived rows; the existence check is a single-key read, not a
  // linear search through a copy of the table. `getTask` deliberately, not `tasks.find`: the task
  // being prioritized may itself be archived, and "not found" must stay reserved for a row that is
  // genuinely absent.
  const tasks = await listNonArchived(db);
  const key = id.toString();
  const existing = await getTask(db, id);
  if (!existing) throw new Error(`prioritizeTask: task ${id.toString()} not found`);

  const hasPlacement =
    placement.before !== undefined || placement.after !== undefined || placement.first === true;
  if (!hasPlacement && existing.priority !== undefined) {
    // Re-sending on an already-marked task keeps its rank (no demotion), but a reason sent with it
    // is still recorded — that is the one thing such a call is asking to change.
    if (why === undefined) return existing;
    const [kept] = await db.query<[TaskRecord[]]>('UPDATE $id SET priority_why = $why', {
      id,
      why,
    });
    return kept?.[0] ?? existing;
  }

  // Every OTHER mark, ascending — the queue the new rank is inserted into. The task being placed
  // is excluded so re-placing it measures the gap it is moving into, not the one it is leaving.
  const marks = tasks
    .filter(t => t.priority !== undefined && t.id.toString() !== key)
    .map(t => t.priority!)
    .sort((a, b) => a - b);

  const anchorId = placement.first === true ? undefined : (placement.before ?? placement.after);
  if (anchorId !== undefined && anchorId.toString() !== key) {
    const plain = await plainSiblingOrder(db, tasks, existing, anchorId);
    if (plain) {
      const at = plain.findIndex(i => i.toString() === anchorId.toString());
      plain.splice(placement.after !== undefined ? at + 1 : at, 0, existing.id);
      await reorderSiblings(db, existing.parent ?? null, plain);
      const [rows] = await db.query<[TaskRecord[]]>(
        'UPDATE $id SET priority = NONE, priority_why = NONE',
        { id },
      );
      return rows?.[0] ?? existing;
    }
  }

  const eff = effectiveRanks(groupByParent(tasks));
  const tail = (): number => (marks.length === 0 ? 0 : marks[marks.length - 1] + 1);
  const neighbourRank = (target: RecordId<'task'>, label: string): number | undefined => {
    if (target.toString() === key)
      throw new PriorityPlacementError(`a task cannot be placed ${label} itself`);
    const row = tasks.find(t => t.id.toString() === target.toString());
    if (!row) throw new PriorityPlacementError(`${label} target ${target.toString()} not found`);
    // OWN mark first: that is where this queue (and the anchor's own sibling sort) puts it. The
    // effective rank is a FALLBACK for an unmarked anchor, never a correction of a marked one.
    return row.priority ?? eff.get(target.toString());
  };

  let rank: number;
  // Set when the anchor carried no mark at all and had to be given one to sit next to.
  let anchorMark: undefined | { id: RecordId<'task'>; rank: number };
  if (placement.first === true) {
    rank = marks.length === 0 ? 0 : marks[0] - 1;
  } else if (placement.before !== undefined) {
    const target = neighbourRank(placement.before, 'before');
    if (target === undefined) {
      // Unranked anchor: it joins the order right behind the task being placed.
      rank = tail();
      anchorMark = { id: placement.before, rank: rank + 1 };
    } else {
      const predecessors = marks.filter(r => r < target);
      const predecessor = predecessors[predecessors.length - 1];
      rank = predecessor === undefined ? target - 1 : (predecessor + target) / 2;
    }
  } else if (placement.after !== undefined) {
    const target = neighbourRank(placement.after, 'after');
    if (target === undefined) {
      // Unranked anchor: it joins the order right ahead of the task being placed.
      const anchor = tail();
      anchorMark = { id: placement.after, rank: anchor };
      rank = anchor + 1;
    } else {
      const successor = marks.find(r => r > target);
      rank = successor === undefined ? target + 1 : (target + successor) / 2;
    }
  } else {
    rank = tail();
  }

  if (anchorMark)
    await db.query('UPDATE $id SET priority = $priority', {
      id: anchorMark.id,
      priority: anchorMark.rank,
    });
  // The reason rides the SAME write as the rank it argues for. Omitted, it is left alone: a
  // re-placement that says nothing must not erase the argument the previous one made.
  const [rows] = await db.query<[TaskRecord[]]>(
    why === undefined
      ? 'UPDATE $id SET priority = $priority'
      : 'UPDATE $id SET priority = $priority, priority_why = $why',
    { id, priority: rank, why },
  );
  const row = rows?.[0];
  if (!row) throw new Error(`prioritizeTask: task ${id.toString()} not found`);
  return row;
}

/**
 * THE SIBLINGS A MOVE NEXT TO AN UNMARKED SIBLING IS MADE AMONG, or undefined when the move is not
 * one: the live siblings of `task` in sort order, `task` itself left out.
 *
 * Siblings are ordered by mark first and `sort_order` after (`sortSiblings`), and the mark that
 * counts is the SUBTREE's (`subtreePriorities`), not one inherited from a parent. An anchor with
 * none sits in the plain `sort_order` walk, so the task is placed there too: its own mark lifted,
 * the siblings renumbered with it beside the anchor. Marking the pair at the tail of the queue
 * instead served both ahead of every unmarked sibling, which turned a one-place move into a jump
 * to the front (msg:ts1jpqv06nnfn7u9xibs). Not a move like that when the two are not siblings, or
 * when a marked descendant would keep the task among the marked rows anyway.
 */
async function plainSiblingOrder(
  db: Surreal,
  tasks: TaskRecord[],
  task: TaskRecord,
  anchorId: RecordId<'task'>,
): Promise<RecordId<'task'>[] | undefined> {
  const key = task.id.toString();
  const unmarkedSelf = tasks.map(t =>
    t.id.toString() === key ? { ...t, priority: undefined } : t,
  );
  const subtree = subtreePriorities(groupByParent(unmarkedSelf));
  if (subtree.has(key) || subtree.has(anchorId.toString())) return undefined;
  const siblings = sortSiblings(await getSiblings(db, task.parent ?? null));
  const has = (id: string) => siblings.some(s => s.id.toString() === id);
  if (!has(key) || !has(anchorId.toString())) return undefined;
  return siblings.filter(s => s.id.toString() !== key).map(s => s.id);
}

/** Every task carrying a precedence mark, strongest first — the standing priority queue the
 * router serves before anything else (page `prioritize` renders it back to the agent). */
export async function listPrioritized(db: Surreal): Promise<TaskRecord[]> {
  const [rows] = await db.query<[TaskRecord[]]>(
    `SELECT * OMIT embedding FROM task WHERE priority > ${MIN_FINITE_PRIORITY} ORDER BY priority`,
  );
  return rows ?? [];
}

/**
 * How many UNFINISHED tasks carry NO precedence mark — i.e. exactly the part of the pool that
 * `listPrioritized` (and therefore the `order` page) cannot see. The `order` page prints this so a
 * reader is never left to infer that a listing of marked rows is the whole queue; without it, a
 * page showing only finished marks reads as "nothing here outranks my task", which is backwards.
 *
 * `GROUP ALL` is load-bearing: without it `count()` returns one row PER MATCH, so reading row 0
 * caps the tally at 1.
 */
export async function countUnprioritizedOpen(db: Surreal): Promise<number> {
  const [rows] = await db.query<[{ count: number }[]]>(
    `SELECT count() FROM task WHERE priority = NONE AND state IN ${LIVE_STATES} GROUP ALL`,
  );
  return rows?.[0]?.count ?? 0;
}

/** Lift a task's precedence mark (page `prioritize` with `"clear": true`) — it rejoins the plain
 * `sort_order` walk, so a finished priority never stays wedged at the front forever. */
export async function clearPriority(db: Surreal, id: RecordId<'task'>): Promise<TaskRecord> {
  // `priority_why` goes with it: a rationale for a rank that no longer exists would otherwise be
  // printed next to the next rank this task is ever given, arguing for a placement nobody made.
  const [rows] = await db.query<[TaskRecord[]]>(
    'UPDATE $id SET priority = NONE, priority_why = NONE',
    { id },
  );
  const row = rows?.[0];
  if (!row) throw new Error(`clearPriority: task ${id.toString()} not found`);
  return row;
}

/** Root tasks share a synthetic grouping key distinct from any real record id string. */
const ROOT_KEY = '__root__';

function parentKey(task: TaskRecord): string {
  return task.parent ? task.parent.toString() : ROOT_KEY;
}

/**
 * Deterministic sibling order: precedence first (see `subtreePriorities` — a marked subtree
 * outranks every unmarked sibling, lower rank first; `servingRanks` adds findings' subtrees after
 * every mark), then findings (`TaskRecord.finding`) ahead
 * of other siblings, then `sort_order` ascending, tie-broken by
 * `created_at` then `id` (the spec only mandates `sort_order`; the tie-break exists purely so DFS
 * order is stable when two siblings share a sort_order, e.g. legacy/migrated data).
 * `priorities` is omitted where precedence is irrelevant (plain sibling listings).
 */
/**
 * `RecordId.toString()` runs surrealdb's escapeIdent on every call; the board fold calls it on the
 * same ids thousands of times per read. MEASURED 2026-11-14: escapeIdent 2.4 s of a 30 s extension-
 * host profile even after sortSiblings stopped re-reading keys. Cached per id object.
 */
const idKeys = new WeakMap<object, string>();
function idKey(ref: RecordId): string {
  let key = idKeys.get(ref);
  if (key === undefined) idKeys.set(ref, (key = ref.toString()));
  return key;
}

function sortSiblings(tasks: TaskRecord[], priorities?: Map<string, number>): TaskRecord[] {
  // Keys are read ONCE per task, not per comparison: `id.toString()` runs surrealdb's escapeIdent,
  // and the walk re-sorts every sibling list on every pick — measured 2026-11-14 at 9 s of a 30 s
  // extension-host profile (escapeIdent 5.3 s, sortSiblings 3.6 s) on a 1212-row forest.
  const keyed = tasks.map(task => {
    const id = idKey(task.id);
    return { task, id, rank: priorities?.get(id), created: msOf(task.created_at) };
  });
  keyed.sort((a, b) => {
    if (a.rank !== b.rank) {
      if (a.rank === undefined) return 1;
      if (b.rank === undefined) return -1;
      return a.rank - b.rank;
    }
    if (Boolean(a.task.finding) !== Boolean(b.task.finding)) return a.task.finding ? -1 : 1;
    if (a.task.sort_order !== b.task.sort_order) return a.task.sort_order - b.task.sort_order;
    const createdDiff = a.created - b.created;
    if (createdDiff !== 0) return createdDiff;
    return a.id.localeCompare(b.id);
  });
  return keyed.map(k => k.task);
}

/**
 * Parent -> children, over the rows this pass was GIVEN — and that qualifier is the whole rule
 * here. Every walk in this file (`nextLeaf`, `outrankingLeaf`, `explainPick`, `prioritizeTask`,
 * `firstOpenLeafUnder`) starts from `byParent.get(ROOT_KEY)`, so a row bucketed under a parent key
 * that is not itself in `tasks` sits in a bucket no walk ever visits. That happens two ways: the
 * caller filtered archived rows out (every one of those five does), or the `parent` id genuinely
 * no longer resolves.
 *
 * ORPHANS ARE ADOPTED AS ROOTS. A live task under an archived parent was otherwise counted as open
 * work by every flat tally, listed by `order`, and unservable by any sequence of calls — it also
 * read as unmarked to `effectiveRanks` however many times `prioritize` stamped it, since that walk
 * starts at the roots too (measured 2026-09-04 under 87nubhch0hjs505pvbiz, fixed for DISPLAY only;
 * the compute half is oly9s1t6x52wl16mcgpb). Adoption is the one repair that fixes EXISTING rows
 * as well as future ones: nothing has to be re-parented on disk, and it needs no cascade at
 * archive time, so archiving stays the cheap single-row write it is. It also covers the dangling
 * case, which no archive-time rule could — there is no archive call involved in a `parent` that
 * stopped resolving.
 *
 * What it deliberately does NOT do: resurrect the archived ancestor (it is not in `tasks`, so it
 * is never a candidate and never a prune), or skip any prune of the orphan's own — an adopted
 * orphan is walked exactly like any other root, blockers, questions and children included. The one
 * meaning that changes is that an archived parent no longer HIDES its live descendants; if that is
 * not what an archive intended, the descendants wanted archiving too, and that is now a visible
 * choice rather than a silent disappearance.
 */
function groupByParent(tasks: TaskRecord[]): Map<string, TaskRecord[]> {
  const present = new Set(tasks.map(t => t.id.toString()));
  const map = new Map<string, TaskRecord[]>();
  for (const task of tasks) {
    const parent = parentKey(task);
    const key = parent !== ROOT_KEY && !present.has(parent) ? ROOT_KEY : parent;
    const list = map.get(key);
    if (list) list.push(task);
    else map.set(key, [task]);
  }
  return map;
}

/** A blocker in this state holds nothing: its work is finished. `validating` counts — the first
 * completion lands there and frees dependants (see `completeTask`); a rejection sends it back to a
 * live state, and the edge, which completion keeps, blocks them again. */
export function blockerFinished(blocker: Pick<TaskRecord, 'state'>): boolean {
  return blocker.state === 'done' || blocker.state === 'archived' || blocker.state === 'validating';
}

/** The `blocked_by` edges that still WAIT on something: an edge pointing at a finished row
 * (`blockerFinished`) holds nothing. Resolution needs the blockers themselves, so pass
 * `byId` (keyed by `id.toString()`); an id missing from it is treated as unfinished — the
 * conservative read for a partial SELECT, since "not in the rows I was given" is not evidence
 * that the blocker landed. */
export function openBlockers(task: TaskRecord, byId?: Map<string, TaskRecord>): RecordId<'task'>[] {
  return (task.blocked_by ?? []).filter(ref => {
    const blocker = byId?.get(idKey(ref));
    return !blocker || !blockerFinished(blocker);
  });
}

/** Waiting on unfinished work. Derived, like every other state in this file: WITH `byId` it looks
 * at each blocker's state, so a wait on a finished task is no wait at all. Without `byId` it
 * degrades to pure array membership — which is exactly the bug that made 3gm3s1vrdo4jwk0e6cv2
 * (and its whole subtree) unservable for four sessions after its blocker finished, so every
 * SELECTION path must pass the map. Completion keeps the edge (a reopened blocker blocks again),
 * so this derivation is the only thing that frees a dependant. */
export function isBlocked(task: TaskRecord, byId?: Map<string, TaskRecord>): boolean {
  return openBlockers(task, byId).length > 0;
}

/**
 * `tasks` plus the rows their `blocked_by` edges point at that are not already in `tasks` — the
 * exact closure that lets a derivation run on a FILTERED set without `openBlockers` lying.
 *
 * `openBlockers` reads an id missing from its map as UNFINISHED, which is the right default for a
 * partial SELECT ("not in the rows I was given" is not evidence the blocker landed) but is wrong
 * the moment the filter is deliberate: drop the terminal rows and every live task blocked by a
 * `done` task starts reporting `blocked`. Rather than weaken that default — the conservative read
 * is what keeps a genuinely unknown blocker from being waved through — this fetches the missing
 * blockers so the map is COMPLETE over the edges that exist, and the default never has to fire.
 *
 * Bounded by the edges live work actually carries, not by the table: it is one key lookup of a
 * handful of ids (`FROM $ids`, the primary key — `WHERE id IN $ids` degrades to a scan), and no
 * query at all when nothing is blocked. Read-only; it never adds a row to any caller's TALLY, only
 * to the map `effectiveState`/`isBlocked` resolve against.
 */
async function withBlockers(db: Surreal, tasks: TaskRecord[]): Promise<TaskRecord[]> {
  const present = new Set(tasks.map(t => t.id.toString()));
  const missing = new Map<string, RecordId<'task'>>();
  for (const task of tasks) {
    for (const ref of task.blocked_by ?? []) {
      const key = ref.toString();
      if (!present.has(key)) missing.set(key, ref);
    }
  }
  if (missing.size === 0) return tasks;

  const [rows] = await db.query<[TaskRecord[]]>('SELECT * OMIT embedding FROM $ids', {
    ids: [...missing.values()],
  });
  return [...tasks, ...(rows ?? [])];
}

/** `id.toString()` → row, the lookup every derivation above wants. */
export function indexById(tasks: TaskRecord[]): Map<string, TaskRecord> {
  return new Map(tasks.map(t => [idKey(t.id), t]));
}

/** Number of embedded questions on `task` still awaiting an answer. 0 = fully resolved.
 * Counts with `isUnresolved`, the SAME predicate the `task_questions_state` DB event evaluates,
 * so the stored `state` and this count can never disagree about the same row. */
export function openQuestionCount(task: TaskRecord): number {
  return (task.questions ?? []).filter(isUnresolved).length;
}

/** A task with an unanswered embedded question is "parked": non-actionable by derivation — not
 * returned by nextLeaf, not counted in open/active, its subtree pruned from leaf selection, and
 * its completion refused until every question is answered. The stop gate then asks the USER. */
export function hasOpenQuestion(task: TaskRecord): boolean {
  return openQuestionCount(task) > 0;
}

/**
 * Children that still gate their parent's completion (the `complete` page's "open subitems"
 * refusal): real
 * pending work (`open`/`in_progress`) or an unresolved decision (`feedback` state, or a child
 * carrying an unanswered embedded question — a question-parked child is not closed, whatever its
 * stored state). `done` and `archived` (closed in a prior cycle) never gate.
 * A single predicate shared by every completion/redirect gate: when the sites disagreed
 * (`state !== 'done'` counted archived children), an umbrella with only archived children left
 * was permanently un-completable — `counts` saw no open work and no leaf was startable, yet
 * completion stayed PROHIBITED, deadlocking the Stop hook.
 */
export function pendingChildren(children: TaskRecord[]): TaskRecord[] {
  return children.filter(
    c =>
      c.state === 'open' ||
      c.state === 'in_progress' ||
      // `validating` is pending for exactly the reason the state exists: the child's own worker
      // called it finished and nothing has checked that yet, so its result is not a result the
      // parent can build on — it may still be sent back. Omitting it made the router and the
      // completion gate disagree about one row: `dfsLeaf` handed the parent out as servable while
      // `runComplete`'s own gate (which counts anything not done/archived) would refuse it.
      c.state === 'validating' ||
      c.state === 'feedback' ||
      hasOpenQuestion(c),
  );
}

/**
 * What a task's state EFFECTIVELY is, as selection experiences it. `blocked` stays purely derived
 * (a function of `blocked_by`/children, never stored — a stored copy would go stale the instant a
 * blocker is lifted or a child completes). `questions` USED to be purely derived too, but is now
 * ALSO a real value of `TaskState` itself, kept in sync by the `task_questions_state` DB event —
 * so `hasOpenQuestion(task)` below is a belt-and-suspenders read of the exact same fact the event
 * already wrote into `task.state`, not a second source of truth: the event is the only writer.
 */
export type EffectiveTaskState = 'blocked' | 'questions' | TaskState;

/**
 * Effective state of ONE task, given ALL of its direct children (pass `[]` for a leaf):
 *
 * 1. `done`/`archived` pass straight through. Terminal is terminal: a closed task is not
 *    "blocked" by anything, and it is what makes rule 3 below well-founded.
 * 2. An unresolved embedded question wins over everything else → `questions`. Clearing it takes
 *    either the USER's answer or a settlement naming the evidence that already determines it, so
 *    it must not be hidden behind `blocked`, which the agent clears with no such account. This
 *    is the user's own SurrealQL sketch ("state = questions when
 *    any question has answer == NONE, else raw state") — now also the ASSERTed DB EVENT in
 *    schema.ts, so this check and `task.state` itself agree by construction.
 * 3. A non-empty `blocked_by`, OR any child that still gates it (`pendingChildren`) → `blocked`.
 *    "Parent tasks are blocked by children, always" — a parent whose children are unfinished is
 *    not dispatchable, and reporting it as plain `open` is what made the dispatch gate say
 *    "0 waiting on unfinished work" on a board full of parents with open children.
 * 4. Otherwise the raw state (`open`, `in_progress`, `feedback`).
 *
 * Derivation only — this function NEVER writes. `setTaskState` still stores just the four writable
 * states; every reader that wants the truth calls this.
 */
export function effectiveState(
  task: TaskRecord,
  children: TaskRecord[] = [],
  byId?: Map<string, TaskRecord>,
): EffectiveTaskState {
  if (task.state === 'done' || task.state === 'archived') return task.state;
  if (hasOpenQuestion(task)) return 'questions';
  if (isBlocked(task, byId)) return 'blocked';
  if (pendingChildren(children).length > 0) return 'blocked';
  return task.state;
}

/**
 * Effective state of EVERY task in one pass, keyed by `id.toString()` — the shape the tallies and
 * the dispatch gate want, so they never re-derive parent/child links themselves (and never
 * accidentally derive them from a partial SELECT: a task whose children are missing from `tasks`
 * reads as a childless leaf, which is exactly how a parent gets mis-reported as `open`).
 */
export function effectiveStates(tasks: TaskRecord[]): Map<string, EffectiveTaskState> {
  const byParent = groupByParent(tasks);
  const byId = indexById(tasks);
  const map = new Map<string, EffectiveTaskState>();
  for (const task of tasks) {
    map.set(task.id.toString(), effectiveState(task, byParent.get(task.id.toString()) ?? [], byId));
  }
  return map;
}

/** The shape `recordLiteralList` accepts for a `task` id — used by the one caller that has to
 * ASK before interpolating (`findStaleFormalLinks` reads ids that a direct DB edit wrote, and a
 * malformed one is a finding, not a crash). */
const TASK_RECORD_SHAPE = /^task:(?:[A-Za-z0-9_]+|⟨[A-Za-z0-9_]+⟩)$/;

/**
 * A record-id array spelled as a SurrealQL LITERAL list, `[task:a, task:b]`.
 *
 * Bound parameters are the default everywhere else in this file; this is the one place they are
 * wrong. Measured on 21 ids against the live table under SurrealDB 3.0.0: `parent IN [<literals>]`
 * compiles to a `UnionIndexScan` (one `IndexScan` per id) and costs 2.0 ms, while the identical
 * `parent IN $ids` compiles to a `TableScan` and costs 46 ms — the planner cannot see through the
 * bound array to pick `task_parent`. It runs deeper than the planner there, too:
 * `array::find_index($ids, x)` answers `NONE` where the literal form answers the index.
 *
 * THE DAEMON NO LONGER NEEDS THIS — 3.2.4 plans `parent IN $ids` as a `UnionIndexScan` and
 * `array::find_index($ids, x)` answers correctly (measured 2026-09-16) — but the TEST engine does:
 * `@surrealdb/wasm` tops out at 3.0.3 on npm, so `mem://` still runs the old planner and every
 * `src/db/*.test.ts` would regress to table scans, and the `find_index` form to a wrong answer.
 * Delete this only when the wasm engine catches up; see `daemon.ts`'s `SURREAL_VERSION`.
 *
 * Ids therefore reach the query text, so the shape is asserted rather than trusted: SurrealDB's
 * generated ids and this project's legacy ids are all `[A-Za-z0-9_]+` (verified across the whole
 * live table), and anything else throws instead of being interpolated. `table` is checked against
 * every id rather than assumed, so a `context:` id can never be spliced into a `task` query.
 */
function recordLiterals(
  table: 'context' | 'task',
  ids: readonly { toString(): string }[],
): string[] {
  // SDK 2.2+ prints an id that starts with a digit escaped, `task:⟨39w1…⟩`; both spellings are safe.
  const shape = new RegExp(`^${table}:(?:[A-Za-z0-9_]+|⟨[A-Za-z0-9_]+⟩)$`);
  return ids.map(id => {
    const text = id.toString();
    if (!shape.test(text)) throw new Error(`unsafe record id: ${text}`);
    return text;
  });
}

function recordLiteralList(
  table: 'context' | 'task',
  ids: readonly { toString(): string }[],
): string {
  return `[${recordLiterals(table, ids).join(', ')}]`;
}

/** Ids per statement — see `recordEqualityOr`, which is where both bounds are measured. */
const RECORD_PREDICATE_TERMS = 32;

/**
 * The same id list spelled as `field = a OR field = b …` instead of `field IN [a, b, …]`.
 *
 * 3.2.4 plans the two differently, and only this one uses the index. Measured 2026-09-16 on the
 * live table (3,503 rows) against the pinned daemon:
 *
 *   WHERE parent IN [64 literals]    51.3 ms   full iteration + `pre_decode_filter`
 *   WHERE parent = … OR parent = …    2.8 ms   UnionIndexScan over 64 IndexScans
 *   WHERE parent IN [105 literals]   63.9 ms
 *   WHERE parent = … (105 of them)   15.1 ms   — 410 rows, byte-identical to the `IN` form
 *
 * `recordLiteralList` documents the opposite result under 3.0.0, and it was true then: the
 * regression arrived with the upgrade. The literal spelling is still what gets interpolated (the
 * planner has to SEE the ids — a bound array defeats it on both engines, see that docblock), so
 * this shares `recordLiterals` with it — the same asserted ids — and only changes the operator.
 *
 * Returns one clause PER CHUNK, never one long chain, for two reasons that meet in the middle: a
 * chain of 124+ OR terms is a PARSE error ("this expression nests or chains operators too
 * deeply", measured by bisection — the cap is 123), and `IN` itself stops being indexed somewhere
 * between 32 and 64 ids (32 plans `UnionIndexScan`, 64 plans `TableScan`, in BOTH the literal and
 * the `$ids` spelling — the regression is the id COUNT, not the binding). 32 terms per statement
 * sits inside both limits; on all 186 distinct parents of the live table, six such statements in
 * one round-trip answer in 21.2 ms where the single `IN` costs 76.7 ms, row-for-row identical.
 */
function recordEqualityOr(
  field: string,
  table: 'context' | 'task',
  ids: readonly { toString(): string }[],
): string[] {
  const literals = recordLiterals(table, ids);
  const clauses: string[] = [];
  for (let i = 0; i < literals.length; i += RECORD_PREDICATE_TERMS) {
    clauses.push(
      literals
        .slice(i, i + RECORD_PREDICATE_TERMS)
        .map(id => `${field} = ${id}`)
        .join(' OR '),
    );
  }
  return clauses;
}

/**
 * The children of each of `ids`, keyed by the PARENT's `id.toString()`.
 *
 * One indexed read of the child rows themselves, rather than a `count()` subquery per parent: the
 * subquery form measured 2,270 ms against 3,503 rows (one index probe per row), and it would hand
 * back a boolean where `effectiveState` wants the actual children. Note what is NOT in the
 * `WHERE`: the "does this child still gate?" test (`pendingChildren`) is row-local but unindexed,
 * and ANDing it onto `parent IN [...]` collapses the whole plan back to a `TableScan` — 48 ms
 * against 2 ms. The gate is applied to the rows that come back.
 */
async function childrenByParent(
  db: Surreal,
  ids: RecordId<'task'>[],
): Promise<Map<string, TaskRecord[]>> {
  const map = new Map<string, TaskRecord[]>();
  if (ids.length === 0) return map;
  const results = await db.query<TaskRecord[][]>(
    recordEqualityOr('parent', 'task', ids)
      .map(where => `SELECT * OMIT embedding FROM task WHERE ${where};`)
      .join(''),
  );
  for (const row of results.flat()) {
    if (!row.parent) continue;
    const key = row.parent.toString();
    const bucket = map.get(key);
    if (bucket) bucket.push(row);
    else map.set(key, [row]);
  }
  return map;
}

/**
 * `effectiveStates` for a BOUNDED set of rows — the same answer, without reading the table.
 *
 * `effectiveStates` demands every row precisely because it derives the parent/child link from the
 * array it is handed: a task whose children are absent reads as a childless leaf, so a caller with
 * twenty rows to print had to load all 3,503 (97 ms) to colour them. This version takes the two
 * facts that are NOT row-local — the children, and the blocker states — from the database instead,
 * so it is correct on any subset and costs ~4 ms for a page-sized one. It is strictly SAFER than
 * the full-table form, not a weaker approximation: the children come from the table, so they
 * cannot be missing from the caller's slice.
 *
 * Translating the whole derivation into SurrealQL was tried and rejected — it agreed on all 3,503
 * rows but ran at 103 ms against the JS form's 97 ms, because the cost is visiting the rows, not
 * computing over them. Not reading them is the only thing that wins.
 */
export async function effectiveStatesFor(
  db: Surreal,
  tasks: TaskRecord[],
): Promise<Map<string, EffectiveTaskState>> {
  if (tasks.length === 0) return new Map();
  const ids = tasks.map(t => t.id);
  const [byId, byParent] = await Promise.all([
    withBlockers(db, tasks).then(indexById),
    childrenByParent(db, ids),
  ]);
  const map = new Map<string, EffectiveTaskState>();
  for (const task of tasks) {
    const key = task.id.toString();
    map.set(key, effectiveState(task, byParent.get(key) ?? [], byId));
  }
  return map;
}

/**
 * Precedence per subtree, derived — never stored on the descendants. A task's entry is the
 * strongest (numerically lowest) `priority` mark carried by the task itself or by anything below
 * it; tasks with no mark anywhere in their subtree are absent from the map and sort last.
 * Deriving it on every pass is what makes a prioritized parent keep the lane through split,
 * extend and move: a child gains (or loses) precedence purely by where it hangs, so the router
 * finishes the prioritized subtree before it looks at unrelated work.
 */
function subtreePriorities(byParent: Map<string, TaskRecord[]>): Map<string, number> {
  const best = new Map<string, number>();
  function visit(task: TaskRecord): number | undefined {
    let rank = task.priority;
    for (const child of byParent.get(task.id.toString()) ?? []) {
      const childRank = visit(child);
      if (childRank !== undefined && (rank === undefined || childRank < rank)) rank = childRank;
    }
    if (rank !== undefined) best.set(task.id.toString(), rank);
    return rank;
  }
  for (const root of byParent.get(ROOT_KEY) ?? []) visit(root);
  return best;
}

/** The rank a finding's subtree serves at: after every `priority` mark, before unmarked work. */
const FINDING_RANK = Number.MAX_VALUE;

/** The rank an entered branch serves at: after findings, before branches never entered. */
const ENTERED_RANK = Number.POSITIVE_INFINITY;

/**
 * `subtreePriorities` plus findings and entered branches, for the walks that SERVE. USER RULING
 * (msg h2enhrpjtm2m3ijqyd5z, msg 0tm6ouqfc2d1646mlw3u): a finding runs first, then its parent, then
 * everything else. So every subtree holding a finding whose parent is unfinished outranks its
 * unmarked siblings at each level, and keeps that while the parent is unfinished — the parent is
 * served right after its finding, not back at its own `sort_order`. USER RULING (msg
 * 1f2tex1ym5tq65yc7psq): a whole branch finishes before another starts, so an unfinished subtree
 * already entered (`entered_at`) outranks unmarked siblings never entered — else a sibling that
 * sorts earlier jumps in the moment its blocker clears, while the entered parent waits with its
 * children done. Never used for the ranks the `order` page prints: neither is a mark.
 */
function servingRanks(byParent: Map<string, TaskRecord[]>): Map<string, number> {
  const ranks = subtreePriorities(byParent);
  function visit(task: TaskRecord, parent?: TaskRecord): { entered: boolean; found: boolean } {
    let found = Boolean(task.finding) && parent !== undefined && isLiveState(parent.state);
    let entered = task.entered_at !== undefined;
    for (const child of byParent.get(task.id.toString()) ?? []) {
      const below = visit(child, task);
      if (below.found) found = true;
      if (below.entered) entered = true;
    }
    entered &&= isLiveState(task.state);
    const key = task.id.toString();
    if (found && !ranks.has(key)) ranks.set(key, FINDING_RANK);
    if (entered && !ranks.has(key)) ranks.set(key, ENTERED_RANK);
    return { entered, found };
  }
  for (const root of byParent.get(ROOT_KEY) ?? []) visit(root);
  return ranks;
}

/**
 * The prune the router performs on the way DOWN: a task the user paused (`feedback`), or that is
 * dependency-blocked, deferred, or parked on an
 * unanswered question takes its WHOLE subtree out of selection until that resolves. Named once so
 * the two callers cannot drift — `dfsLeaf` applies it while walking, `selectionView` reports it to
 * pages that scan the table flat. NOT `pendingChildren`: an umbrella that is merely waiting on its
 * own open children is `blocked` itself, yet those children are precisely the work to serve.
 * Nor a wait on its OWN descendant: one stored before the depends page refused it must not hide
 * the descendant it names.
 */
function prunesSubtree(task: TaskRecord, byId?: Map<string, TaskRecord>): boolean {
  return (
    task.state === 'feedback' ||
    outsideBlockers(task, byId).length > 0 ||
    hasOpenQuestion(task) ||
    isDeferred(task)
  );
}

/** `openBlockers` minus the ones inside `task`'s own subtree. */
function outsideBlockers(task: TaskRecord, byId?: Map<string, TaskRecord>): RecordId<'task'>[] {
  return openBlockers(task, byId).filter(ref => !isDescendant(ref, task, byId));
}

/** Whether `ref` sits below `task`, read up `ref`'s parent chain through `byId`. */
function isDescendant(
  ref: RecordId<'task'>,
  task: TaskRecord,
  byId?: Map<string, TaskRecord>,
): boolean {
  const target = idKey(task.id);
  const seen = new Set<string>();
  for (let row = byId?.get(idKey(ref)); row?.parent; row = byId?.get(idKey(row.parent))) {
    const up = idKey(row.parent);
    if (up === target) return true;
    if (seen.has(up)) return false;
    seen.add(up);
  }
  return false;
}

/**
 * Conditions this process can see cleared on its own, without the host. Node-side code registers
 * one (checkspace.ts: a queued slow check's result file has landed); the webview never does, so
 * there every condition stands until the host clears it.
 */
let conditionCleared: (on: string) => boolean = () => false;
export function setConditionCleared(fn: (on: string) => boolean): void {
  conditionCleared = fn;
}

/** Deferred by the `defer` page and not yet due: a condition still standing, or a time not reached. */
export function isDeferred(task: TaskRecord, now = Date.now()): boolean {
  if (task.deferred_on) return !conditionCleared(task.deferred_on);
  return task.deferred_until !== undefined && msOf(task.deferred_until) > now;
}

/**
 * Post-order DFS: descend into children first (skipping/pruning any task whose `blocked_by`
 * is non-empty OR which carries an unanswered embedded question — in both cases its entire
 * subtree is un-startable until the dependency/decision resolves), and only consider a task
 * itself once none of its children yielded a leaf. A task qualifies as the leaf iff its own
 * state is `open` AND none of its direct children are `open`/`in_progress`/`feedback` or
 * question-parked (a non-open parent never qualifies itself, but its open children are still
 * visited — DFS still recurses into a non-open parent's children). `skip` refuses a task that
 * would otherwise qualify, so the walk goes on to the next one.
 */
function dfsLeaf(
  task: TaskRecord,
  byParent: Map<string, TaskRecord[]>,
  priorities: Map<string, number>,
  byId: Map<string, TaskRecord>,
  skip?: (task: TaskRecord) => boolean,
): null | TaskRecord {
  if (prunesSubtree(task, byId)) return null;

  const children = sortSiblings(byParent.get(idKey(task.id)) ?? [], priorities);
  for (const child of children) {
    const leaf = dfsLeaf(child, byParent, priorities, byId, skip);
    if (leaf) return leaf;
  }

  // Shared with `completeTask`'s own gate (`pendingChildren`): `done`/`archived` children never
  // gate, so a parent whose subtasks are all done or archived is exactly as leaf-eligible as a
  // childless one — it must not be stranded `open` with no route back to it just because it once
  // had subtasks. Using the same predicate as completion keeps the two in lockstep: dfsLeaf never
  // hands out a task completion would immediately refuse for a still-pending child — held or
  // awaiting its validator included (USER note dx908e65). A wait on its own descendant, stored
  // before the depends page refused one, holds it here, not at the prune above.
  if (
    task.state === 'open' &&
    openBlockers(task, byId).length === 0 &&
    pendingChildren(children).length === 0 &&
    !skip?.(task)
  )
    return task;
  return null;
}

/**
 * Next-task selection order (identical for `guide next`, the router's task pick, and the
 * post-completion reselection): root tasks in `sort_order`, depth-first into each subtree, children before self,
 * pruning any subtree whose root is blocked; the first `open` task with no open/in-progress
 * children is the next leaf. Only non-archived tasks are considered.
 */
export async function nextLeaf(
  db: Surreal,
  skip?: (task: TaskRecord) => boolean,
): Promise<null | TaskRecord> {
  const tasks = await selectionForest(db);
  // An archived blocker still has to be RESOLVABLE, or its dependent reads as waiting on a missing
  // id forever — that is why the whole table used to be read and only then filtered. `withBlockers`
  // fetches exactly those blockers by key instead, so the archived rows nothing points at stay
  // where they are.
  return foldNextLeaf(tasks, await withBlockers(db, tasks), skip);
}

/**
 * The JS half of `nextLeaf`, over a forest somebody else read (see `foldCounts` for why). `blockers`
 * is the forest plus whatever `blocked_by` points at outside it — rows in both are harmless.
 */
export function foldNextLeaf(
  forest: TaskRecord[],
  blockers: TaskRecord[],
  skip?: (task: TaskRecord) => boolean,
): null | TaskRecord {
  const byId = indexById([...forest, ...blockers]);
  const byParent = groupByParent(forest);
  return pickLeaf(byParent, servingRanks(byParent), byId, skip);
}

/**
 * Every task the task lane would take RIGHT NOW: its pick, then its pick with that one passed over,
 * and so on — no state changes, so nothing that waits on running work or on its own children is in
 * it. The ONE predicate behind the "Ready to work" count and the rows that stop lists
 * (msg:ighayr2oojd3jzm05h3w), so the bucket and the lane cannot disagree.
 */
export function foldReadyNow(forest: TaskRecord[], blockers: TaskRecord[]): Set<string> {
  const ready = new Set<string>();
  const skip = (t: TaskRecord): boolean => ready.has(t.id.toString());
  for (
    let leaf = foldNextLeaf(forest, blockers, skip);
    leaf;
    leaf = foldNextLeaf(forest, blockers, skip)
  )
    ready.add(leaf.id.toString());
  return ready;
}

/** The whole-tree walk behind `nextLeaf`, split out so the start-side ban can ask the same
 * question ("what would the router serve right now?") without re-querying. */
function pickLeaf(
  byParent: Map<string, TaskRecord[]>,
  priorities: Map<string, number>,
  byId: Map<string, TaskRecord>,
  skip?: (task: TaskRecord) => boolean,
): null | TaskRecord {
  for (const root of sortSiblings(byParent.get(ROOT_KEY) ?? [], priorities)) {
    const leaf = dfsLeaf(root, byParent, priorities, byId, skip);
    if (leaf) return leaf;
  }
  return null;
}

/** `foldServeOrder`'s answer: every forest row, in the order the router will reach it. */
export interface ServeOrder {
  /** Forest ids, `id.toString()`: the router's successive picks first, then every other row in the
   * router's walk order (children before parent, `sortSiblings` among siblings). */
  order: string[];
  /** The ids among `order` the router will serve: the successive picks. */
  served: Set<string>;
  /** The ids the task lane would take right now (`foldReadyNow`) — what "Ready to work" lists. */
  ready: Set<string>;
  /** Every `open` row the replay never picks, keyed like `order`: what holds it and why. */
  holds: Map<string, Hold>;
}

/**
 * What keeps an open task out of the router's run. `via` says where the hold sits: on the task
 * itself, on a task it is `blocked_by`, on an ancestor whose subtree is pruned, or on a subtask
 * that must finish first. `by` is that task (the task itself for `self`).
 */
export interface Hold {
  by: TaskRecord;
  via: 'ancestor' | 'blocker' | 'self' | 'subtask';
  why: string;
}

/** A standing deferral in words — "deferred until <time> on <condition>: <reason>". */
export function deferralText(task: TaskRecord): string {
  const parts = ['deferred'];
  if (task.deferred_until !== undefined && msOf(task.deferred_until) > Date.now()) {
    const when = new Date(msOf(task.deferred_until)).toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
    parts.push(`until ${when}`);
  }
  if (task.deferred_on) parts.push(`on ${task.deferred_on}`);
  const head = parts.join(' ');
  return task.deferred_reason ? `${head}: ${task.deferred_reason}` : head;
}

/** Why `task` holds its own subtree (`prunesSubtree`), in words; undefined when it does not. */
function ownHoldReason(task: TaskRecord, byId: Map<string, TaskRecord>): string | undefined {
  if (task.state === 'feedback') return 'paused by you';
  if (isDeferred(task)) return deferralText(task);
  if (hasOpenQuestion(task)) return 'waiting on your answer to its question';
  const blocker = outsideBlockers(task, byId)[0];
  if (blocker) {
    const row = byId.get(blocker.toString());
    return `waiting on ${shortId(blocker)}${row ? ` ${row.summary || row.title}` : ''}`;
  }
  return undefined;
}

/** The hold on open, unserved `task`, read against the post-replay rows (served picks are `done`). */
function holdOf(
  task: TaskRecord,
  byId: Map<string, TaskRecord>,
  byParent: Map<string, TaskRecord[]>,
  priorities: Map<string, number>,
  memo: Map<string, Hold>,
): Hold {
  const key = task.id.toString();
  const known = memo.get(key);
  if (known) return known;
  const hold = ((): Hold => {
    if (isDeferred(task) || hasOpenQuestion(task))
      return { by: task, via: 'self', why: ownHoldReason(task, byId)! };
    const blocker = openBlockers(task, byId)[0];
    if (blocker) {
      const row = byId.get(blocker.toString());
      if (row) return { by: row, via: 'blocker', why: 'it must finish first' };
      return {
        by: task,
        via: 'self',
        why: `waiting on ${shortId(blocker)}, which the board cannot see`,
      };
    }
    for (let up = byId.get(parentKey(task)); up; up = byId.get(parentKey(up))) {
      const why = ownHoldReason(up, byId);
      if (why) return { by: up, via: 'ancestor', why };
    }
    const children = sortSiblings(byParent.get(key) ?? [], priorities);
    const child = pendingChildren(children)[0];
    if (child) {
      if (child.state !== 'open' || hasOpenQuestion(child)) {
        return {
          by: child,
          via: 'subtask',
          why: hasOpenQuestion(child)
            ? 'waiting on your answer to its question'
            : 'parked, waiting on you',
        };
      }
      const h = holdOf(child, byId, byParent, priorities, memo);
      if (h.via === 'subtask') return h;
      if (h.via === 'self') return { by: child, via: 'subtask', why: h.why };
      return {
        by: child,
        via: 'subtask',
        why: `waiting on ${shortId(h.by.id)} ${h.by.summary || h.by.title}`,
      };
    }
    return { by: task, via: 'self', why: 'the router cannot reach it' };
  })();
  memo.set(key, hold);
  return hold;
}

/**
 * THE ORDER THE ROUTER WILL SERVE THE WHOLE FOREST IN — the Tasks view's order, from the router
 * itself rather than a second sort that drifts from it.
 *
 * Not a walk but a REPLAY: `pickLeaf` is asked again and again over a copy of the forest, each pick
 * marked `done` before the next question. That is the only way to place a dependency-blocked task
 * honestly — it is served right after the pick that finishes its blocker, which no static sort can
 * know — and an umbrella parent lands right after its last child for the same reason. A running row
 * replays as open, so it sits where the router serves it — after its open findings and children,
 * before its parent — and the Tasks view shows it in its tree place among open work. Validating
 * rows count as finished up front: a parent waiting on one is served once it lands.
 *
 * What the replay never picks is held by something only a person or the clock resolves — a
 * question, a defer, or an ancestor carrying one. Those follow in plain walk order, so they still
 * sit with their family. Marks are read once: `subtreePriorities` ignores state, so finishing a
 * row never re-ranks its siblings.
 */
export function foldServeOrder(forest: TaskRecord[], blockers: TaskRecord[]): ServeOrder {
  const copies = new Map<string, TaskRecord>();
  const inForest = new Set(forest.map(t => t.id.toString()));
  for (const t of [...blockers, ...forest]) {
    const running = t.state === 'in_progress' && inForest.has(t.id.toString());
    const finishing = (t.state === 'in_progress' && !running) || t.state === 'validating';
    copies.set(
      t.id.toString(),
      finishing ? { ...t, state: 'done' } : running ? { ...t, state: 'open' } : { ...t },
    );
  }
  const replay = forest.map(t => copies.get(t.id.toString()) as TaskRecord);
  const byParent = groupByParent(replay);
  // From the rows as read: a running parent counts as finished in the replay, yet its finding
  // still outranks other work, exactly as the live router sees it.
  const priorities = servingRanks(groupByParent(forest));

  const order: string[] = [];
  for (let leaf = pickLeaf(byParent, priorities, copies); leaf; ) {
    order.push(leaf.id.toString());
    leaf.state = 'done';
    leaf = pickLeaf(byParent, priorities, copies);
  }
  const served = new Set(order);
  const walk = (task: TaskRecord): void => {
    for (const child of sortSiblings(byParent.get(task.id.toString()) ?? [], priorities))
      walk(child);
    if (!served.has(task.id.toString())) order.push(task.id.toString());
  };
  for (const root of sortSiblings(byParent.get(ROOT_KEY) ?? [], priorities)) walk(root);
  const holds = new Map<string, Hold>();
  const memo = new Map<string, Hold>();
  for (const t of forest) {
    const key = t.id.toString();
    if (t.state === 'open' && !served.has(key)) {
      holds.set(key, holdOf(copies.get(key) as TaskRecord, copies, byParent, priorities, memo));
    }
  }
  return { order, served, ready: foldReadyNow(forest, blockers), holds };
}

/**
 * Precedence as a task EXPERIENCES it: the strongest mark carried by the task itself, by anything
 * below it (`subtreePriorities`), or by any ANCESTOR — a subtask of a prioritized parent is
 * prioritized work even though it was never marked. Note ancestors contribute their own marks
 * only, never their subtree minimum: an unmarked parent must not launder its marked child's rank
 * onto that child's unmarked siblings, which DFS serves strictly after it.
 */
function effectiveRanks(byParent: Map<string, TaskRecord[]>): Map<string, number> {
  const subtree = subtreePriorities(byParent);
  const eff = new Map<string, number>();
  const strongest = (a: number | undefined, b: number | undefined): number | undefined =>
    a === undefined ? b : b === undefined ? a : Math.min(a, b);
  function visit(task: TaskRecord, inherited: number | undefined): void {
    const ancestral = strongest(inherited, task.priority);
    const rank = strongest(ancestral, subtree.get(task.id.toString()));
    if (rank !== undefined) eff.set(task.id.toString(), rank);
    for (const child of byParent.get(task.id.toString()) ?? []) visit(child, ancestral);
  }
  for (const root of byParent.get(ROOT_KEY) ?? []) visit(root, undefined);
  return eff;
}

/**
 * The task that BANS starting `id`, or null when nothing does — the explicit-start half of
 * precedence (`nextLeaf` is the router half; a lower-ranked task must not be reachable by naming
 * it either). The ban is the router's own next pick whenever that pick outranks `id`, which makes
 * two properties fall out for free: it covers open DESCENDANTS of a prioritized task (they
 * inherit its rank), and it can never deadlock the lane — a prioritized subtree that is blocked
 * or question-parked yields no pick, so it bans nothing and unprioritized work stays startable.
 */
export async function outrankingLeaf(
  db: Surreal,
  id: RecordId<'task'>,
): Promise<null | TaskRecord> {
  const tasks = await selectionForest(db);
  const byId = indexById(await withBlockers(db, tasks));
  const byParent = groupByParent(tasks);
  const leaf = pickLeaf(byParent, servingRanks(byParent), byId);
  if (!leaf || leaf.id.toString() === id.toString()) return null;

  const eff = effectiveRanks(byParent);
  const leafRank = eff.get(leaf.id.toString());
  if (leafRank === undefined) return null; // nothing prioritized is startable — plain order rules
  const ownRank = eff.get(id.toString());
  return ownRank !== undefined && ownRank <= leafRank ? null : leaf;
}

/** The two facts the router's WALK knows that a flat per-row scan cannot see. */
export interface SelectionView {
  /** Ids sitting under a pruned ANCESTOR — the subtree `dfsLeaf` skips before it ever looks at
   * the row itself. A task in here is not work: whatever parked or blocked its ancestor must
   * resolve first. */
  unreachable: Set<string>;
  /** For each `unreachable` id, the id of the NEAREST ancestor whose own prune took it out of
   * selection — the task that must resolve before any of it is work. Carried out of the same walk
   * so a page refusing an unreachable task can NAME what to fix instead of only saying no. */
  prunedBy: Map<string, string>;
  /** Effective precedence per id (own mark, subtree minimum, or inherited from an ancestor) — the
   * same map `outrankingLeaf` judges an explicit `start` against. Unmarked ids are absent. */
  ranks: Map<string, number>;
}

/**
 * Both of the above for a whole board in one pass, so a page that ranks rows flat can ask the
 * ROUTER'S OWN questions instead of maintaining a second selection rule. `next` used to do exactly
 * that and drifted: `effectiveState` never looks UP, so a child of a question-parked parent read
 * as dispatchable and was advertised with a `Work it:` line that named work nobody could do
 * (measured live on yskkwb7nva2nhmwyemfy under 5qfis16aiprz7osfa541 — task 4yx44hapzsb9ybmcj4fh).
 *
 * Pass the FULL table: like `effectiveStates`, this reads parent links out of the rows it is given,
 * so a task whose ancestors are missing from `tasks` is unreachable from the roots and reports as
 * neither pruned nor ranked.
 */
export function selectionView(tasks: TaskRecord[]): SelectionView {
  const byParent = groupByParent(tasks);
  const byId = indexById(tasks);
  const unreachable = new Set<string>();
  const prunedBy = new Map<string, string>();
  /** `culprit` = the nearest ancestor ABOVE `task` that prunes, or null when none does. A task is
   * never its own culprit: the row that carries the question/blocker is not unreachable, it is
   * refused on its own terms (`parkedRefusal`, `depends`) with a message that fits it. */
  function visit(task: TaskRecord, culprit: null | string): void {
    const key = task.id.toString();
    if (culprit !== null) {
      unreachable.add(key);
      prunedBy.set(key, culprit);
    }
    // Nearest wins: a pruning task replaces whatever pruned IT for everything below.
    const below = prunesSubtree(task, byId) ? key : culprit;
    for (const child of byParent.get(key) ?? []) visit(child, below);
  }
  for (const root of byParent.get(ROOT_KEY) ?? []) visit(root, null);
  return { prunedBy, ranks: effectiveRanks(byParent), unreachable };
}

/** `tasks` plus every row on their `parent` chains, read level by level: one query per DEPTH of
 * the deepest chain (a handful), never one per row and never the table. The rows come back
 * `OMIT embedding` like every other structural read — nothing here looks at the vector. */
async function withAncestors(db: Surreal, tasks: TaskRecord[]): Promise<TaskRecord[]> {
  const byKey = indexById(tasks);
  let frontier = tasks;
  for (;;) {
    const wanted = new Map<string, RecordId<'task'>>();
    for (const task of frontier) {
      const parent = task.parent;
      // Already held is already answered — and it is also what terminates a `parent` CYCLE: a row
      // is fetched at most once, so a loop runs out of new ids instead of running forever.
      if (parent && !byKey.has(parent.toString())) wanted.set(parent.toString(), parent);
    }
    if (wanted.size === 0) break;
    // `FROM $ids` — the primary key, the same read `selectionForest` does one level at a time.
    // A `parent` pointing at a deleted row simply returns nothing, which is the right treatment:
    // `groupByParent` then ADOPTS the child as a root (`oly9s1t6x52wl16mcgpb`).
    const [rows] = await db.query<[TaskRecord[]]>('SELECT * OMIT embedding FROM $ids', {
      ids: [...wanted.values()],
    });
    frontier = rows ?? [];
    if (frontier.length === 0) break;
    for (const row of frontier) byKey.set(row.id.toString(), row);
  }
  return [...byKey.values()];
}

/** `selectionView` over a BOUNDED set of rows, plus the rows it was derived over. */
export interface ScopedSelectionView extends SelectionView {
  /** The given rows, their ancestor chains, the marked rows that donate precedence, and the
   * blockers all of those point at — keyed by `id.toString()`. A caller that NAMES a culprit or
   * a blocker resolves it here instead of re-reading the table. */
  byId: Map<string, TaskRecord>;
}

/**
 * `selectionView` for the rows a page actually prints — the same answers, without reading the
 * table. It is the SAME derivation, not a second copy of the rule: this only assembles the
 * bounded set of rows on which `selectionView` is provably answer-identical for `tasks`, then
 * calls it.
 *
 * Three closures, each bounded by the data rather than the table:
 * - the ANCESTOR chains of `tasks` (`withAncestors`) — `unreachable`/`prunedBy` are entirely an
 *   upward question, and `groupByParent` adopts a row whose parent is absent as a root, so a
 *   chain that is complete up to the root walks exactly as it does over the full table;
 * - every MARKED row and ITS chain (`listPrioritized`) — `ranks` is the only downward-looking
 *   field, and precedence can only ever originate at a row carrying `priority`, so the marked
 *   rows plus their chains carry every subtree minimum and every inherited rank that applies to
 *   anything in `tasks`;
 * - the BLOCKERS those rows point at (`withBlockers`) — without them `openBlockers` reads a
 *   finished blocker as unfinished and the prune fires on a wait that landed.
 *
 * Extra rows can only make the scope closer to the full table, never further: every field here is
 * derived from links the rows carry, so a row that is present is one the full-table pass saw too.
 */
export async function selectionViewFor(
  db: Surreal,
  tasks: TaskRecord[],
): Promise<ScopedSelectionView> {
  const marked = await listPrioritized(db);
  const scope = await withAncestors(db, [...indexById([...tasks, ...marked]).values()]);
  const rows = await withBlockers(db, scope);
  return { ...selectionView(rows), byId: indexById(rows) };
}

/** Why the router served a particular task — the answer to "why did you pick THIS one?", in the
 * only two currencies selection actually spends: rank, and unmet dependencies. */
export interface PickExplanation {
  /** Effective precedence of the pick, or undefined when no mark applies to it. */
  rank?: number;
  /** Where that precedence comes from. `ancestor`/`subtree` name the task carrying the mark. */
  source: 'ancestor' | 'none' | 'own' | 'subtree';
  /** The task carrying the mark, when it is not the pick itself. */
  markedBy?: TaskRecord;
  /** Open tasks this pick is served ahead of (unmarked ones, and marked ones ranked behind it). */
  aheadOf: number;
  /** Open tasks the router passed over because they are waiting on unfinished work — effective
   * state `blocked`, so this counts a parent waiting on its own subtasks as well as a task held by
   * a `blocked_by` edge. Counting only the edges is what printed "0 waiting on unfinished work" on
   * a board whose open tasks were mostly parents with open children. */
  waiting: number;
  /** Open tasks the router passed over because they carry an unanswered question. */
  parked: number;
}

/**
 * Explain a pick. Every number here is tallied in JS over one full scan — deliberately NOT with
 * SurrealDB's `count()`, which without `GROUP ALL` returns one row per match and caps a tally read
 * from row 0 at 1. That trap bites hardest on exactly this shape of question.
 */
export async function explainPick(
  db: Surreal,
  id: RecordId<'task'>,
): Promise<null | PickExplanation> {
  const tasks = await listNonArchived(db);
  const key = id.toString();
  const pick = tasks.find(t => t.id.toString() === key);
  if (!pick) return null;

  const byParent = groupByParent(tasks);
  const eff = effectiveRanks(byParent);
  const rank = eff.get(key);

  let source: PickExplanation['source'] = 'none';
  let markedBy: TaskRecord | undefined;
  if (rank !== undefined) {
    if (pick.priority === rank) source = 'own';
    else {
      // An ancestor's own mark takes the credit; failing that the mark sits below, in the subtree.
      const byId = new Map(tasks.map(t => [t.id.toString(), t] as const));
      let cursor = pick.parent ? byId.get(pick.parent.toString()) : undefined;
      while (cursor) {
        if (cursor.priority === rank) {
          source = 'ancestor';
          markedBy = cursor;
          break;
        }
        cursor = cursor.parent ? byId.get(cursor.parent.toString()) : undefined;
      }
      if (source === 'none') {
        source = 'subtree';
        markedBy = tasks.find(t => t.priority === rank && t.id.toString() !== key);
      }
    }
  }

  // The candidate pool is EFFECTIVE, never `t.state === 'open'`: now that a question-parked task
  // really stores `state: 'questions'`, a raw open filter drops every parked row before the
  // `parked` tally below can count it — the line would read "0 parked on a question" on a board
  // holding several. `blocked` is derived (stored as 'open'), so this keeps the same rows that
  // filter used to admit, plus the parked ones it silently lost.
  const states = effectiveStates(tasks);
  const others = tasks.filter(t => {
    if (t.id.toString() === key) return false;
    const effective = states.get(t.id.toString());
    return effective === 'open' || effective === 'blocked' || effective === 'questions';
  });
  const aheadOf = others.filter(t => {
    const other = eff.get(t.id.toString());
    if (rank === undefined) return false;
    return other === undefined || other > rank;
  }).length;

  return {
    rank,
    source,
    markedBy,
    aheadOf,
    waiting: others.filter(t => states.get(t.id.toString()) === 'blocked').length,
    parked: others.filter(t => states.get(t.id.toString()) === 'questions').length,
  };
}

/**
 * The transitive dependency chain of `id` — every task it is waiting on, and everything THOSE are
 * waiting on, breadth-first over `blocked_by`. This is the "this depends on that, and that on
 * something else" the graph is for: the router already prunes a waiting subtree, and this is what
 * lets it SAY what the wait is. Cycle-safe by visited set (the write path refuses cycles anyway).
 */
export async function dependencyChain(db: Surreal, id: RecordId<'task'>): Promise<TaskRecord[]> {
  // Breadth-first over the edges that EXIST, one level per round-trip, instead of loading the whole
  // table to follow a handful of them. `FROM $ids` is the primary-key lookup (`WHERE id IN $ids` is
  // not — it degrades to a scan); an id with no row simply does not come back, which is the same
  // silent skip the old `if (!task) continue` performed against the in-memory map.
  const start = await getTask(db, id);
  const seen = new Set<string>([id.toString()]);
  const out: TaskRecord[] = [];
  let frontier = start?.blocked_by ?? [];

  while (frontier.length > 0) {
    const fresh: RecordId<'task'>[] = [];
    for (const ref of frontier) {
      const key = ref.toString();
      if (seen.has(key)) continue;
      seen.add(key);
      fresh.push(ref);
    }
    if (fresh.length === 0) break;

    const [rows] = await db.query<[TaskRecord[]]>('SELECT * OMIT embedding FROM $ids', {
      ids: fresh,
    });
    const found = rows ?? [];
    out.push(...found);
    frontier = found.flatMap(t => t.blocked_by ?? []);
  }
  return out;
}

/**
 * Post-order DFS restricted to `id`'s subtree (excluding `id` itself) — mirrors `nextLeaf`'s
 * `dfsLeaf` selection rule (open, no open/in_progress children, blocked subtrees pruned) but
 * scoped under a single parent instead of walking every root. It answers "the next open leaf"
 * under a specific task, not the whole tree's next actionable item — what a completion refusal or
 * a prep-work redirect needs to name the leaf to go do. NO production caller today: the `complete`
 * page states its own open-subitems refusal from `pendingChildren`, and the `answer` page redirects
 * without naming a leaf, so nothing calls in here.
 *
 * ADJUDICATED (y7zj3nj9lsk3yk7ea6mk): DEAD CODE, kept. Both operations that would want it already
 * say MORE than it can: `complete`'s unfinished-subtask refusal (step.ts) names every unfinished
 * child with its id, state and title, and `start` on a parent prints the whole `Subtasks:` list —
 * neither wants a single leaf. The global pick is `nextLeaf`'s job and stays there. Kept because
 * its one test is the only place `dfsLeaf`'s precedence rule is exercised scoped to a single
 * subtree rather than over the whole table, the same "executable statement of a rule" reason
 * `compactList` is kept for.
 */
export async function firstOpenLeafUnder(
  db: Surreal,
  id: RecordId<'task'>,
): Promise<null | TaskRecord> {
  const tasks = await selectionForest(db);
  const byId = indexById(await withBlockers(db, tasks));
  const byParent = groupByParent(tasks);
  const priorities = servingRanks(byParent);
  const children = sortSiblings(byParent.get(id.toString()) ?? [], priorities);
  for (const child of children) {
    const leaf = dfsLeaf(child, byParent, priorities, byId);
    if (leaf) return leaf;
  }
  return null;
}

/** Every unanswered embedded question, with the task it's parked on and its 0-based index within
 * that task's `questions` array — `guide report`'s "Unanswered questions" pool, and the exit
 * sequence's ask-batch source. Sorted OLDEST FIRST by `asked_at` (task id, then index, as the
 * tiebreak — also the whole key for legacy questions with no stamp, which all sort ahead), so a
 * newly parked question APPENDS to every surface rendering this list instead of reshuffling it.
 * Compared via `msOf`, never `<` on the raw DateTime (the trimmed-millisecond string-compare
 * trap).
 *
 * `index` is for ORDERING ONLY and must never be printed as a selector: this list is filtered to
 * the unanswered, so its positions are not the positions of `task.questions`. Readers quote
 * `question.id` back (see `TaskQuestion.id`). */
export interface OpenQuestion {
  task: TaskRecord;
  index: number;
  question: TaskQuestion;
}
export async function listOpenQuestions(db: Surreal): Promise<OpenQuestion[]> {
  // THE DATABASE ALREADY KNOWS WHICH TASKS HAVE AN OPEN QUESTION — that is what `state` is.
  // `task_questions_state` (schema.ts) fires on every write and sets/clears `'questions'` off
  // exactly `!$q.answer AND !$q.settled`, the same predicate `isUnresolved` below applies, and the
  // startup repair sweep re-derives it for rows no write has touched since. So the pool is an
  // indexed single-value lookup on `task_state`, not a scan.
  //
  // It used to be `WHERE array::len(questions ?? []) > 0`: a table scan matching every task that
  // has EVER been asked anything (166 of 3,503 rows, 46 ms), whose answered and settled questions
  // JS then dropped on the floor. The state lookup reads the 9 rows that actually have one, in
  // 4 ms. Verified equivalent on the live store in both directions — rows carrying an unresolved
  // question, grouped by state, are 9 rows all in 'questions'; rows in 'questions' carrying none
  // are 0.
  //
  // The one row this cannot reach is a DONE or ARCHIVED task still holding an unanswered question,
  // because the event and the sweep both exclude those three states by design ("a done/archived
  // row stays closed whatever it still carries" — schema.ts). That is the intended reading of the
  // pool, not a gap in it: a closed task's parked question is not open work. Zero such rows exist.
  const [rows] = await db.query<[TaskRecord[]]>(OPEN_QUESTIONS_QUERY);
  return foldOpenQuestions(rows ?? []);
}

/** The JS half of `listOpenQuestions`, over rows somebody else read (see `foldCounts` for why). */
export function foldOpenQuestions(rows: TaskRecord[]): OpenQuestion[] {
  const out: OpenQuestion[] = [];
  for (const task of rows ?? []) {
    (task.questions ?? []).forEach((question, index) => {
      if (isUnresolved(question)) out.push({ task, index, question });
    });
  }
  const askedMs = (q: TaskQuestion): number => (q.asked_at ? msOf(q.asked_at) : 0);
  return out.sort(
    (a, b) =>
      askedMs(a.question) - askedMs(b.question) ||
      a.task.id.toString().localeCompare(b.task.id.toString()) ||
      a.index - b.index,
  );
}

/**
 * The owning task of a question addressed BY ID ALONE — the reverse of every other question path,
 * which requires the caller to already know the task.
 *
 * A question id is the only stable handle a question has (`TaskQuestion.id`), and it is what every
 * surface prints and what a user or an orchestrator quotes back. But the questions themselves are
 * EMBEDDED on their task, so until this existed a holder of just an id had no route to the task it
 * is parked on: `loadQuestion` and all five `question` verbs take a task id first, and the only
 * tracker-wide read was a raw HTTP /sql query against the daemon.
 *
 * Scans `QUESTIONED_TASKS_QUERY` (every task carrying a question in ANY state), not the
 * `state = 'questions'` index `listOpenQuestions` uses — an ANSWERED question's task no longer sits
 * in that state, and looking up a resolved question's owner to read the answer back is exactly as
 * legitimate as looking up an open one. Measured cost of the wider pool on the live store
 * 2026-09-17: 163 of ~3,500 rows in ~50 ms.
 *
 * Returns null for an id nothing carries. Ids are minted random (`newQuestionId`), so a collision
 * across two tasks is possible in principle; the first match in task-id order wins, deterministically.
 */
export async function findQuestionById(
  db: Surreal,
  questionId: string,
): Promise<null | OpenQuestion> {
  const [rows] = await db.query<[TaskRecord[]]>(QUESTIONED_TASKS_QUERY);
  return foldQuestionById(rows ?? [], questionId);
}

/** The JS half of `findQuestionById`, over rows somebody else read (see `foldCounts` for why). */
export function foldQuestionById(rows: TaskRecord[], questionId: string): null | OpenQuestion {
  const wanted = questionId.trim();
  if (wanted === '') return null;
  const hits: OpenQuestion[] = [];
  for (const task of rows ?? []) {
    (task.questions ?? []).forEach((question, index) => {
      if (question.id === wanted) hits.push({ task, index, question });
    });
  }
  hits.sort(
    (a, b) => a.task.id.toString().localeCompare(b.task.id.toString()) || a.index - b.index,
  );
  return hits[0] ?? null;
}

/**
 * A question whose resolution is waiting to be READ — the mirror of `OpenQuestion`, for the other
 * end of a question's life. `question.answer` (the user's words) or `question.settled` (what
 * recorded evidence determined) is what the reader is here for; both may be present on a row only
 * if a later answer overrode a settlement, and a renderer should show whichever it has.
 */
export interface AnsweredQuestion {
  task: TaskRecord;
  index: number;
  question: TaskQuestion;
}

/** When a question was resolved, in ms — the answer's stamp if the user answered, else the
 * settlement's. Zero for rows resolved before either stamp existed, which sorts them oldest. */
function resolvedMs(q: TaskQuestion): number {
  if (q.answered_at) return msOf(q.answered_at);
  if (q.settled_at) return msOf(q.settled_at);
  return 0;
}

/**
 * Every RESOLVED question the user has not acknowledged yet — the answered list the Progress
 * Harness board renders, and exactly what an acknowledgement removes from it.
 *
 * NEWEST FIRST, unlike `listOpenQuestions`. An open question is a queue the user works from the
 * front of, so it reads oldest-first; this is a feed of things that just happened, and the answer
 * they care about is the last one recorded.
 *
 * NOT a `state = 'questions'` lookup. That index only finds tasks holding an UNRESOLVED question,
 * and a resolved one by definition no longer holds its task — the rows wanted here are in every
 * state including `done` and `archived`, so this has to scan the tasks that carry questions at
 * all. Measured on the live store 2026-09-17: 163 of ~3,500 rows match `array::len(questions) > 0`
 * in ~50 ms, carrying 254 resolved questions between them.
 *
 * `limit` is the board's flood guard and is the reason this returns a count as well as a page: the
 * 254 already on disk were all resolved before this field existed, so without a cap the first
 * render of the answered list would be a wall the user has to acknowledge their way out of. The
 * caller renders `page` and says how many more are behind it. A limit of 0 or less means "all".
 */
export async function listAnsweredUnacknowledgedQuestions(
  db: Surreal,
  limit = 0,
): Promise<{ page: AnsweredQuestion[]; total: number }> {
  const [rows] = await db.query<[TaskRecord[]]>(QUESTIONED_TASKS_QUERY);
  return foldAnsweredUnacknowledged(rows ?? [], limit);
}

/** The JS half of `listAnsweredUnacknowledgedQuestions` (see `foldCounts` for why). */
export function foldAnsweredUnacknowledged(
  rows: TaskRecord[],
  limit = 0,
): { page: AnsweredQuestion[]; total: number } {
  const out: AnsweredQuestion[] = [];
  for (const task of rows ?? []) {
    (task.questions ?? []).forEach((question, index) => {
      if (isUnresolved(question)) return;
      if (question.acknowledged_at !== undefined) return;
      out.push({ task, index, question });
    });
  }
  out.sort(
    (a, b) =>
      resolvedMs(b.question) - resolvedMs(a.question) ||
      a.task.id.toString().localeCompare(b.task.id.toString()) ||
      a.index - b.index,
  );
  return { page: limit > 0 ? out.slice(0, limit) : out, total: out.length };
}

/**
 * Every question the USER answered — their own words recorded, retracted or not — newest answer
 * first. The Questions tab's history list (user, 2026-10-05: _"questions section should have my
 * answered questions in desc datetime order"_). A question settled on evidence alone carries no
 * words of theirs, so it is not here; acknowledgement does not filter either, the board has no
 * acknowledge control left.
 */
export function foldAnsweredByUser(rows: TaskRecord[]): AnsweredQuestion[] {
  const out: AnsweredQuestion[] = [];
  for (const task of rows) {
    (task.questions ?? []).forEach((question, index) => {
      if (question.answer !== undefined) out.push({ task, index, question });
    });
  }
  const answeredMs = (q: TaskQuestion): number => (q.answered_at ? msOf(q.answered_at) : 0);
  return out.sort(
    (a, b) =>
      answeredMs(b.question) - answeredMs(a.question) ||
      a.task.id.toString().localeCompare(b.task.id.toString()) ||
      a.index - b.index,
  );
}

/**
 * Everything the user has already acknowledged — off the board, still readable. THE read-back
 * route that makes acknowledging visibly not a delete (the same role `listAcknowledgedNotes` plays
 * for the other direction), so nothing has to be taken on trust.
 */
export async function listAcknowledgedQuestions(db: Surreal): Promise<AnsweredQuestion[]> {
  const [rows] = await db.query<[TaskRecord[]]>(
    'SELECT * OMIT embedding FROM task WHERE array::len(questions ?? []) > 0',
  );
  const out: AnsweredQuestion[] = [];
  for (const task of rows ?? []) {
    (task.questions ?? []).forEach((question, index) => {
      if (question.acknowledged_at !== undefined) out.push({ task, index, question });
    });
  }
  return out.sort(
    (a, b) =>
      msOf(a.question.acknowledged_at!) - msOf(b.question.acknowledged_at!) ||
      a.task.id.toString().localeCompare(b.task.id.toString()) ||
      a.index - b.index,
  );
}

/**
 * The USER acknowledges a resolved question: "I have read the answer, take it off my board."
 *
 * Refuses an UNRESOLVED question (there is nothing to have read yet) and a second acknowledgement,
 * the same never-silently-overwrite rule `settleQuestion`, `answerNote` and `acknowledgeNote`
 * apply. Writes `acknowledged_at` and NOTHING else: the ask, the answer, the settlement and every
 * timestamp stay exactly as they were, and `listAcknowledgedQuestions` reads them back. It also
 * cannot change whether the question holds its task — `isUnresolved` does not look at this field.
 */
export async function acknowledgeQuestion(
  db: Surreal,
  id: RecordId<'task'>,
  questionId: string,
): Promise<TaskQuestion> {
  const { index, question, questions } = await loadQuestion(
    db,
    id,
    questionId,
    'acknowledgeQuestion',
  );
  if (isUnresolved(question)) {
    throw new Error(
      `acknowledgeQuestion: question ${questionId} on task ${id.toString()} is not answered or settled yet — there is nothing to acknowledge`,
    );
  }
  if (question.acknowledged_at !== undefined) {
    throw new Error(
      `acknowledgeQuestion: question ${questionId} on task ${id.toString()} is already acknowledged`,
    );
  }
  const updated = [...questions];
  updated[index] = { ...question, acknowledged_at: new DateTime() };
  await db.query('UPDATE $id SET questions = $questions', { id, questions: updated });
  return updated[index];
}

/** The current in-progress task, if any (there should be at most one active task at a time). */
export async function activeTask(db: Surreal): Promise<null | TaskRecord> {
  const [rows] = await db.query<[TaskRecord[]]>(IN_PROGRESS_QUERY);
  return pickActiveTask(rows ?? []);
}

/**
 * `tasks` without the ones still waiting on an unfinished `blocked_by` — the dependency half of the
 * prune `nextLeaf` applies, for the pool that walk never looks at: the `in_progress` rows a lane
 * RESUMES. Left out, a task claimed and then made to wait was resumed into the same wait over and
 * over (5y177wy0vk6un9dl8dh1, 2026-10-01: 59 dispatches on 7 open dependencies).
 *
 * A task with a pending child (`pendingChildren`, the `complete` gate) is left out for the same
 * reason: its child is served first, and resumed before it the worker can only find completion
 * refused and exit (rwfykwav9pat3r0cbp6l, 2026-10-16). `nextLeaf` still walks into its children.
 */
export async function withoutBlocked(db: Surreal, tasks: TaskRecord[]): Promise<TaskRecord[]> {
  if (tasks.length === 0) return tasks;
  const [children] = await db.query<[TaskRecord[]]>(
    'SELECT * OMIT embedding FROM task WHERE parent IN $ids',
    { ids: tasks.map(t => t.id) },
  );
  const waiting = new Set(pendingChildren(children ?? []).map(parentKey));
  const free = tasks.filter(t => !waiting.has(t.id.toString()));
  if (!free.some(t => (t.blocked_by ?? []).length > 0)) return free;
  const byId = indexById(await withBlockers(db, free));
  return free.filter(t => !isBlocked(t, byId));
}

/** `activeTask` as the router RESUMES it: an in-progress task still waiting on its dependencies is
 * not work, whatever its state says. */
export async function resumableTask(db: Surreal): Promise<null | TaskRecord> {
  const [rows] = await db.query<[TaskRecord[]]>(IN_PROGRESS_QUERY);
  return pickActiveTask(await withoutBlocked(db, rows ?? []));
}

/** The JS half of `activeTask`, over rows somebody else read (see `foldCounts` for why). */
export function pickActiveTask(inProgress: TaskRecord[]): null | TaskRecord {
  if (inProgress.length === 0) return null;
  // Decomposing a task (the `split` page) can leave the umbrella parent `in_progress` alongside a
  // child leaf also `in_progress` — the leaf being actively worked is always the right target,
  // never the ancestor, however many levels deep.
  const parentIds = new Set(inProgress.filter(t => t.parent).map(t => t.parent!.toString()));
  return inProgress.find(t => !parentIds.has(t.id.toString())) ?? inProgress[0];
}

/**
 * Stamp the one-shot "this changed while you were working it" notice — the LAST-RESORT channel for
 * parallel triage (see `TaskRecord.change_notice`). Only worth stamping on a task somebody is
 * executing right now; a change to an open task is simply read when it is started.
 * Notices accumulate: two changes before the agent looks are two lines, none lost.
 */
export async function stampChangeNotice(
  db: Surreal,
  id: RecordId<'task'>,
  notice: string,
): Promise<void> {
  await db.query(
    // A line already pending is not appended again: one message linked AC by AC used to show
    // its identical line once per AC.
    `UPDATE $id SET change_notice = IF string::contains(change_notice ?? "", $notice) { change_notice }
       ELSE { string::join("\n", change_notice ?? "", $notice) }`,
    {
      id,
      notice,
    },
  );
}

/**
 * Read the pending notice AND clear it in the same call, so it reaches exactly one page: whichever
 * one the agent hits first. Returns '' when there is nothing pending.
 */
export async function takeChangeNotice(db: Surreal, id: RecordId<'task'>): Promise<string> {
  const [rows] = await db.query<[{ change_notice?: string }[]]>(
    'UPDATE $id SET change_notice = NONE RETURN BEFORE',
    { id },
  );
  return (rows?.[0]?.change_notice ?? '').trim();
}

/**
 * Tasks a worker has finished and nobody has checked yet, OLDEST HAND-OFF FIRST.
 *
 * THIS is what makes validation survive a restart. The validate lane used to know its backlog only
 * as an in-memory queue (persisted into extension storage), because a completed task was already
 * `done` and no query could tell a checked one from an unchecked one. Anything queued when a window
 * reloaded was therefore lost, and the task stayed `done` — unvalidated, and unfindable. With the
 * state on the row, the backlog IS a query: whatever is in `validating` is owed a check, whoever
 * asks, whenever they ask.
 *
 * `updated_at` orders it, so validation follows completion order — the receipt a user reads next is
 * for the work they just watched finish.
 */
export async function listTasksAwaitingValidation(db: Surreal): Promise<TaskRecord[]> {
  const [rows] = await db.query<[TaskRecord[]]>(
    "SELECT * OMIT embedding FROM task WHERE state = 'validating' ORDER BY updated_at, id",
  );
  return rows ?? [];
}

/** All tasks currently in `in_progress` state (enforcement: only 1 should exist at a time). */
export async function allInProgressTasks(db: Surreal): Promise<TaskRecord[]> {
  const [rows] = await db.query<[TaskRecord[]]>(
    "SELECT * OMIT embedding FROM task WHERE state = 'in_progress' ORDER BY created_at, id",
  );
  return rows ?? [];
}

/**
 * How long ago the MOST RECENT in-progress run was started, in whole seconds — `null` when no task
 * is in progress (or an in-progress row carries no stamp, which only a raw state write can leave).
 *
 * THE RACE THIS EXISTS FOR (task joe15rx2fm9kpbua2fu5, the user's own report: several workers were
 * dispatched onto the same in-progress task within moments of each other and each ran its own copy
 * of the same repro, leaving orphaned processes nobody reaped). The dispatch engine already refuses
 * to spawn into a HELD lane, but it releases one it can prove ABANDONED — a liveness probe that
 * looked and found no task-lane agent (`abandonedLanes` in the engine's delegate). A worker that has
 * just rendered the start page is exactly that shape for a moment: the task is already `in_progress`
 * because the page wrote it, while the worker's `.guide/agent-live-*` sentinel is not on disk yet.
 * The probe therefore reports an empty lane, the checkout reads as orphaned, and the parent spawns a
 * SECOND worker onto the task the first one is mid-way through.
 *
 * The age is what tells those two apart, and the tracker has always recorded it: `started_at` is
 * stamped `time::now()` on entry to `in_progress` and cleared on every exit (`setTaskState`), so it
 * is the start of the CURRENT run and nothing else. Computed inside the database rather than by
 * comparing a returned timestamp in JS — `started_at` comes back as a SurrealDB `DateTime`, which
 * has no `getTime` and mis-orders under `<` (it coerces to a trimmed-ms ISO string), and the
 * database's clock is the one both lanes are stamped against.
 *
 * MOST RECENT, not oldest: the question is "did a start happen just now", so a long-running task
 * must never mask a fresh one. Only one task should be in progress at a time anyway; the ordering
 * makes the answer right when that invariant is momentarily broken, which is the very case here.
 */
export async function activeRunAgeSeconds(db: Surreal): Promise<null | number> {
  // `started_at` is SELECTED and not merely ordered by, which is not cosmetic: `SELECT VALUE <expr>
  // ... ORDER BY started_at` is accepted by the 3.0.0 daemon guide-cli spawns and REJECTED by the
  // in-process engine the harness and these tests run on ("Missing order idiom `started_at` in
  // statement selection"), so the terse form passes a live probe and fails everywhere else.
  const [rows] = await db.query<[{ age: number }[]]>(
    'SELECT started_at, duration::secs(time::now() - started_at) AS age FROM task ' +
      "WHERE state = 'in_progress' AND started_at != NONE ORDER BY started_at DESC LIMIT 1",
  );
  const age = rows?.[0]?.age;
  return typeof age === 'number' ? age : null;
}

export interface TaskCounts {
  open: number;
  active: number;
  blocked: number;
  questions: number;
  feedback: number;
  done: number;
  archived: number;
  /** Tasks a worker has finished that are waiting on a validator, or being validated right now.
   * Counted apart from `open`/`active` because nobody is building them and nobody should serve
   * them as work — but they are NOT finished either, and folding them into `done` is exactly the
   * lie the `validating` state was added to stop telling. */
  validating: number;
  /** Every task that is neither `done` nor `archived` — the honest size of the pool, counted
   * straight off the state and independent of every bucket below it. This is the number the
   * SurrealQL `SELECT count() FROM task WHERE state NOT IN ['archived','done'] GROUP ALL`
   * returns, and it exists because `open` is far smaller and was being read as if it were this. */
  remaining: number;
  /** Non-terminal, unblocked tasks excluded from every other task bucket because they carry an
   * unanswered embedded question. Previously these fell into NO bucket at all: they were visible
   * only through the `questions` tally, which counts QUESTIONS, not tasks. */
  parked: number;
}

/** One bucket per EFFECTIVE state — total, not `Partial`, so adding a state is a type error here
 * rather than a task that silently lands in no bucket at all. (Runtime data can still hold a state
 * outside the union; `counts` guards that case explicitly.) */
const EFFECTIVE_COUNT_KEY: Record<EffectiveTaskState, keyof TaskCounts> = {
  open: 'open',
  in_progress: 'active',
  feedback: 'feedback',
  blocked: 'blocked',
  questions: 'parked',
  validating: 'validating',
  done: 'done',
  archived: 'archived',
};

/**
 * Every task bucket is keyed off its EFFECTIVE state (`effectiveState`), never the raw `state`
 * column: `blocked` therefore counts a non-empty `blocked_by` AND a parent whose children are
 * unfinished ("parent tasks are blocked by children, always"), which is what the raw column
 * cannot say. Before this, a parent with open children was tallied as `open` — dispatchable — so
 * the surface printed `blocked: 0` next to a non-zero `questions`/`parked` on a board full of
 * parents waiting on their subtasks, and the dispatch gate could not tell blocked work from
 * actionable work. `questions` = the total number of unresolved embedded questions; every task
 * carrying one is "parked" and is NOT counted as `open`/`active` — a question-parked task is not
 * workable until the USER answers it, or a worker settles it on named evidence (the stop gate
 * forces the ask for whatever is still genuinely theirs), so it must never keep the session
 * "actionable".
 *
 * `questions` is tallied over EVERY task, blocked included, because it gates the two doors that
 * render `listOpenQuestions()` (step's all-clear ask batch and `guide report`). Skipping blocked
 * tasks here undercounted the pool, and orphaned it outright when every question-carrying task
 * happened to be blocked. The task-bucket counters below keep their either/or split.
 *
 * That either/or split is what made the line dishonest: `open` is "dispatchable right now", but
 * it was the only task total on the surface, so `open: 2` was read as "2 tasks left" while 35
 * rows were not done. `remaining` is that true pool size, tallied straight off the state and
 * NOT derived from the buckets, and `parked` gives the question-held tasks a bucket of their own
 * instead of leaving them representable only as a count of questions. `open` still means exactly
 * "dispatchable right now" — the meaning every dispatch gate (`guide next`/`status` exit codes,
 * `orchestrationState`, `probeChildCounts`, the plugin's lane stop gates) branches on; deriving it
 * is what finally makes it TRUE, since a parent with unfinished children was never dispatchable
 * (`nextLeaf` has always refused to serve one) yet was counted here as if it were.
 */
export async function counts(db: Surreal): Promise<TaskCounts> {
  // ---- The flat tallies: ONE aggregate pass, five rows on the wire ----------------------------
  // `done`, `archived`, `remaining` and `questions` are counts over the WHOLE table, and a count is
  // the one thing that must never be computed by shipping the rows. This used to `SELECT *` all
  // 3,503 tasks and add them up in JS; the `GROUP BY state` below visits the same rows inside the
  // database and returns one row per state.
  //
  // `questions` rides along in the SAME pass rather than a second query, since it is tallied over
  // EVERY task (see the docblock — blocked and terminal included) and would otherwise re-walk the
  // table. `questions[WHERE !answer AND !settled]` is `isUnresolved` in SurrealQL, character for
  // character what the `task_questions_state` event evaluates, so the tally and the stored state
  // cannot disagree. The `?? []` is NOT optional: against a legacy row whose `questions` was never
  // written, the unguarded form does not error — it silently returns 1798 instead of 9 (measured).
  const [tallyRows] = await db.query<[TaskTallyRow[]]>(TALLY_QUERY);
  const [liveRows] = await db.query<[TaskRecord[]]>(LIVE_TASKS_QUERY);
  return foldCounts(tallyRows ?? [], liveRows ?? [], await withBlockers(db, liveRows ?? []));
}

/** The one aggregate row per state `TALLY_QUERY` returns. */
export interface TaskTallyRow {
  n: number;
  q: number;
  state: TaskState;
}

/**
 * The JS half of `counts`, over rows somebody else read — so a caller that needs the tallies to
 * agree with the rest of a board rendered from ONE transaction can read them in that transaction
 * and fold them here, instead of asking again at a later instant.
 *
 * `blockers` is `liveRows` plus whatever `blocked_by` points at outside it; rows appearing in both
 * are harmless (the index keys by id).
 */
export function foldCounts(
  tally: TaskTallyRow[],
  liveRows: TaskRecord[],
  blockers: TaskRecord[],
): TaskCounts {
  const result: TaskCounts = {
    open: 0,
    active: 0,
    blocked: 0,
    questions: 0,
    feedback: 0,
    done: 0,
    archived: 0,
    validating: 0,
    remaining: 0,
    parked: 0,
  };
  for (const row of tally) {
    result.questions += row.q;
    if (row.state === 'done') result.done = row.n;
    else if (row.state === 'archived') result.archived = row.n;
    else result.remaining += row.n;
  }

  // ---- The derived buckets: only the rows a derivation can actually change ---------------------
  // `open`/`active`/`feedback`/`blocked`/`parked` key off `effectiveState`, which for a terminal
  // task returns its stored state and reads NOTHING else — no children, no blockers. So the 3,439
  // done and archived rows cannot land in these buckets and never needed to be read.
  //
  // The live rows alone are not quite enough, for one reason: `openBlockers` treats a blocker
  // MISSING from its map as unfinished, so a live task blocked by a `done` task would read as
  // `blocked`. The `blockers` rows close exactly that gap — the referenced blockers, fetched by
  // key (`withBlockers`, or the caller's own transaction). Nothing else is missing — `pendingChildren` only ever keeps children in `open`,
  // `in_progress`, `feedback` or carrying a question, every one of which is a LIVE state, so a
  // terminal child can never gate a parent and a live parent's gating children are all present.
  // ONE ROW PER TASK. A stale `task_state` index entry makes `LIVE_TASKS_QUERY` emit the same task
  // once per leftover state (`dedupeById` explains the mechanism), and every one of those copies
  // used to be counted: measured 2026-09-18 on the live store, 39 "Ready to work" over 37 live
  // tasks. The tally half is a GROUP BY and cannot double-count; only this fold could.
  const rows = dedupeById(liveRows);
  const states = effectiveStates([...rows, ...blockers]);
  // `effectiveState` never looks UP, so an open child of a question-parked, blocked or deferred
  // ancestor read as `open` — "Ready to work" on the Flow tab — while the router prunes it and the
  // task lane sat idle beside it (task ernq3rsptyxo1nlvhapq). Such a row — and one deferred
  // itself, which the router skips too — is waiting, so it is `blocked`. Every pruning ancestor is
  // live, hence already among `rows`. `foldReadyNow` IS the lane's own walk, so any open row it
  // does not take is waiting.
  const ready = foldReadyNow(rows, blockers);
  for (const task of rows) {
    const id = task.id.toString();
    const derived = states.get(id);
    const waiting = !ready.has(id);
    // The validate lane takes EVERY `validating` row (`listTasksAwaitingValidation`), children or
    // blockers regardless, so that is the bucket it sits in (msg:ighayr2oojd3jzm05h3w).
    const effective =
      task.state === 'validating'
        ? 'validating'
        : derived === 'open' && waiting
          ? 'blocked'
          : derived;
    // Guarded, not indexed blindly: an unguarded lookup buckets any row outside `TaskState` under
    // the literal key `undefined`, which then reaches the `--json` surface as `"undefined": null`
    // (NaN). An unknown state stays in `remaining` and in no bucket — exactly what it did before
    // this was derived. The schema ASSERTs the enum and migrates every legacy state (e.g. the
    // removed 'question' and 'flagged' values) on startup, so this guard should never fire against
    // a live row — kept as defense against a future schema change predating a similar migration.
    const key = effective ? EFFECTIVE_COUNT_KEY[effective] : undefined;
    if (key) result[key]++;
  }
  return result;
}

/** Every non-done, non-archived task — an "active" pool (spec: "active tasks only —
 * done/archived skipped"), sorted by id for a deterministic list.
 *
 * CALLER STATUS (grep-verified 2026-08-30): ZERO callers anywhere — no page, no subcommand, not
 * even a test. VERDICT: DEAD CODE, not a gap. It backed the wizard's tag-propagation candidate
 * list and its relate-step picker; both jobs now live on pages that build their own sets —
 * `offerTagPropagation` (behind `capture`/`triage`/`retag`) runs `searchTasks`, and the `capture`
 * page's duplicate "link" verdict resolves one named id via `findTaskByShortId`. Neither wants a
 * whole-table active dump. Kept, not deleted, per this task's scope; if a page ever needs the
 * active pool it should call this rather than re-filter `listAllTasks`. */
export async function listActiveTasks(db: Surreal): Promise<TaskRecord[]> {
  // `ORDER BY id` is the same order the old JS `localeCompare` on `id.toString()` produced: record
  // ids share the `task:` prefix and SurrealDB's own generated keys are lowercase [a-z0-9], an
  // alphabet on which locale collation, code-unit order and SurrealDB's ordering all agree
  // (measured over 60 generated ids — all three orders identical).
  const [rows] = await db.query<[TaskRecord[]]>(LIVE_TASKS_QUERY);
  return dedupeById(rows ?? []);
}

/**
 * ONE ROW PER TASK, whatever the index says. `state IN <list>` plans as a UnionIndexScan: one
 * `task_state` scan per state, then ONE shared filter `state INSIDE <list>`. A STALE index entry —
 * a state the task used to be in, left behind by a write the store never finished — is fetched by
 * its own branch and then PASSES that shared filter, because the record's real state is also in the
 * list. So the task is emitted once per stale entry. Measured 2026-09-16 on the live store: 65 rows
 * for 59 tasks, three of them three times each, every one of them `open` with leftovers under the
 * states they had passed through. A single-state query never shows it (its filter rejects the
 * fetched record), which is why this only ever surfaced as duplicated rows on a board.
 *
 * `REBUILD INDEX task_state ON TABLE task` repairs the store; this keeps every reader honest in the
 * meantime, because the entries come back whenever a write is cut off mid-flight.
 */
export function dedupeById(rows: TaskRecord[]): TaskRecord[] {
  const byId = new Map<string, TaskRecord>();
  for (const row of rows) byId.set(row.id.toString(), row);
  return [...byId.values()];
}

// `latestCreatedOpenTask` (most recently created open task — the cross-process meaning of a 'new'
// token) was REMOVED here, adjudicated under y7zj3nj9lsk3yk7ea6mk: zero references in the whole
// package, not even a test, and no page ever needs the selector it offered — `capture`'s receipt
// prints the id of the row it just created (`✓ filed <id> "<title>"`), so "the task I just
// logged" is always already an explicit id by the time the next step process starts.

/** Every task regardless of state — a browse surface needs done/archived tasks available for its
 * show-archived/show-done toggles, which `listActiveTasks` deliberately excludes. `compactList`'s
 * own `showArchived`/`showDone` options do the display-time filtering; this just supplies the
 * unfiltered set display.ts's contract calls for. Sorted by id, matching `listActiveTasks`'s
 * convention. No page reads it any more: `step.ts` asks `effectiveStatesFor`/`selectionViewFor`
 * for the bounded pool it actually needs, and the stale-reference sweeps `findStaleFormalLinks`
 * and `findStaleTextMentions` now select their candidate rows in the database. It stays as the
 * unfiltered browse read display.ts's contract calls for — and as the reference the equivalence
 * tests measure the bounded readers against. */
export async function listAllTasks(db: Surreal): Promise<TaskRecord[]> {
  const [rows] = await db.query<[TaskRecord[]]>('SELECT * OMIT embedding FROM task ORDER BY id');
  return rows ?? [];
}

/** Raw per-tag counts across every task — the source for the `triage`/`capture` pages' "pick from
 * existing" tag list (spec: "ui(14) filter(9) testing(7) ... [all DB tags, frequency desc]");
 * ordering/display formatting is the caller's job (see `step.ts`'s `renderTagFreq`). */
export async function tagFrequencies(db: Surreal): Promise<Map<string, number>> {
  // COUNTED BY THE DATABASE. `SPLIT tags` expands each task into one row per tag, the outer
  // `GROUP BY` counts them, and the wire carries ~470 distinct tags instead of 3,503 arrays for JS
  // to fold by hand. The subquery is not decoration: SurrealQL rejects `SPLIT` and `GROUP` in the
  // same statement ("SPLIT and GROUP are mutually exclusive"), so the split has to finish in an
  // inner SELECT before the outer one can group it.
  //
  // `tags != [] AND tags != NONE` — both halves. The empty-array half keeps 2,744 untagged tasks
  // out of the split; the NONE half looks redundant but is the `array::len(questions)` lesson
  // again: `NONE != []` is TRUE, so a legacy row whose `tags` was never written would survive the
  // first test and split into a single NULL "tag" that the old `row.tags ?? []` silently dropped.
  // No such row exists today (measured: 0) and no test DB can grow one, since `insertTask` always
  // writes the column.
  const [rows] = await db.query<[{ n: number; tag: string }[]]>(
    'SELECT tags AS tag, count() AS n FROM (SELECT tags FROM task WHERE tags != [] AND tags != NONE SPLIT tags) GROUP BY tag',
  );
  return new Map((rows ?? []).map(r => [r.tag, r.n]));
}

/** Fetch a single task by its full record id, or `null` if it doesn't exist. */
export async function getTask(db: Surreal, id: RecordId<'task'>): Promise<null | TaskRecord> {
  const [rows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id });
  return rows?.[0] ?? null;
}

/**
 * Normalizes a user-typed record-id token: strips the `<table>:` prefix when (and only when) it
 * names the EXPECTED table, so full record-form ids (`task:xxxx` / `context:xxxx`) round-trip
 * through prompts even though the UI usually shows the short suffix — some surfaces (e.g. the
 * `[-|task:...]` blocked marker's raw ids, dumps, error messages) print the full form, and an LLM
 * pasting one of those back must not be rejected. Any OTHER prefix (e.g. `context:` at a
 * task-id prompt) is NOT stripped — the token stays as-is and simply matches nothing unless a
 * record genuinely has that literal id. THE single shared resolver for every id-accepting prompt
 * (via `findTaskByShortId` below plus the direct short-id comparisons in `actions/f.ts`) — do not
 * re-implement prefix handling per prompt.
 */
export function stripTablePrefix(token: string, table: 'context' | 'message' | 'task'): string {
  const prefix = `${table}:`;
  const bare = token.startsWith(prefix) ? token.slice(prefix.length) : token;
  // SDK 2.2+ `RecordId.toString()` wraps an id that starts with a digit: `task:⟨39w1…⟩`.
  return /^⟨[A-Za-z0-9_]+⟩$/.test(bare) ? bare.slice(1, -1) : bare;
}

/** Resolves a display-form short id (the `RecordId.id` suffix shown everywhere in the UI, e.g.
 * `db/schema.ts`'s `shortId()`) back to its task record — the lookup behind every "Task ID:" /
 * "task"/"IDs" field on every page (the `depends` page's blockers, the `interrupt` page's target
 * pick, `move`/`group`/`merge`/`reorder`'s operands). Accepts the full
 * `task:<id>` record form too (see `stripTablePrefix`). `null` when no such record exists (caller
 * decides how to handle an unknown id). */
export async function findTaskByShortId(db: Surreal, shortId: string): Promise<null | TaskRecord> {
  return getTask(db, new RecordId('task', stripTablePrefix(shortId, 'task')));
}

/** Resolves full-record-id strings — the shape `DeleteResult.unblocked` stores — back to
 * `TaskRecord`s, same `type::record($id)` pattern as `recallReset`'s string-id lookups. The
 * `delete` page needs titles to report unblocked tasks (mirroring the completion flow's
 * `Unblocked: <id> "<title>"` line), which `DeleteResult.unblocked`'s bare id strings don't carry.
 * Skips (rather than throws on) any id no longer resolvable — the right behaviour after a
 * cascade. Production caller: `runDelete` (step.ts), whose receipt resolves through this.
 *
 * ADJUDICATED (y7zj3nj9lsk3yk7ea6mk): GAP, not dead code — and worse than the sentence above
 * says. `runDelete` prints NEITHER the titles nor the bare ids: its receipt is only
 * `deleted <id> "<title>" (+N descendant(s))`, so a delete that frees other work says nothing
 * about it, while the completion flow for the same event prints
 * `N task(s) unblocked — they waited only on <id>` with titles. Consumer page: `delete`. Filed as
 * a follow-up naming that page (see this function's sibling gaps `getBlockedBy`/`getRelatedBy`,
 * which the same page needs for its pre-confirmation blast radius). */
export async function getTasksByIds(db: Surreal, ids: string[]): Promise<TaskRecord[]> {
  if (ids.length === 0) return [];
  // ONE primary-key read of the whole list, not a round trip per id. A literal list is positional,
  // so an id with no row comes back as an empty slot — which is precisely the "skips any id no
  // longer resolvable" contract above, now expressed as a filter instead of an `if`.
  const [rows] = await db.query<[TaskRecord[]]>(
    `SELECT * OMIT embedding FROM ${recordLiteralList('task', ids)}`,
  );
  return (rows ?? []).filter(Boolean);
}

/** Direct children of `id`, sibling-order (`sort_order` ascending) — the "this task already has
 * subitems" re-decompose check on the `split` page. */
export async function getChildren(db: Surreal, id: RecordId<'task'>): Promise<TaskRecord[]> {
  const [rows] = await db.query<[TaskRecord[]]>(
    'SELECT * OMIT embedding FROM task WHERE parent = $id ORDER BY sort_order',
    { id },
  );
  return rows ?? [];
}

/**
 * Appends `blockerIds` to `id`'s `blocked_by` (deduplicated, self-refs skipped — the schema's
 * `task_no_self_block` event would throw on those anyway). The one write path for every
 * "add a blocker" flow: the `depends` page (declare a hard wait) and the `interrupt` page (adds
 * the interrupting task's id to the paused active task's `blocked_by`).
 */
/** The ancestor of `taskId` that `blockerId` is, or `null` when it is none. A task may never
 *  wait on its own parent (or any ancestor): the router serves children BEFORE their parent, so a
 *  parent its children wait on can never run and the whole subtree stalls (measured on
 *  5ym19beqhjrnqkitlnj8: eight children each blocked on their own parent put nine tasks out of
 *  reach). `addBlockers` refuses such an edge and the `depends` page says how to restructure. */
export async function blockedByAncestor(
  db: Surreal,
  taskId: RecordId<'task'>,
  blockerId: RecordId<'task'>,
): Promise<TaskRecord | null> {
  const target = blockerId.toString();
  return (await getAncestors(db, taskId)).find(a => a.id.toString() === target) ?? null;
}

export async function addBlockers(
  db: Surreal,
  id: RecordId<'task'>,
  blockerIds: RecordId<'task'>[],
): Promise<TaskRecord> {
  const current = await getTask(db, id);
  if (!current) throw new Error(`addBlockers: task ${id.toString()} not found`);

  const ancestors = new Set((await getAncestors(db, id)).map(a => a.id.toString()));
  const merged = [...(current.blocked_by ?? [])];
  const seen = new Set(merged.map(b => b.toString()));
  for (const blockerId of blockerIds) {
    const key = blockerId.toString();
    if (key === id.toString() || seen.has(key)) continue;
    if (ancestors.has(key))
      throw new Error(
        `addBlockers: ${key} is an ancestor of ${id.toString()} — a child may never wait on its parent or ancestor (children are served before their parent); carve the needed part OUT as a sibling child and wait on THAT instead`,
      );
    seen.add(key);
    merged.push(blockerId);
  }

  const [rows] = await db.query<[TaskRecord[]]>('UPDATE $id SET blocked_by = $blocked_by', {
    id,
    blocked_by: merged,
  });
  const row = rows?.[0];
  if (!row) throw new Error(`addBlockers: task ${id.toString()} not found`);
  return row;
}

/** Root-first ancestor chain of `id` (excluding `id` itself) — feeds `breadcrumb`'s "shows full
 * content of each" ancestor box. Defense-in-depth: guards against a corrupted `parent` cycle
 * (e.g. a task that ends up as its own ancestor) with a visited-set — on revisit it stops and
 * returns what it has rather than looping forever, since data corruption shouldn't hang the
 * CLI. */
export async function getAncestors(db: Surreal, id: RecordId<'task'>): Promise<TaskRecord[]> {
  const chain: TaskRecord[] = [];
  const visited = new Set<string>([id.toString()]);
  const [selfRows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id });
  let current = selfRows?.[0];
  while (current?.parent) {
    const parentKey = current.parent.toString();
    if (visited.has(parentKey)) {
      console.warn(`getAncestors: parent cycle detected at ${parentKey} — stopping walk.`);
      break;
    }
    visited.add(parentKey);
    const [parentRows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', {
      id: current.parent,
    });
    const parent = parentRows?.[0];
    if (!parent) break;
    chain.unshift(parent);
    current = parent;
  }
  return chain;
}

/**
 * Where a finding found during `origin` is filed. USER RULING (msg mf3yopx5oky7o3yb0rif): a finding
 * is never a root task — it belongs to a user ticket at some depth. The nearest non-archived task
 * on the origin's chain, the origin included; a chain archived to the top files it under the
 * origin, which is reopened. `undefined` only when the origin no longer exists.
 */
export async function findingHome(
  db: Surreal,
  origin: RecordId<'task'>,
): Promise<TaskRecord | undefined> {
  const self = await getTask(db, origin);
  if (!self) return undefined;
  const live = [self, ...(await getAncestors(db, origin)).reverse()].find(
    t => t.state !== 'archived',
  );
  if (live) return live;
  await setTaskState(db, self.id, 'open');
  return (await getTask(db, origin)) ?? undefined;
}

/**
 * Repair for trackers written before triage always nested a finding: every root task born from a
 * parked finding moves under `findingHome` of the task it was found during and is marked a
 * finding. Run by `applySchema` when its probe sees one; a finding whose origin is gone stays.
 */
export async function rehomeRootFindings(db: Surreal): Promise<void> {
  const [rows] = await db.query<[{ id: RecordId<'task'>; origin: RecordId<'task'> }[]]>(
    `SELECT id, messages[WHERE finding_kind != NONE][0].task_context AS origin FROM task WHERE ${ROOT_FINDING_WHERE}`,
  );
  for (const { id, origin } of rows ?? []) {
    const home = await findingHome(db, origin);
    if (!home) continue;
    try {
      await moveTask(db, id, home.id);
    } catch (err) {
      if (err instanceof CycleError) continue;
      throw err;
    }
    await db.query('UPDATE $id SET finding = true', { id });
  }
}

/** Recursive context: task + linked messages + parent task + parent messages, upward.
 * `parent` is the SAME shape, so callers can walk `ctx.parent.parent…` to the root. */
export interface RecursiveContext {
  task: TaskRecord;
  linkedMessageIds: RecordId<'message'>[];
  parent?: RecursiveContext;
}

export async function loadRecursiveContext(
  db: Surreal,
  id: RecordId<'task'>,
  maxDepth = 10,
): Promise<null | RecursiveContext> {
  const visited = new Set<string>([id.toString()]);

  const [taskRows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id });
  const task = taskRows?.[0];
  if (!task) return null;

  const linkedMessageIds = task.messages ?? [];
  const context: RecursiveContext = { task, linkedMessageIds };

  // `cursor` walks upward while `context` stays pinned to the REQUESTED task — callers read
  // `ctx.task` and walk `ctx.parent…`, so returning any other node of the chain hands them the
  // wrong task and an ancestry that always looks empty.
  let cursor = context;
  let current = task;
  let depth = 1;
  while (current?.parent && depth < maxDepth) {
    const parentKey = current.parent.toString();
    if (visited.has(parentKey)) break;
    visited.add(parentKey);

    const [parentRows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', {
      id: current.parent,
    });
    const parent = parentRows?.[0];
    if (!parent) break;

    cursor.parent = { task: parent, linkedMessageIds: parent.messages ?? [] };
    cursor = cursor.parent;
    current = parent;
    depth++;
  }

  return context;
}

/** Thrown by `completeTask` when the task has children that aren't `done` yet — the `complete`
 * page's leaf-first rule. */
export class HasOpenChildren extends Error {
  constructor(public readonly count: number) {
    super(`Cannot complete — task has ${count} open subitem${count === 1 ? '' : 's'}.`);
  }
}

/** Thrown by `completeTask` when the task itself carries an unanswered embedded question —
 * completing would lose the decision. Answer it (or delete it) first. */
export class HasOpenQuestions extends Error {
  constructor(public readonly count: number) {
    super(`Cannot complete — task has ${count} unanswered question${count === 1 ? '' : 's'}.`);
  }
}

/** Thrown by `moveTask` when the requested new parent is the task itself or one of its descendants. */
export class CycleError extends Error {
  constructor(id: string, newParent: string) {
    super(`Cannot move ${id} under ${newParent} — that would orphan the subtree in a cycle.`);
  }
}

export interface ExpiringItem {
  /** Full record form (`task:x` / `context:x`) — `kind` says which table it came from, so a
   * printer can strip the prefix (`stripTablePrefix`) and show the short suffix users read. */
  id: string;
  kind: 'context' | 'task';
  summary: string;
  /** What to call the row when `summary` is blank (which archived rows often are). A task's
   * `title`; a context row has no title, so it repeats its own `text` — its only human label. */
  title: string;
}

export interface UnblockResult {
  unblocked: TaskRecord[];
  expiring: ExpiringItem[];
}

export interface DeleteResult {
  deleted: string[];
  unblocked: string[];
  orphanedContext: string[];
  staleMentions: { taskId: string; mention: string }[];
}

/**
 * Reverse lookup for `blocked_by`, per spike/references.ts: only the `<~(table FIELD field)`
 * operator form works on this build — `.refs()` and `<~table(field)` are broken.
 */
async function findBlockers(db: Surreal, targetId: RecordId<'task'>): Promise<RecordId<'task'>[]> {
  const [rows] = await db.query<[{ blockers: RecordId<'task'>[] }[]]>(
    'SELECT <~(task FIELD blocked_by) AS blockers FROM $id',
    { id: targetId },
  );
  return rows?.[0]?.blockers ?? [];
}

/** Full task records for every task blocked by `id` — an "items blocked by this one" display.
 * Same reverse-lookup query as `findBlockers`, re-fetched as full records since the caller needs
 * titles to display, not just ids. Production caller: `runDelete`'s blast-radius preview
 * (step.ts); the `depends` and `work` pages render the forward direction (`blocked_by`) only.
 *
 * Name reads backwards on purpose-by-accident: this returns the DEPENDENTS (tasks whose
 * `blocked_by` array points AT `id`), not `id`'s own blockers — `findBlockers`, which it wraps,
 * is the reverse lookup.
 *
 * ADJUDICATED (y7zj3nj9lsk3yk7ea6mk): GAP. `runDelete`'s confirmation states one fact — "<id>
 * AND its whole subtree will be removed" — and nothing anywhere previews the tasks that were
 * WAITING on it, so the most destructive page in the protocol asks for confirmation without
 * showing the blast radius it is asking about. No page expresses that preview today. Consumer
 * page: `delete`, together with `getRelatedBy` and `getTasksByIds`. */
export async function getBlockedBy(db: Surreal, id: RecordId<'task'>): Promise<TaskRecord[]> {
  const blockerIds = await findBlockers(db, id);
  const tasks: TaskRecord[] = [];
  for (const blockerId of blockerIds) {
    const task = await getTask(db, blockerId);
    if (task) tasks.push(task);
  }
  return tasks;
}

/**
 * The tasks waiting on `targetId` that wait on nothing else unfinished — newly unblocked by its
 * completion. Reads only: completion keeps the edge, so a reopened `targetId` blocks them again.
 */
async function newlyUnblocked(db: Surreal, targetId: RecordId<'task'>): Promise<TaskRecord[]> {
  const dependants = await getTasksByIds(
    db,
    (await findBlockers(db, targetId)).map(ref => ref.toString()),
  );
  const byId = indexById(await withBlockers(db, dependants));
  return dependants.filter(t => !isBlocked(t, byId));
}

/** Archive removes the edges onto `ids` — completion keeps them so a reopen re-blocks, but an
 * archived row is not coming back as live work. */
async function stripArchivedBlockers(db: Surreal, ids: RecordId<'task'>[]): Promise<void> {
  if (ids.length === 0) return;
  await db.query('UPDATE task SET blocked_by -= $ids WHERE blocked_by CONTAINSANY $ids', { ids });
}

/**
 * Ids of the context rows the orphan countdown must not touch: BOTH ends of a `supersedes` and
 * BOTH ends of a `corrects` pointer.
 *
 * A row another row supersedes is unreferenced by design — `supersedeContext` moves its references
 * onto the replacement — so the plain "nobody cites it" test would put every retraction on a
 * deletion countdown, turning `supersede-context` (which promises the row "stays readable, flagged
 * on both sides") into a slow `delete-context` and destroying the evidence of what was believed
 * and why. A retirement is not an orphan.
 *
 * The row DOING the correcting (or the retiring) needs the same exemption, symmetrically:
 * `correct-context` repoints nothing, because the corrected row is still the right row to brief
 * from, so a correcting row never gains a `context_refs` citation and `correctContext` leaves its
 * counter alone on purpose. If it expires, `corrects` is declared `REFERENCE ON DELETE THEN
 * { UPDATE $this SET corrects -= $reference; }` — deleting either end strips the pointer from the
 * other, and the rows that were flagged as partly stale go straight back to rendering as fully
 * correct, which is the exact state the feature exists to end, restored with no trace. Citation
 * cannot cure it from the outside either: `link-context` refuses a superseded row by design.
 */
async function orphanCountdownExemptions(db: Surreal): Promise<Set<string>> {
  // Only rows that CARRY a retirement pointer can put anything (themselves or their relative) in
  // the set, so the scan names them instead of reading the table and discarding the rest.
  const [rows] = await db.query<
    [
      {
        id: RecordId<'context'>;
        supersedes?: RecordId<'context'>;
        corrects?: RecordId<'context'>[];
        author?: string | null;
      }[],
    ]
  >(
    'SELECT id, supersedes, corrects, author FROM context ' +
      "WHERE supersedes != NONE OR (corrects != [] AND corrects != NONE) OR author = 'user'",
  );
  const exempt = new Set<string>();
  for (const c of rows ?? []) {
    // The user's own row is their word, kept until they remove it — no countdown.
    if (c.author === 'user') {
      exempt.add(c.id.toString());
      continue;
    }
    // A NARROWED projection materializes an absent field as `null` where `SELECT *` omits it, so
    // the guard has to be truthiness, not `!== undefined`.
    const relatives = [c.supersedes, ...(c.corrects ?? [])].filter(r => !!r);
    if (relatives.length === 0) continue;
    exempt.add(c.id.toString());
    for (const r of relatives) exempt.add(r.toString());
  }
  return exempt;
}

/**
 * Context counter maintenance (spec "Counter maintenance"): any context entry with no
 * referencing task AND `counter IS NONE` starts its countdown at 1000. Reads every context row
 * (it has to decide about each one) but only the `context_refs` column of the task table, and is
 * reused by completion/delete/merge alike.
 */
async function orphanCheckContexts(db: Surreal): Promise<string[]> {
  // ONE statement decides and stamps. Nothing about "is this row still referenced" needs to come
  // back to JS to be answered: `context_refs` is a REFERENCE field (schema.ts), so the reverse
  // lookup `<~(task FIELD context_refs)` asks the question per row, in the database, from the
  // context side — `array::len(...) = 0` IS "no task points here".
  //
  // What this replaces: two reads plus a round-trip per orphan. One read pulled every context row
  // with no counter, the other pulled the `context_refs` column of EVERY task that has any (to
  // rebuild, in JS, a set the database already indexes), and then each orphan got its own
  // `UPDATE $id`. The reverse lookup is the same fact without the middle step.
  //
  // `counter = NONE` stays the lead predicate — only a row with no counter yet can start one —
  // and the exemption is spelled as a literal list for the reason `recordLiteralList` documents.
  // `NOT IN` rather than `NOT INSIDE`: both parse here, and this is the form used everywhere else.
  const exempt = await orphanCountdownExemptions(db);
  const notExempt =
    exempt.size === 0 ? '' : ` AND id NOT IN ${recordLiteralList('context', [...exempt])}`;
  const [orphaned] = await db.query<[RecordId<'context'>[]]>(
    'UPDATE context SET counter = $counter ' +
      `WHERE counter = NONE AND array::len(<~(task FIELD context_refs)) = 0${notExempt} ` +
      'RETURN VALUE id',
    { counter: CONTEXT_ORPHAN_COUNTER },
  );
  return (orphaned ?? []).map(id => id.toString());
}

const STALE_MENTION_FIELDS = [
  'title',
  'original',
  'verify',
  'why',
  'dx_notes',
  'answer',
] as const satisfies readonly (keyof TaskRecord)[];

/**
 * Scans every remaining task's text fields for human-written mentions of a deleted/merged id or
 * legacy_id.
 *
 * The substring test itself runs in SurrealDB — one `CONTAINS` per (field, pattern) pair, OR-ed —
 * so only rows that actually mention something come back, and only the six text columns of them.
 * `CONTAINS` against a column that is UNSET on a row is not an error and simply does not match
 * (measured), which is what lets the optional fields join the same disjunction as `title`.
 * Patterns are BOUND, never interpolated: an id is not query text.
 *
 * The per-field loop below still runs, because the query answers "this row mentions SOMETHING" and
 * the caller needs to know WHICH pattern — but it now runs over the handful of matches instead of
 * the whole table.
 */
async function scanStaleMentions(
  db: Surreal,
  idStr: string,
  legacyId: string | undefined,
): Promise<{ taskId: string; mention: string }[]> {
  const patterns = legacyId ? [idStr, legacyId] : [idStr];
  const vars = Object.fromEntries(patterns.map((p, i) => [`p${i}`, p]));
  const where = patterns
    .map((_, i) => STALE_MENTION_FIELDS.map(f => `${f} CONTAINS $p${i}`).join(' OR '))
    .join(' OR ');
  const [rows] = await db.query<[TaskRecord[]]>(
    `SELECT id, ${STALE_MENTION_FIELDS.join(', ')} FROM task WHERE ${where}`,
    vars,
  );
  const tasks = rows ?? [];

  const seen = new Set<string>();
  const mentions: { taskId: string; mention: string }[] = [];
  for (const task of tasks) {
    for (const field of STALE_MENTION_FIELDS) {
      const value = task[field];
      if (typeof value !== 'string') continue;
      for (const pattern of patterns) {
        if (!value.includes(pattern)) continue;
        const key = `${task.id.toString()} ${pattern}`;
        if (seen.has(key)) continue;
        seen.add(key);
        mentions.push({ taskId: task.id.toString(), mention: pattern });
      }
    }
  }
  return mentions;
}

/** All ids in the subtree rooted at `id`, including `id` itself. Order is unspecified. */
async function collectSubtreeIds(db: Surreal, id: RecordId<'task'>): Promise<RecordId<'task'>[]> {
  const [childRows] = await db.query<[TaskRecord[]]>(
    'SELECT * OMIT embedding FROM task WHERE parent = $id',
    {
      id,
    },
  );
  let ids = [id];
  for (const child of childRows ?? []) {
    ids = ids.concat(await collectSubtreeIds(db, child.id));
  }
  return ids;
}

/** Deletes `id` and its whole subtree, children first (post-order) — matches the spec's one delete path. */
async function deleteRecursive(db: Surreal, id: RecordId<'task'>): Promise<string[]> {
  const [childRows] = await db.query<[TaskRecord[]]>(
    'SELECT * OMIT embedding FROM task WHERE parent = $id',
    {
      id,
    },
  );
  let deleted: string[] = [];
  for (const child of childRows ?? []) {
    deleted = deleted.concat(await deleteRecursive(db, child.id));
  }
  await db.query('DELETE $id', { id });
  deleted.push(id.toString());
  return deleted;
}

/**
 * Mark a task done. Guards: already-`done` is a no-op; a task with any pending child (see
 * `pendingChildren`) throws `HasOpenChildren` (the `complete` page — work proceeds leaf-first),
 * UNLESS `options.allowOpenChildren` is set. That opt-in exists for the one shape the leaf-first
 * rule is wrong about: a SURVEY/PLAN parent whose done-when is that the plan EXISTS and whose
 * children are the follow-up work it does not perform. Only the `complete` page passes it, and
 * only when the worker declared `"subtreeOwned": false` AND verified every one of the parent's
 * own criteria itself — see the gate in step.ts, which is where that judgement is made.
 * Completion is not deletion —
 * the id is manually stripped from every `blocked_by` (the REFERENCE cascade only fires on
 * DELETE). Root-task completion additionally runs the counter-maintenance decrement pass
 * (spec "Counter maintenance" / the root-task completion trigger) — archived tasks and
 * context counters step down by 1, anything reaching <=0 is flagged as `expiring` (NEVER deleted
 * inline; that only happens later, deliberately, in housekeeping). A row already at <=0 is left
 * alone: the counter floors there and the row is reported EXACTLY ONCE, on the completion that
 * ended its countdown.
 *
 * TWO COMPLETIONS, NOT ONE — this is the harness tree, which has a validate lane.
 *
 *   1. The first completion (from any live state) lands the task on `validating`, NOT `done`. The
 *      work is built and its evidence is stamped, but nobody independent has checked it, and the
 *      whole reason `validating` exists is that those two were the same state: a task waiting on a
 *      validator was already `done`, so no query could find it again and a reload dropped the
 *      pending check silently.
 *   2. The second completion — the validator re-sending the check after verifying it itself — is
 *      the verdict, and THAT is what lands `done`.
 *
 * The side effects (reporting dependants it freed, the root-completion counter
 * decrement) run on the FIRST completion only: the work really is finished at that point, so
 * dependents are free to start, and running the decrement pass twice for one completion would
 * double-tick every countdown. The second call therefore returns an empty result — nothing new was
 * freed, because freeing already happened.
 *
 * The guide-cli tree keeps the single-step version (complete -> done): it has no validate lane, so
 * routing its completions through `validating` would park them in a state nothing there ever
 * clears (user ruling, 2026-09-17).
 */
export async function completeTask(
  db: Surreal,
  id: RecordId<'task'>,
  options: {
    allowOpenChildren?: boolean;
    /**
     * Land on `done` instead of `validating` — the caller has established that nothing is left for
     * a validator to judge (see tracker/skip-validation.ts). The rest of the landing is unchanged:
     * freed dependants are still reported and countdowns still tick, because this is a completion, just
     * one that needs no second pass.
     */
    landDone?: boolean;
  } = {},
): Promise<UnblockResult> {
  const [selfRows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id });
  const self = selfRows?.[0];
  if (!self) throw new Error(`completeTask: task ${id.toString()} not found`);
  if (self.state === 'done') return { unblocked: [], expiring: [] };

  // THE VALIDATOR'S VERDICT. Everything below already ran when this task landed on `validating`;
  // all that is left is to say it passed. No gates are re-checked here on purpose — the validator
  // reaching this line means it re-ran them itself, which is the entire point of the second pass.
  if (self.state === 'validating') {
    await setTaskState(db, id, 'done');
    // Gaps named work still OWED. The validator reaching this line says none is — and a gap left
    // on the row would send the next reader hunting for a hole that was filled. Cleared HERE
    // rather than on the `validating` landing below: the worker's own word is not the verdict, so
    // a task sent back once must carry its gaps through the next pass until a validator passes it.
    await clearAcGaps(db, id);
    return { unblocked: [], expiring: [] };
  }

  const openQuestions = openQuestionCount(self);
  if (openQuestions > 0) throw new HasOpenQuestions(openQuestions);

  const [childRows] = await db.query<[TaskRecord[]]>(
    'SELECT * OMIT embedding FROM task WHERE parent = $id',
    {
      id,
    },
  );
  const openChildren = pendingChildren(childRows ?? []);
  if (openChildren.length > 0 && options.allowOpenChildren !== true)
    throw new HasOpenChildren(openChildren.length);

  // State goes through `setTaskState`, not a raw UPDATE: leaving `in_progress` clears the
  // `started_at` liveness stamp, and a second copy of that rule here would drift. The landing is
  // `validating`, not `done` — see the docblock: a worker's own word is not a verdict, and the
  // priority mark is deliberately NOT lifted yet, so a task the validator sends back re-enters
  // selection at the rank the user gave it.
  await setTaskState(db, id, options.landDone === true ? 'done' : 'validating');
  // Gaps name work still OWED, and a task landing straight on `done` has no later pass to clear
  // them — the same clearing the validator's verdict does above.
  if (options.landDone === true) await clearAcGaps(db, id);

  const unblocked = await newlyUnblocked(db, id);

  const expiring: ExpiringItem[] = [];
  if (self.parent === undefined) {
    // ONE statement for the whole tick, not a read plus a round-trip per row: the `UPDATE` IS the
    // scan, and the rows it hands back are already the post-decrement state, so the wrapping
    // `SELECT` can both pick out the ones that just reached zero and project only the three fields
    // the receipt prints. The old shape read every counting-down row in full and then issued one
    // `UPDATE $id` each — 1,148 round-trips after an `archive-done` sweep.
    //
    // `archive_counter > 0` is the whole candidate test, pushed into the indexed range scan.
    // Rows already AT zero were reported on the completion that took them there and are now
    // waiting for the deliberate housekeeping delete; excluding them is BOTH the floor (the
    // counter can never go negative, so `stateMarker` cannot render "[archived|-37]") and the
    // once-only guarantee — without it every later root completion re-pushed the same row, which
    // is how one receipt came to list 163 long-dead rows. `<= 0` rather than `= 0` because the
    // floor is an invariant this statement MAINTAINS, not one it may assume on the way in.
    const [expiredTasks] = await db.query<
      [{ id: RecordId<'task'>; summary: string; title: string }[]]
    >(
      'SELECT id, summary, title FROM (' +
        'UPDATE task SET archive_counter = archive_counter - 1 ' +
        "WHERE state = 'archived' AND archive_counter > 0 RETURN AFTER" +
        ') WHERE archive_counter <= 0',
    );
    for (const t of expiredTasks ?? [])
      expiring.push({ id: t.id.toString(), kind: 'task', summary: t.summary, title: t.title });

    // Same exemption `orphanCheckContexts` applies at STAMP time, applied to the DECREMENT too —
    // otherwise it only stops NEW counters and every counter stamped before it landed keeps
    // marching a retraction into the expiry review pool. Measured on the live store: nine
    // superseded rows fell ~65 steps in four days under the stamp-only guard, and the correcting
    // row `mv1qjsv5uexucx6b2z2w` was at 841. Freezing is the ONLY route, because `link-context`
    // refuses a superseded row by design, so a citation cannot take one off its countdown from the
    // outside either. Freeze, do not clear: the existing value is left exactly where it stands
    // rather than reset to NONE, so nothing rewrites live rows.
    //
    // The exemption now rides INSIDE the same single statement as the decrement — `NOT IN` a
    // literal list of the exempt ids — instead of being a `continue` in a per-row loop. The list is
    // small by construction (only rows carrying a retirement pointer, and their targets: nine on
    // the live store) and is spelled literally for the same reason `recordLiteralList` exists.
    const exemptContexts = await orphanCountdownExemptions(db);
    const notExempt =
      exemptContexts.size === 0
        ? ''
        : ` AND id NOT IN ${recordLiteralList('context', [...exemptContexts])}`;
    const [expiredContexts] = await db.query<[{ id: RecordId<'context'>; text: string }[]]>(
      'SELECT id, text FROM (' +
        `UPDATE context SET counter = counter - 1 WHERE counter > 0${notExempt} RETURN AFTER` +
        ') WHERE counter <= 0',
    );
    for (const c of expiredContexts ?? [])
      expiring.push({ id: c.id.toString(), kind: 'context', summary: c.text, title: c.text });

    await orphanCheckContexts(db);
  }

  return { unblocked, expiring };
}

/**
 * Similarity floor for NOMINATING two tasks as possibly the same piece of work, checked at the
 * exact "question/answer point" the user named (right after `answerTask` records a user answer —
 * see below). Higher than `SEMANTIC_DUPLICATE_THRESHOLD` (0.68, step.ts's capture-time duplicate
 * warning against a short "ask" string): this check runs against each task's FULL content
 * (title+summary+tags+acs+dx_notes) plus the answer text that just landed, so there is more
 * signal to work with and a higher bar is affordable without missing real overlap.
 *
 * A NOMINATION, never a verdict — measured on this tracker's own 3553 rows, 2026-09-22. Cosine
 * over `embeddingText` on 8000 random pairs runs median 0.237, p90 0.454, p99 0.618, and 0.062%
 * of pairs sit at or above this floor. Over the ~3552 rows every check compares against, that is
 * ~2 tasks per check clearing the bar by chance alone, and the count grows with the tracker. Nor
 * does raising the floor help: of the six pairs flagged on 2026-09-21 the WORST — "task search has
 * no embedder registered, similarity always NaN" against "task view: surface originating message",
 * two unrelated jobs — scored 0.888, above every real pair but one. No floor separates them.
 * Hence `TaskRecord.merge_candidates`: what this number can do is put a pair in front of a reader
 * of both tickets. Only that reader decides.
 */
export const MERGE_CANDIDATE_THRESHOLD = 0.75;

/** Marks a `TaskQuestion.ask` as a merge-candidate flag this module parked as an embedded
 * QUESTION. Nothing writes those any more — nominations go to `TaskRecord.merge_candidates`, which
 * leaves the task actionable (see that field for why the question form was the defect). This
 * marker and the two readers below survive for the rows ALREADY carrying one: six such questions
 * were live in this tracker when the field landed, and a "yes" on any of them must still merge.
 * The other task's short id sits right after the marker, so the answer knows what to merge into
 * without any lookup table. */
const MERGE_CANDIDATE_MARKER = '[merge-candidate:';

/** Longest plain line a merge nomination prints per task — enough to tell the two apart, short
 * enough that the whole prompt reads in a couple of sentences. */
const MERGE_CANDIDATE_LINE_LEN = 90;

/** One plain sentence naming a task, for whoever reads a nomination: the `summary` every task stores
 * if there is one, the first sentence of the filing otherwise — never the filing itself. Code
 * spans, newlines and quotes are flattened, since the reader needs to know WHAT the ticket is
 * about, not how it is implemented. */
export function mergeCandidateLine(task: { summary?: string; title: string }): string {
  const source = (task.summary ?? '').trim() || task.title;
  const flat = source
    .replace(/`[^`]*`/g, '')
    .replace(/["`\n\r]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const sentence = /^(.*?[.!?])(\s|$)/.exec(flat)?.[1] ?? flat;
  const line = sentence.replace(/[.!?]+$/, '');
  return line.length > MERGE_CANDIDATE_LINE_LEN
    ? `${line.slice(0, MERGE_CANDIDATE_LINE_LEN - 1).trimEnd()}…`
    : line;
}

/** Extracts the other task's short id from a `MERGE_CANDIDATE_MARKER`-flagged ask, or `null` if
 * `ask` was not one of ours. Read-only history now: see `MERGE_CANDIDATE_MARKER`. */
function parseMergeCandidateAsk(ask: string): null | string {
  if (!ask.startsWith(MERGE_CANDIDATE_MARKER)) return null;
  const end = ask.indexOf(']', MERGE_CANDIDATE_MARKER.length);
  if (end === -1) return null;
  return ask.slice(MERGE_CANDIDATE_MARKER.length, end);
}

/** A reply this module treats as "yes, go ahead and merge" on one of the legacy parked questions
 * (`MERGE_CANDIDATE_MARKER`) — deliberately narrow (a bare
 * "yes"/"y"/"merge", optionally with trailing words) so an ambiguous or explanatory answer never
 * triggers a destructive merge by accident. Anything else is treated as a decline: the question
 * is still recorded as answered (the user's decision, verbatim), the two tasks simply stay
 * separate. */
function isAffirmativeMergeAnswer(answer: string): boolean {
  return /^\s*(yes|y|merge)\b/i.test(answer);
}

export interface MergeCandidate {
  task: TaskRecord;
  similarity: number;
}

/**
 * Overlap detection for the merge-candidate flag: semantic search (the same `searchTasks`
 * mechanism `search`/capture-time duplicate-check use, per this codebase's existing
 * embedding infra — no new NLP layer) over `task`'s own content plus any freshly answered text,
 * filtered to exclude `task` itself and its ancestors/descendants (a parent and its child are
 * related by DESIGN, not "the same piece of work" — merging them would just be `merge`'s existing
 * fold-into-parent case, not this heuristic's job). Returns candidates at or above `threshold`,
 * highest similarity first.
 *
 * Pairs ALREADY on `task.merge_candidates` are filtered out, whether still open or settled as
 * separate work. A pair is put in front of a reader ONCE: re-nominating one a reader has already
 * ruled on would re-ask a question that has an answer, and the whole point of the field is that
 * the answer is kept.
 */
export async function findMergeCandidates(
  db: Surreal,
  task: TaskRecord,
  extraText = '',
  threshold = MERGE_CANDIDATE_THRESHOLD,
  options: SearchTasksOptions = {},
): Promise<MergeCandidate[]> {
  const queryText = extraText ? `${embeddingText(task)} | ${extraText}` : embeddingText(task);
  const results = await searchTasks(db, queryText, 5, options);
  const excluded = new Set<string>([task.id.toString()]);
  for (const ancestor of await getAncestors(db, task.id)) excluded.add(ancestor.id.toString());
  for (const descendant of await getDescendants(db, task.id))
    excluded.add(descendant.id.toString());

  for (const known of task.merge_candidates ?? []) {
    const row = await findTaskByShortId(db, known.other);
    if (row) excluded.add(row.id.toString());
  }

  return results
    .filter(r => Number.isFinite(r.similarity) && r.similarity >= threshold)
    .filter(r => !excluded.has(r.task.id.toString()))
    .map(r => ({ task: r.task, similarity: r.similarity }))
    .sort((a, b) => b.similarity - a.similarity);
}

/**
 * Record `candidate` on `task` as a pair SOMEONE has to settle — see `TaskRecord.merge_candidates`
 * for why this is a field on the task and not an embedded question. The task stays ACTIONABLE: the
 * next worker to pick it up gets the pair in its brief and rules on it, which is what the user
 * asked for (ruling, 2026-09-15: "you better check yourself the both tickets and decide"), and
 * escalates to a real question only when a reader of both genuinely cannot tell.
 *
 * Appended IN the database, on the same reasoning as `recordAcGaps`: a read-modify-write from here
 * would lose one of two concurrent detections on the same row, and a lost nomination is a pair
 * nobody ever looks at. Skips a pair already recorded — open or settled — so repeated detection on
 * a busy task never piles up the same nomination twice.
 */
export async function flagMergeCandidate(
  db: Surreal,
  task: TaskRecord,
  candidate: MergeCandidate,
): Promise<void> {
  const other = shortId(candidate.task.id);
  if ((task.merge_candidates ?? []).some(c => c.other === other)) return;
  await db.query('UPDATE $id SET merge_candidates = array::concat(merge_candidates ?? [], $add)', {
    add: [{ at: new Date(), other, similarity: candidate.similarity }],
    id: task.id,
  });
}

/**
 * A reader's RULING that `other` is separate work from `task` — the second of the two ways a
 * nomination ends (the first is the merge itself, which deletes one of the two rows and so leaves
 * no entry to settle). The entry is kept rather than dropped: it is what stops the pair being
 * nominated again, and `note` is the reader's own words for the next reader.
 *
 * Read-modify-write, unlike `flagMergeCandidate`: settling edits one element of the array rather
 * than appending to it, and SurrealQL has no in-place array element update. The race it loses is
 * two readers settling two different pairs on one task in the same instant, which costs a
 * re-nomination — against `flagMergeCandidate`'s race, which would cost a nomination outright.
 * Returns false when there was no open entry for `other` to settle.
 */
export async function settleMergeCandidate(
  db: Surreal,
  id: RecordId<'task'>,
  other: string,
  note?: string,
): Promise<boolean> {
  const [rows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id });
  const task = rows?.[0];
  if (!task) throw new Error(`settleMergeCandidate: task ${id.toString()} not found`);
  const entries = task.merge_candidates ?? [];
  const index = entries.findIndex(c => c.other === other && !c.settled);
  if (index === -1) return false;
  const updated = [...entries];
  updated[index] = { ...updated[index], note, settled: 'separate' };
  await db.query('UPDATE $id SET merge_candidates = $merge_candidates', {
    id,
    merge_candidates: updated,
  });
  return true;
}

/** The nominations on `task` still waiting on a reader — what the dispatch brief prints. Settled
 * entries are kept on the row as history (see `settleMergeCandidate`) and never shown again. */
export function openMergeCandidates(task: TaskRecord): TaskMergeCandidate[] {
  return (task.merge_candidates ?? []).filter(c => !c.settled);
}

/**
 * Record the USER's answer on the embedded question with id `questionId` — the write behind the
 * `answer` step page. The task stays in whatever state it was; when the LAST unanswered question
 * is answered it simply re-enters the actionable pool (actionability is derived, not a state
 * flip), so no state write and no unblock strip here.
 *
 * Feedback tasks (state `feedback`) REOPEN the same way answering a question does — never close.
 * Answering used to jump straight to `state=done`, closing the task with zero implementation ever
 * happening: recording an answer is not evidence that the work is finished, and only `completeTask`
 * (a real check command, exit 0) may set `done`. Reopening puts it back in the actionable pool —
 * genuine user-facing decisions belong on the `questions[]` mechanism instead (see `runQuestion` /
 * `runAnswer` in step.ts), whose answer path already reopens correctly; this branch only exists so
 * a still-live legacy `feedback` row is never trapped non-actionable by an answer that used to look
 * like it finished the work.
 *
 * Addressed BY ID, never by position: the surfaces the user reads list only the UNANSWERED
 * questions, so a position quoted from that list points at a different entry of `questions[]` as
 * soon as anything is answered — and the write path cannot tell, so the answer lands silently on
 * the wrong question. The positional form is therefore gone, not merely deprecated; an id either
 * resolves to the question the reader meant or throws.
 */
export interface AnswerTaskOptions {
  /** Pre-computed embedding for the merge-candidate search — lets tests skip the real model. */
  embedding?: number[];
  /** Overrides `MERGE_CANDIDATE_THRESHOLD` for this call — test-only. */
  threshold?: number;
  /** Skips merge-candidate detection entirely (never skips ACTING on an already-flagged
   * merge-candidate question that just got answered — that is the merge point itself, not the
   * detection this flag is for). Default false. */
  skipMergeDetection?: boolean;
}

export interface AnswerTaskResult {
  unanswered: number;
  task: TaskRecord;
  /** Set when THIS answer was itself the "yes" on a merge-candidate question — the merge point:
   * `id` was folded away, `task` above is now the SURVIVING keeper (not `id`'s own row, which no
   * longer exists), and this names what it merged into. */
  merged?: { into: RecordId<'task'>; title: string };
  /** Set when this answer's new content NOMINATED a new merge candidate (recorded on `task`'s
   * `merge_candidates`, not yet settled) — the discovery point. */
  mergeCandidate?: MergeCandidate;
}

export async function answerTask(
  db: Surreal,
  id: RecordId<'task'>,
  answer: string,
  questionId?: string,
  options: AnswerTaskOptions = {},
): Promise<AnswerTaskResult> {
  const [selfRows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id });
  const self = selfRows?.[0];
  if (!self) throw new Error(`answerTask: task ${id.toString()} not found`);

  if (self.state === 'feedback') {
    // `started_at = NONE` explicitly: this is a raw state write, not a `setTaskState` call, so
    // the clear-on-leaving-in-progress rule that helper owns does not apply here. A feedback row
    // can still be carrying a stamp (the paths that put it there write `state` alone), and
    // `started_at` means "start of the CURRENT in-progress run" — reopening is not one.
    await db.query('UPDATE $id SET state = $state, answer = $answer, started_at = NONE', {
      id,
      state: 'open',
      answer,
    });
    const [rows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id });
    const reopened = rows?.[0] ?? self;
    return applyMergeDetection(db, reopened, answer, { unanswered: 0, task: reopened }, options);
  }

  const questions = self.questions ?? [];
  if (questions.length === 0) {
    throw new Error(`answerTask: task ${id.toString()} has no embedded questions`);
  }
  if (questionId === undefined) {
    throw new Error(
      `answerTask: question id required — task ${id.toString()} has ${questions.length} question(s): ${questions.map(q => q.id).join(', ')}`,
    );
  }
  const questionIndex = questions.findIndex(q => q.id === questionId);
  if (questionIndex === -1) {
    throw new Error(
      `answerTask: no question ${questionId} on task ${id.toString()} — it has ${questions.map(q => q.id).join(', ')}`,
    );
  }
  const target = questions[questionIndex];
  if (target.answer !== undefined) {
    throw new Error(
      `answerTask: question ${questionId} on task ${id.toString()} is already answered`,
    );
  }

  // The merge point for a LEGACY parked flag (`MERGE_CANDIDATE_MARKER`): an affirmative reply performs the merge right here, at the
  // exact question/answer point that revealed the overlap — never silently, since it required a
  // human "yes" first (design decision: auto-merging on a shared production tracker is too
  // destructive to do without one).
  const flaggedOtherSid = parseMergeCandidateAsk(target.ask);
  if (flaggedOtherSid && isAffirmativeMergeAnswer(answer)) {
    const updated = [...questions];
    updated[questionIndex] = { ...target, answer, answered_at: new DateTime() };
    await db.query('UPDATE $id SET questions = $questions', { id, questions: updated });
    const other = await findTaskByShortId(db, flaggedOtherSid);
    if (other) {
      await mergeTasks(db, other.id, id);
      const [keeperRows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id: other.id });
      const keeper = keeperRows?.[0] ?? other;
      return {
        unanswered: openQuestionCount(keeper),
        task: keeper,
        merged: { into: other.id, title: other.title },
      };
    }
    // Flagged task no longer resolves (e.g. deleted separately since the flag was parked) —
    // record the answer as a decline-equivalent rather than throwing on a stale reference.
    const [rows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id });
    return { unanswered: updated.filter(isUnresolved).length, task: rows?.[0] ?? self };
  }

  const updated = [...questions];
  updated[questionIndex] = { ...target, answer, answered_at: new DateTime() };
  await db.query('UPDATE $id SET questions = $questions', { id, questions: updated });
  // A lane question sits on every task it links: one answer settles all its copies.
  await settleLaneQuestion(db, questionId, answer, id);
  const [rows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id });
  const result: AnswerTaskResult = {
    unanswered: updated.filter(isUnresolved).length,
    task: rows?.[0] ?? self,
  };
  if (flaggedOtherSid) return result; // declined merge — no further detection needed this call
  return applyMergeDetection(db, result.task, answer, result, options);
}

/**
 * Loads `id`, finds the question `questionId` on it, and refuses by id — never by position, the
 * same rule `answerTask` enforces (see `TaskQuestion.id`). Shared by `settleQuestion` and
 * `reviseQuestion` so the three refusals (task gone / no questions at all / no such id) read
 * identically wherever a question is addressed, and so neither verb can drift into resolving one
 * by index.
 */
async function loadQuestion(
  db: Surreal,
  id: RecordId<'task'>,
  questionId: string,
  caller: string,
): Promise<{ index: number; question: TaskQuestion; questions: TaskQuestion[]; task: TaskRecord }> {
  const [selfRows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id });
  const task = selfRows?.[0];
  if (!task) throw new Error(`${caller}: task ${id.toString()} not found`);
  const questions = task.questions ?? [];
  if (questions.length === 0) {
    throw new Error(`${caller}: task ${id.toString()} has no embedded questions`);
  }
  const index = questions.findIndex(q => q.id === questionId);
  if (index === -1) {
    throw new Error(
      `${caller}: no question ${questionId} on task ${id.toString()} — it has ${questions.map(q => q.id).join(', ')}`,
    );
  }
  return { index, question: questions[index], questions, task };
}

export interface SettleQuestionResult {
  /** Questions on the task still holding it (`isUnresolved`) AFTER this settlement. */
  unresolved: number;
  task: TaskRecord;
  /** The question as stored now — settled, still readable, still unanswered. */
  question: TaskQuestion;
}

/**
 * SETTLE question `questionId` on the resolution that recorded evidence (or the code) already
 * determines — the third exit from a parked question, beside the user's answer and a move.
 *
 * The rule this narrows: a worker must never answer a question whose answer is a genuine
 * PREFERENCE, or a decision about the user's own machine, product or priorities. It must settle
 * one the tracker or the code has already decided, because leaving that parked spends a user
 * interruption on a question nobody needs to be asked and freezes the task until they pay it.
 *
 * A settlement is NOT an answer, and the storage enforces that rather than asking callers to
 * remember it: `settled`/`settled_by` are their own fields and `answer` is left untouched, so no
 * surface can render this as the user's words and a later real answer still overrides it in
 * place (the settlement stays beside it, so the override is auditable).
 *
 * `evidence` is MANDATORY — the same shape as `supersedeContext`, which never retires a row into
 * thin air but always INTO the row that replaced it. Without it a settlement would be
 * indistinguishable from the fabricated answer this whole path exists to avoid, so it is refused
 * rather than defaulted.
 *
 * Nothing is deleted: the ask, its verify and its summary stay on the task exactly as parked.
 * Clearing the park is the `task_questions_state` event's job, off the `questions[]` write below
 * — never a state assignment here (see `runQuestion`'s clobber note in step.ts).
 */
export async function settleQuestion(
  db: Surreal,
  id: RecordId<'task'>,
  questionId: string,
  settled: string,
  evidence: string,
): Promise<SettleQuestionResult> {
  const { index, question, questions } = await loadQuestion(db, id, questionId, 'settleQuestion');
  if (settled.trim() === '') {
    throw new Error(
      'settleQuestion: settled value required — say what the evidence determines, in one sentence',
    );
  }
  if (evidence.trim() === '') {
    throw new Error(
      'settleQuestion: evidence required — name what determined it (a task, row, file or measurement a reader can check); a question is never settled into thin air',
    );
  }
  if (question.answer !== undefined && question.answer !== '') {
    throw new Error(
      `settleQuestion: question ${questionId} on task ${id.toString()} is already answered by the user`,
    );
  }
  if (question.settled !== undefined && question.settled !== '') {
    throw new Error(
      `settleQuestion: question ${questionId} on task ${id.toString()} is already settled — by: ${question.settled_by}`,
    );
  }
  const updated = [...questions];
  updated[index] = { ...question, settled, settled_at: new DateTime(), settled_by: evidence };
  await db.query('UPDATE $id SET questions = $questions', { id, questions: updated });
  const [rows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id });
  return {
    question: updated[index],
    task: rows?.[0],
    unresolved: updated.filter(isUnresolved).length,
  };
}

export interface RetractAnswerResult {
  task: TaskRecord;
  /** The question as stored now — answer intact, retraction beside it. */
  question: TaskQuestion;
}

/**
 * RETRACT the recorded answer on question `questionId`, INTO the thing that replaces it.
 *
 * A recorded answer can be wrong: the user gave one and corrected themselves afterwards. Every
 * existing exit was closed — `answerTask` would overwrite words they really said, `reviseQuestion`
 * refuses an answered question on purpose (rewriting the ask re-points those words), and the only
 * workaround left the WRONG ANSWER STANDING UNQUALIFIED wherever a question renders, one enrich
 * note away from a worker acting on it.
 *
 * So the answer is NOT touched — that field is the user's words and nothing else ever writes there
 * (see `TaskQuestion.answer`). The retraction is stored beside it and rendered inline AT the
 * answer (display.ts `questionsBlock`), which is what makes the stale wording unreadable as
 * current while keeping it readable as history.
 *
 * `replacement` is MANDATORY, exactly as a settlement's evidence and a superseded context row's
 * successor are: an answer is never retracted into thin air, always INTO the question, task, note
 * or prose that now stands. `evidence` is mandatory too — normally the user's own later words,
 * quoted — so no answer of theirs is ever marked wrong on an agent's say-so alone.
 *
 * Refused on an UNANSWERED question (there are no recorded words to retract — revise the ask
 * instead) and on an already-retracted one (a second call would overwrite the recorded retraction
 * and its evidence).
 *
 * Resolution is deliberately UNCHANGED: the question keeps its answer, so its task is not
 * re-parked on it. What replaces the answer carries the open decision — a fresh question, if one
 * is needed.
 */
export async function retractAnswer(
  db: Surreal,
  id: RecordId<'task'>,
  questionId: string,
  replacement: string,
  evidence: string,
): Promise<RetractAnswerResult> {
  const { index, question, questions } = await loadQuestion(db, id, questionId, 'retractAnswer');
  if (replacement.trim() === '') {
    throw new Error(
      'retractAnswer: replacement required — name what stands instead; an answer is never retracted into thin air',
    );
  }
  if (evidence.trim() === '') {
    throw new Error(
      "retractAnswer: evidence required — quote what says the answer was wrong (normally the user's own later words)",
    );
  }
  if (question.answer === undefined || question.answer === '') {
    throw new Error(
      `retractAnswer: question ${questionId} on task ${id.toString()} is not answered — there are no recorded words to retract; revise the ask instead`,
    );
  }
  if (question.answer_retracted_to !== undefined && question.answer_retracted_to !== '') {
    throw new Error(
      `retractAnswer: the answer on question ${questionId} of task ${id.toString()} is already retracted in favour of: ${question.answer_retracted_to}`,
    );
  }
  const updated = [...questions];
  updated[index] = {
    ...question,
    answer_retracted_at: new DateTime(),
    answer_retracted_by: evidence,
    answer_retracted_to: replacement,
  };
  await db.query('UPDATE $id SET questions = $questions', { id, questions: updated });
  const [rows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id });
  return { question: updated[index], task: rows?.[0] };
}

export interface ReviseQuestionFields {
  ask?: string;
  summary?: string;
  verify?: string;
}

export interface ReviseQuestionResult {
  /** Which of ask/verify/summary actually changed, in that order. */
  changed: (keyof ReviseQuestionFields)[];
  /** The wording this call superseded — `question.revisions` at its new last position. */
  previous: QuestionRevision;
  question: TaskQuestion;
  task: TaskRecord;
}

/**
 * REVISE an unresolved question's ask/verify/summary in place, keeping the superseded wording
 * readable in `revisions` (oldest first, so `revisions[0]` is always the ORIGINAL).
 *
 * For the question written from a diagnosis that was later disproved. The alternatives were to
 * park a SECOND question — which asks the user the same thing twice, once wrongly — or to move
 * the stale one somewhere and hope; neither corrects the text the user will actually be shown.
 *
 * Refused once the question is resolved, in either direction: an answered question's ask is the
 * one the user answered and rewriting it would silently re-point their words, and a settled one's
 * ask is the one the recorded evidence was matched against. Correct it BEFORE it resolves, or
 * park a new question.
 */
export async function reviseQuestion(
  db: Surreal,
  id: RecordId<'task'>,
  questionId: string,
  fields: ReviseQuestionFields,
): Promise<ReviseQuestionResult> {
  const { index, question, questions } = await loadQuestion(db, id, questionId, 'reviseQuestion');
  if (question.answer !== undefined && question.answer !== '') {
    throw new Error(
      `reviseQuestion: question ${questionId} on task ${id.toString()} is already answered — revising the ask would re-point the user's recorded words`,
    );
  }
  if (question.settled !== undefined && question.settled !== '') {
    throw new Error(
      `reviseQuestion: question ${questionId} on task ${id.toString()} is already settled on evidence — revising the ask would re-point that settlement`,
    );
  }
  const next: TaskQuestion = { ...question };
  const changed: (keyof ReviseQuestionFields)[] = [];
  for (const key of ['ask', 'verify', 'summary'] as const) {
    const value = fields[key];
    if (value === undefined || value.trim() === '' || value === question[key]) continue;
    next[key] = value;
    changed.push(key);
  }
  if (changed.length === 0) {
    throw new Error(
      `reviseQuestion: nothing to revise on ${questionId} — send a non-empty, actually different "ask", "verify" and/or "summary"`,
    );
  }
  const previous: QuestionRevision = {
    ask: question.ask,
    revised_at: new DateTime(),
    summary: question.summary,
    verify: question.verify,
  };
  next.revisions = [...(question.revisions ?? []), previous];
  const updated = [...questions];
  updated[index] = next;
  await db.query('UPDATE $id SET questions = $questions', { id, questions: updated });
  const [rows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id });
  return { changed, previous, question: next, task: rows?.[0] };
}

/**
 * Shared tail of `answerTask`'s two non-merge-answer paths (feedback reopen, normal question
 * answer): runs `findMergeCandidates` against the just-answered task's current content + the
 * fresh answer text, and RECORDS what it finds on `merge_candidates` for a reader to settle
 * rather than merging outright. Reloads the task afterward so the caller's `task` carries the new
 * nomination.
 */
async function applyMergeDetection(
  db: Surreal,
  task: TaskRecord,
  answer: string,
  result: AnswerTaskResult,
  options: AnswerTaskOptions,
): Promise<AnswerTaskResult> {
  if (options.skipMergeDetection) return result;
  const candidates = await findMergeCandidates(db, task, answer, options.threshold, {
    embedding: options.embedding,
  });
  const top = candidates[0];
  if (!top) return result;
  await flagMergeCandidate(db, task, top);
  const [rows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id: task.id });
  return { ...result, task: rows?.[0] ?? task, mergeCandidate: top };
}

/**
 * The one delete path (spec "Formal references — REFERENCE cascade + one delete path"): capture
 * the would-be-unblocked set BEFORE deleting (the REFERENCE cascade auto-strips `blocked_by`/
 * `related_to`/`context_refs` on DELETE, but only reports nothing — we query first to be able to
 * report it), recursively delete children, then context orphan-check, then the stale
 * text-mention scan.
 */
export async function deleteTaskDeep(db: Surreal, id: RecordId<'task'>): Promise<DeleteResult> {
  const [selfRows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id });
  const self = selfRows?.[0];
  if (!self) throw new Error(`deleteTaskDeep: task ${id.toString()} not found`);

  const subtreeIds = await collectSubtreeIds(db, id);
  const subtreeKeys = new Set(subtreeIds.map(i => i.toString()));

  const candidateBlockers = new Map<string, RecordId<'task'>>();
  for (const nodeId of subtreeIds) {
    for (const blockerId of await findBlockers(db, nodeId)) {
      const key = blockerId.toString();
      if (!subtreeKeys.has(key)) candidateBlockers.set(key, blockerId);
    }
  }

  // `message.task_context` has no REFERENCE clause: a parked finding of a deleted task would point
  // at nothing, and its triage would have no ticket to file it under. It moves to the surviving
  // parent; a deleted root leaves it homeless, which triage refuses to file at root.
  await db.query('UPDATE message SET task_context = $parent WHERE task_context IN $ids', {
    parent: self.parent ?? undefined,
    ids: subtreeIds,
  });
  const deleted = await deleteRecursive(db, id);

  // A candidate only unblocks if the delete cascade emptied its `blocked_by` entirely — it may
  // still have other blockers outside this subtree (spec: "unblock iff it was their LAST blocker").
  const unblocked: string[] = [];
  for (const [key, blockerId] of candidateBlockers) {
    const [rows] = await db.query<[{ blocked_by: RecordId<'task'>[] }[]]>(
      'SELECT blocked_by FROM $id',
      { id: blockerId },
    );
    if ((rows?.[0]?.blocked_by ?? []).length === 0) unblocked.push(key);
  }

  const orphanedContext = await orphanCheckContexts(db);
  const staleMentions = await scanStaleMentions(db, id.toString(), self.legacy_id);

  return { deleted, unblocked, orphanedContext, staleMentions };
}

/** Deduplicated union of two record-id arrays, excluding any id present in `exclude` (self-refs). */
function unionRefs<T extends { toString(): string }>(
  a: T[] | undefined,
  b: T[] | undefined,
  exclude: T[],
): T[] {
  const excluded = new Set(exclude.map(e => e.toString()));
  const seen = new Set<string>();
  const result: T[] = [];
  for (const item of [...(a ?? []), ...(b ?? [])]) {
    const key = item.toString();
    if (excluded.has(key) || seen.has(key)) continue;
    seen.add(key);
    result.push(item);
  }
  return result;
}

/** Thrown by `mergeTasks` when `foldId` is the keeper itself or one of the keeper's ancestors —
 * folding an ancestor into its own descendant would reparent the keeper under itself (step 2
 * reparents ALL of fold's children, including the keeper, onto the keeper), corrupting the tree
 * and hanging any subsequent `getAncestors` walk. */
export class MergeCycleError extends Error {
  constructor(keepId: string, foldId: string) {
    super(
      `Cannot merge ${foldId} into ${keepId} — ${foldId} is the keeper or an ancestor of it; move/reorder first.`,
    );
  }
}

/**
 * The `merge` page's write path — folds `foldId` into `keepId` (keeper keeps its record id). Appends fold's
 * title/summary to the keeper's `dx_notes`, reparents fold's children under the keeper (not the
 * keeper's parent), unions the REFERENCE arrays (minus self-refs), carries the fold's EMBEDDED
 * questions (answered and unanswered alike) onto the keeper, repoints any task blocking on
 * fold to block on the keeper instead, then deletes fold WITHOUT recursing into children (they
 * were already moved) — reusing the same context-orphan-check and stale-mention-scan helpers as
 * `deleteTaskDeep` rather than duplicating that logic.
 *
 * Guards against the ancestor-cycle case (fold === keeper, or fold is an ancestor of keeper)
 * BEFORE any write: reparenting fold's children (including the keeper itself, in that case) onto
 * the keeper would self-parent the keeper and hang every future `getAncestors` call.
 */
export async function mergeTasks(
  db: Surreal,
  keepId: RecordId<'task'>,
  foldId: RecordId<'task'>,
): Promise<DeleteResult> {
  const [keepRows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id: keepId });
  const [foldRows] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id: foldId });
  const keeper = keepRows?.[0];
  const fold = foldRows?.[0];
  if (!keeper) throw new Error(`mergeTasks: keeper ${keepId.toString()} not found`);
  if (!fold) throw new Error(`mergeTasks: fold ${foldId.toString()} not found`);

  if (foldId.toString() === keepId.toString()) {
    throw new MergeCycleError(keepId.toString(), foldId.toString());
  }
  const keeperAncestors = await getAncestors(db, keepId);
  if (keeperAncestors.some(a => a.id.toString() === foldId.toString())) {
    throw new MergeCycleError(keepId.toString(), foldId.toString());
  }

  // 1. Append fold's text (+ verify/why, if set) to the keeper's dx_notes, and union
  // files/messages/acs onto the keeper — otherwise fold's verify criterion, rationale,
  // touched-files list, acceptance criteria, and message history are silently discarded when fold
  // is deleted in step 5. Losing the ACs would narrow what the surviving task is contracted to
  // deliver, which is exactly the promise the merge was supposed to preserve.
  const verifyNote = fold.verify ? ` | verify: ${fold.verify}` : '';
  const whyNote = fold.why ? ` | why: ${fold.why}` : '';
  const newDxNotes = `${keeper.dx_notes ?? ''} | merged: ${fold.title} — ${fold.summary}${verifyNote}${whyNote}`;
  const newFiles = unionRefs(keeper.files, fold.files, []);
  const newMessages = unionRefs(keeper.messages, fold.messages, []);
  // Left as NONE when neither side had ACs — an empty array would claim "triaged, zero criteria".
  const newAcs = unionRefs(keeper.acs, fold.acs, []);
  // Questions are EMBEDDED on the task row (`TaskQuestion`), not a reference array, so the union
  // above never reached them and the `DELETE $id` in step 5 destroyed them outright — an
  // unanswered one is a USER decision, and it went with no receipt at all. They are CARRIED, not
  // refused: a merge asserts the two rows are the SAME work, so the decision's subject survives on
  // the keeper; and writing `questions[]` is precisely what makes the `task_questions_state` event
  // park the keeper (schema.ts), which is the visible hint the silent loss never produced. Refusing
  // instead was the alternative considered and rejected — `answerTask`'s merge-candidate route
  // calls this function AFTER committing the user's "yes", where a pre-write throw has no refusal
  // channel and would leave an answered-but-unmerged row. Deduped by id, keeper's copy winning:
  // `runQuestionMove` moves a question by id between tasks, so both rows can legitimately hold the
  // same handle only if one was moved back and forth, and the keeper's is the live one. Resolved
  // (answered/settled) questions carry too, as HISTORY — they gate nothing (`isUnresolved`) and
  // dropping them would erase a decision that was already made.
  const keeperQuestions = keeper.questions ?? [];
  const newQuestions = [
    ...keeperQuestions,
    ...(fold.questions ?? []).filter(q => !keeperQuestions.some(k => k.id === q.id)),
  ];
  // Merge candidates carry the same way, and for the same reason: a nomination fold was holding
  // names a THIRD task that may still be the same work as the surviving one, and the `DELETE $id`
  // in step 5 would take it with no receipt. Keyed on the other task's short id, keeper's entry
  // winning (it may already be settled, and a ruling outranks a nomination). Entries naming either
  // side of THIS merge are dropped: the pair is being decided right now, by the merge itself.
  const foldSid = shortId(foldId);
  const keepSid = shortId(keepId);
  const keeperCandidates = (keeper.merge_candidates ?? []).filter(
    c => c.other !== foldSid && c.other !== keepSid,
  );
  const newCandidates = [
    ...keeperCandidates,
    ...(fold.merge_candidates ?? []).filter(
      c =>
        c.other !== foldSid &&
        c.other !== keepSid &&
        !keeperCandidates.some(k => k.other === c.other),
    ),
  ];
  await db.query(
    `UPDATE $id SET dx_notes = $dx_notes, files = $files, messages = $messages${newAcs.length > 0 ? ', acs = $acs' : ''}${newQuestions.length > 0 ? ', questions = $questions' : ''}${newCandidates.length > 0 ? ', merge_candidates = $merge_candidates' : ''}`,
    {
      id: keepId,
      dx_notes: newDxNotes,
      files: newFiles,
      messages: newMessages,
      ...(newAcs.length > 0 ? { acs: newAcs } : {}),
      ...(newQuestions.length > 0 ? { questions: newQuestions } : {}),
      ...(newCandidates.length > 0 ? { merge_candidates: newCandidates } : {}),
    },
  );

  // 2. Reparent fold's children under the keeper (not the keeper's parent).
  await db.query('UPDATE task SET parent = $keepId WHERE parent = $foldId', { keepId, foldId });

  // 3. Union blocked_by/related_to/context_refs onto the keeper, minus self-refs to either side.
  const newBlockedBy = unionRefs(keeper.blocked_by, fold.blocked_by, [keepId, foldId]);
  const newRelatedTo = unionRefs(keeper.related_to, fold.related_to, [keepId, foldId]);
  const newContextRefs = unionRefs(keeper.context_refs, fold.context_refs, []);
  await db.query(
    'UPDATE $id SET blocked_by = $blocked_by, related_to = $related_to, context_refs = $context_refs',
    {
      id: keepId,
      blocked_by: newBlockedBy,
      related_to: newRelatedTo,
      context_refs: newContextRefs,
    },
  );

  // 4. Repoint any other task blocking on fold to block on the keeper instead.
  // Asked of the REFERENCE index on `blocked_by` (schema.ts), not with `CONTAINS`, which cannot
  // use an index and scans every task row to test one array each: 38.2 ms against 1.7 ms on the
  // live 3,503-task store, same rows. The `(SELECT VALUE …)[0]` wrapper is required — a
  // back-reference cannot be the FROM target directly (`getTasksLinkingMessage` documents why).
  const [blockerRows] = await db.query<[TaskRecord[]]>(
    'SELECT * OMIT embedding FROM (SELECT VALUE <~(task FIELD blocked_by) FROM $foldId)[0]',
    { foldId },
  );
  for (const blocker of blockerRows ?? []) {
    if (blocker.id.toString() === keepId.toString()) continue; // keeper's array already finalized in step 3
    const rest = (blocker.blocked_by ?? []).filter(b => b.toString() !== foldId.toString());
    if (!rest.some(b => b.toString() === keepId.toString())) rest.push(keepId);
    await db.query('UPDATE $id SET blocked_by = $blocked_by', { id: blocker.id, blocked_by: rest });
  }

  // 4b. Repoint any other task RELATED to fold to be related to the keeper instead — same
  // repoint-not-drop treatment as step 4, so a `related_to` link survives the merge instead of
  // silently vanishing when the REFERENCE ON DELETE cascade strips fold from it in step 5.
  const [relatedRows] = await db.query<[TaskRecord[]]>(
    'SELECT * OMIT embedding FROM (SELECT VALUE <~(task FIELD related_to) FROM $foldId)[0]',
    { foldId },
  );
  for (const related of relatedRows ?? []) {
    if (related.id.toString() === keepId.toString()) continue; // keeper's array already finalized in step 3
    const rest = (related.related_to ?? []).filter(r => r.toString() !== foldId.toString());
    if (!rest.some(r => r.toString() === keepId.toString())) rest.push(keepId);
    await db.query('UPDATE $id SET related_to = $related_to', { id: related.id, related_to: rest });
  }

  // 4c. Repoint every OTHER table that can hold a `record<task>` reference to fold — the sweep the
  // formal REFERENCE clauses don't cover: `claude_note.task` has REFERENCE ON DELETE UNSET (would
  // just go NONE, losing which task the note was captured alongside) and `message.task_context`
  // has NO REFERENCE clause at all (would be left pointing at a now-deleted record — the literal
  // dangling-id case the merge's reference sweep exists to prevent). Both are updated BEFORE the
  // DELETE in step 5 so nothing is left referencing fold once it is gone.
  await db.query('UPDATE claude_note SET task = $keepId WHERE task = $foldId', {
    keepId,
    foldId,
  });
  await db.query('UPDATE message SET task_context = $keepId WHERE task_context = $foldId', {
    keepId,
    foldId,
  });

  // 4d. Drop every OTHER task's nomination of fold. `merge_candidates` holds SHORT IDS, not
  // record links, so no REFERENCE clause reaches them and step 5 would leave entries naming a row
  // that no longer exists — a reader sent to open a ticket that is gone. Dropped rather than
  // repointed onto the keeper: the nomination said "these two may be one job", and the fold being
  // folded is the answer to that, whichever third task was holding it.
  const [nominatorRows] = await db.query<[Pick<TaskRecord, 'id' | 'merge_candidates'>[]]>(
    'SELECT id, merge_candidates FROM task WHERE merge_candidates.other CONTAINS $sid',
    { sid: foldSid },
  );
  // The keeper is NOT skipped here, unlike steps 4 and 4b: step 1 only writes `merge_candidates`
  // when the carried set is non-empty, so a keeper whose ONLY nomination was of the fold still
  // carries it at this point. This sweep is what clears it.
  for (const nominator of nominatorRows ?? []) {
    await db.query('UPDATE $id SET merge_candidates = $merge_candidates', {
      id: nominator.id,
      merge_candidates: (nominator.merge_candidates ?? []).filter(c => c.other !== foldSid),
    });
  }

  // 5. Delete fold — no child recursion (they were moved in step 2) — reusing the delete helpers.
  await db.query('DELETE $id', { id: foldId });
  const orphanedContext = await orphanCheckContexts(db);
  const staleMentions = await scanStaleMentions(db, foldId.toString(), fold.legacy_id);

  // Auto-reopen keeper and ancestors if keeper is done and fold is open (spec: "merge with new
  // (open) task, it must reopen").
  if (keeper.state === 'done' && fold.state === 'open') {
    let ancestorId = keepId;
    for (;;) {
      const [ancestors] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', { id: ancestorId });
      const ancestor = ancestors?.[0];
      if (!ancestor) break;
      if (ancestor.state === 'done') {
        await setTaskState(db, ancestorId, 'open');
      }
      if (!ancestor.parent) break;
      ancestorId = ancestor.parent;
    }
  }

  // `unblocked` is always empty here by construction: step 4 already repointed every
  // blocker-of-fold onto the keeper before this DELETE runs, so nothing is left blocking on fold.
  return { deleted: [foldId.toString()], unblocked: [], orphanedContext, staleMentions };
}

/**
 * Recall-reset (spec "Counter maintenance" — parity with the old CLI's
 * `resetArchivedCountersOnRecall`): if `text` mentions an archived task's id or `legacy_id`,
 * reset that task's `archive_counter` to 100, along with its subtree, parent, blockers, and
 * dependents — referencing something proves it's still alive. Active tasks never carry a
 * countdown (see `unarchive`), so only members of that related set that are THEMSELVES
 * `archived` get stamped; open/etc. relatives are left untouched. Returns the ids actually reset.
 */
export async function recallReset(db: Surreal, text: string): Promise<string[]> {
  // Four columns, not the row: the match test reads `id`/`legacy_id` and the relation walk reads
  // `parent`/`blocked_by`. Nothing here needs a title, a body or a vector.
  type RecallRow = Pick<TaskRecord, 'blocked_by' | 'id' | 'legacy_id' | 'parent'>;

  // The two halves of the match are asked SEPARATELY because they are indexed differently, and
  // together they replace a read of every archived row (1,149 of them, 24 ms) that existed only so
  // JS could run `text.includes` against each one.
  //
  // Half one — ids. A record id mention is a LITERAL substring of the text, so the text names its
  // own candidates: pull the `task:<id>` tokens out of it and look those up by primary key. That is
  // `FROM [task:a, task:b]`, 1.9 ms regardless of how large the archive grows, and it is spelled as
  // a literal list rather than `FROM $ids` because a narrow projection over a BOUND record array
  // throws `InternalError: Specify a database to use` on the 3.0.3 wasm engine the tests run.
  // (Strictly this is narrower than `includes` was: a text carrying `task:abcdef` no longer matches
  // a task whose whole id is `task:abc`. Ids are fixed-length 20-char, so that only ever fired as a
  // false positive.)
  const idTokens = [...new Set(text.match(/task:[A-Za-z0-9_]+/g) ?? [])];
  const byId =
    idTokens.length === 0
      ? []
      : ((
          await db.query<[RecallRow[]]>(
            `SELECT id, legacy_id, parent, blocked_by FROM [${idTokens.join(', ')}] ` +
              "WHERE state = 'archived'",
          )
        )[0] ?? []);

  // Half two — legacy ids. These CANNOT be recovered from the text (an old PROGRESS.md id has no
  // fixed shape), so the containment test goes the other way and runs in the database:
  // `string::contains($text, legacy_id)` with the text BOUND. The lead predicate is `legacy_id > ''`
  // rather than `!= NONE` — the positive form the `task_legacy` index can answer — so the pool is
  // "rows that carry a legacy id at all", which on the live store is zero rows in 1.8 ms.
  const [byLegacy] = await db.query<[RecallRow[]]>(
    'SELECT id, legacy_id, parent, blocked_by FROM task ' +
      "WHERE legacy_id > '' AND state = 'archived' AND string::contains($text, legacy_id)",
    { text },
  );

  const matchedById = new Map<string, RecallRow>();
  for (const t of [...byId, ...(byLegacy ?? [])]) matchedById.set(t.id.toString(), t);
  const matched = [...matchedById.values()];
  if (matched.length === 0) return [];

  const candidates = new Map<string, RecordId<'task'>>();
  for (const task of matched) {
    candidates.set(task.id.toString(), task.id);
    if (task.parent) candidates.set(task.parent.toString(), task.parent);
    for (const blockerId of task.blocked_by ?? []) candidates.set(blockerId.toString(), blockerId);
  }

  // Dependents from the REFERENCE index on `blocked_by`, not a `CONTAINSANY` scan: the membership
  // test cannot use an index and walks all 3,503 rows testing one array each (44.2 ms), while the
  // back-reference answers from the edge itself (2.9 ms) — same ids, verified over every blocker
  // the live table holds. One row per asked id, each carrying ITS dependents, hence the flatten.
  const matchedIds = matched.map(t => t.id);
  const [dependents] = await db.query<[RecordId<'task'>[][]]>(
    `SELECT VALUE <~(task FIELD blocked_by) FROM ${recordLiteralList('task', matchedIds)}`,
  );
  for (const id of (dependents ?? []).flat()) candidates.set(id.toString(), id);

  // Subtree by frontier — one indexed generation per level, instead of a whole-table `byParent`
  // index built to walk a handful of branches. Spelled as OR'd equalities, not `IN $ids` and not
  // `IN [literals]`: the planner cannot see through a bound record array to `task_parent` on
  // either engine, and 3.2.4 no longer indexes the literal `IN` form either (`recordEqualityOr`).
  // A frontier walk that table-scans per generation is the one thing this shape exists to avoid.
  let frontier = matchedIds;
  while (frontier.length > 0) {
    const generations = await db.query<RecordId<'task'>[][]>(
      recordEqualityOr('parent', 'task', frontier)
        .map(where => `SELECT VALUE id FROM task WHERE ${where};`)
        .join(''),
    );
    const children = generations.flat();
    const fresh = (children ?? []).filter(id => !candidates.has(id.toString()));
    for (const id of fresh) candidates.set(id.toString(), id);
    frontier = fresh;
  }

  // Active tasks never carry a countdown, so the `archived` test rides along on the write instead
  // of costing a second read of every candidate row.
  const [resetIds] = await db.query<[RecordId<'task'>[]]>(
    `UPDATE ${recordLiteralList('task', [...candidates.values()])} SET archive_counter = 100 ` +
      "WHERE state = 'archived' RETURN VALUE id",
  );
  return (resetIds ?? []).map(id => id.toString());
}

/** Unarchive — active tasks never carry a countdown, so the counter is cleared, not zeroed.
 * `started_at` goes with it: an archived row that still carries a stamp (one of the raw
 * state writes put it there) must not re-enter the pool claiming a run is under way.
 *
 * ADJUDICATED (y7zj3nj9lsk3yk7ea6mk): DEAD CODE, kept — and the pre-adjudication guess that this
 * was one of the two obvious GAPs was WRONG. Un-archiving IS already expressed:
 * `{"page":"state","task":"<id>","to":"open"}` runs `setTaskState`, whose archived→active arm
 * clears `archive_counter` to NONE for exactly this reason, so no page is missing.
 *
 * What survives the comparison is the `started_at` clause: `setTaskState` only clears the stamp
 * when it is LEAVING `in_progress`, so it would carry a stamp forward out of an archived row,
 * where this function clears it unconditionally. That state is unreachable through production
 * code (every archived write — `setTaskState`, `archiveAllDone`, schema.ts's flagged sweep —
 * already sets `started_at = NONE`), so it is a latent inconsistency, not a live bug. Kept as the
 * tested statement of that invariant rather than deleted, which is the only reason to keep it. */
export async function unarchive(db: Surreal, id: RecordId<'task'>): Promise<void> {
  await db.query("UPDATE $id SET state = 'open', archive_counter = NONE, started_at = NONE", {
    id,
  });
}

/**
 * The `move` page's write path — reparents a task (or un-parents it, when `newParent` is
 * `null`); the `group` page reuses it to reparent each child. Throws
 * `CycleError` when `newParent` is the task itself or one of its own descendants, which would
 * orphan the subtree in a cycle.
 */
export async function moveTask(
  db: Surreal,
  id: RecordId<'task'>,
  newParent: null | RecordId<'task'>,
  moveChildren = true,
): Promise<void> {
  if (newParent) {
    const subtreeIds = await collectSubtreeIds(db, id);
    if (subtreeIds.some(s => s.toString() === newParent.toString())) {
      throw new CycleError(id.toString(), newParent.toString());
    }
    await db.query('UPDATE $id SET parent = $newParent', { id, newParent });
  } else {
    await db.query('UPDATE $id SET parent = NONE', { id });
  }

  // If moveChildren is false, orphan the children (set parent to NONE)
  if (!moveChildren) {
    const children = await getChildren(db, id);
    for (const child of children) {
      await db.query('UPDATE $childId SET parent = NONE', { childId: child.id });
    }
  }
}

/**
 * Every descendant of `id` (excluding `id` itself), order unspecified — the `move` page's "will
 * also move its N children" confirm count and the `delete` page's impact preview both need this
 * same subtree size. Built from the already-exported `getChildren` rather than duplicating
 * `collectSubtreeIds`'s id-only walk, since both callers need full records (titles), not just ids.
 */
export async function getDescendants(db: Surreal, id: RecordId<'task'>): Promise<TaskRecord[]> {
  const children = await getChildren(db, id);
  let all: TaskRecord[] = [...children];
  for (const child of children) {
    all = all.concat(await getDescendants(db, child.id));
  }
  return all;
}

/**
 * Reverse lookup for `related_to`, mirroring `findBlockers`'s reverse-lookup shape — same only
 * working operator form on this build: `<~(table FIELD field)`.
 */
async function findRelated(db: Surreal, targetId: RecordId<'task'>): Promise<RecordId<'task'>[]> {
  const [rows] = await db.query<[{ related: RecordId<'task'>[] }[]]>(
    'SELECT <~(task FIELD related_to) AS related FROM $id',
    { id: targetId },
  );
  return rows?.[0]?.related ?? [];
}

/** Full task records for every task that cross-references `id` via `related_to` — the `delete`
 * page's impact preview ("K tasks with related_to → task:<id>"), mirroring `getBlockedBy` —
 * called from `runDelete` (step.ts) alongside it.
 *
 * ADJUDICATED (y7zj3nj9lsk3yk7ea6mk): GAP, same verdict and same consumer as `getBlockedBy` — the
 * impact preview its own first sentence describes was never built, so `delete` silently breaks
 * every `related_to` edge pointing at its target. Consumer page: `delete`. */
export async function getRelatedBy(db: Surreal, id: RecordId<'task'>): Promise<TaskRecord[]> {
  const relatedIds = await findRelated(db, id);
  const tasks: TaskRecord[] = [];
  for (const relatedId of relatedIds) {
    const task = await getTask(db, relatedId);
    if (task) tasks.push(task);
  }
  return tasks;
}

/**
 * The `depends` page's removal half — the symmetric write path to `addBlockers`: strips
 * `blockerIds` out of `id`'s
 * `blocked_by` (read-modify-write, same convention as `addBlockers`). An empty resulting array
 * just means the task is open again — blockedness is derived, nothing else to update (spec).
 */
export async function removeBlockers(
  db: Surreal,
  id: RecordId<'task'>,
  blockerIds: RecordId<'task'>[],
): Promise<TaskRecord> {
  const current = await getTask(db, id);
  if (!current) throw new Error(`removeBlockers: task ${id.toString()} not found`);

  const toRemove = new Set(blockerIds.map(b => b.toString()));
  const remaining = (current.blocked_by ?? []).filter(b => !toRemove.has(b.toString()));

  const [rows] = await db.query<[TaskRecord[]]>('UPDATE $id SET blocked_by = $blocked_by', {
    id,
    blocked_by: remaining,
  });
  const row = rows?.[0];
  if (!row) throw new Error(`removeBlockers: task ${id.toString()} not found`);
  return row;
}

/**
 * Informational cross-reference — appends `other` to `id`'s `related_to`
 * (read-modify-write, deduplicated, self-refs skipped), mirroring `addBlockers`'s conventions but
 * one-directional; `addRelated` below calls this twice to link both sides (spec: "`related_to +=
 * B`; `related_to += A`").
 */
async function appendRelated(
  db: Surreal,
  id: RecordId<'task'>,
  other: RecordId<'task'>,
): Promise<TaskRecord> {
  const current = await getTask(db, id);
  if (!current) throw new Error(`appendRelated: task ${id.toString()} not found`);
  if (other.toString() === id.toString()) return current;

  const existing = current.related_to ?? [];
  if (existing.some(r => r.toString() === other.toString())) return current;

  const [rows] = await db.query<[TaskRecord[]]>('UPDATE $id SET related_to = $related_to', {
    id,
    related_to: [...existing, other],
  });
  return rows?.[0] ?? current;
}

/** Links two tasks bidirectionally as cross-references — the `capture` page's duplicate "link"
 * verdict is the one page that writes them. */
export async function addRelated(
  db: Surreal,
  aId: RecordId<'task'>,
  bId: RecordId<'task'>,
): Promise<[TaskRecord, TaskRecord]> {
  const a = await appendRelated(db, aId, bId);
  const b = await appendRelated(db, bId, aId);
  return [a, b];
}

/**
 * Blocker-cycle detection (spec edge case "Block creates a cycle").
 *
 * ADJUDICATED (y7zj3nj9lsk3yk7ea6mk): NOT unreferenced — the "NO production caller today — the
 * `depends` page relies on the schema's own cycle refusal instead" claim this docblock used to
 * carry is stale, and the name it was audited under (`wouldCreateCycle`) never existed. The
 * `depends` page calls it directly (`step.ts`, guarded by `state.clear !== true` so only an ADD
 * is checked) and refuses the edge before writing. No verdict needed.
 *
 * Would adding `newBlockerId` to `taskId`'s `blocked_by` create a circular dependency? True iff
 * `newBlockerId` already (directly or transitively) depends on `taskId` via the `blocked_by`
 * graph — i.e. walking `newBlockerId`'s own blockers (and theirs, and so on) reaches `taskId`.
 * Scans the whole table once rather than N individual `getTask` round-trips (cheap at this scale,
 * matches `nextLeaf`/`counts`'s existing full-scan convention).
 */
export async function wouldCreateBlockCycle(
  db: Surreal,
  taskId: RecordId<'task'>,
  newBlockerId: RecordId<'task'>,
): Promise<boolean> {
  // BFS that fetches only the rows it REACHES, one level per round-trip, instead of loading the
  // whole table to walk a handful of edges. `FROM $ids` is a primary-key lookup of exactly the
  // frontier — `WHERE id IN $ids` is NOT the same thing and measured 39 ms against 0.5 ms, because
  // it degrades to a table scan with a membership filter.
  //
  // The projection stays `*`: `SELECT id, blocked_by FROM $ids` fails outright with "Specify a
  // database to use" (SurrealDB 3.0.0 — a narrowed projection over a record-array source), while
  // `SELECT *` over the same source is fine. `OMIT embedding` is what keeps the row cheap anyway.
  //
  // Blocker chains are a few links deep, so this is a few sub-millisecond queries against the 51 ms
  // the full read cost, and it no longer grows with the table.
  const targetKey = taskId.toString();
  const visited = new Set<string>();
  let frontier: RecordId<'task'>[] = [newBlockerId];

  while (frontier.length > 0) {
    // Cycle back onto the task being blocked ⇒ adding this edge closes a loop. Checked BEFORE the
    // fetch so `newBlockerId === taskId` is caught without a query, as the old queue-pop did.
    const fresh: RecordId<'task'>[] = [];
    for (const id of frontier) {
      const key = id.toString();
      if (key === targetKey) return true;
      if (visited.has(key)) continue;
      visited.add(key);
      fresh.push(id);
    }
    if (fresh.length === 0) return false;

    const [rows] = await db.query<[TaskRecord[]]>('SELECT * OMIT embedding FROM $ids', {
      ids: fresh,
    });
    frontier = (rows ?? []).flatMap(t => t.blocked_by ?? []);
  }
  return false;
}

export interface SetTaskStateResult {
  task: TaskRecord;
  /** Another task was already `in_progress` when this one was set to `in_progress` (spec: "Warns
   * if setting in_progress when another in_progress already exists"). The caller (the `state`
   * page) prints the warning; this helper only detects and still proceeds — a state set is a
   * manual override, never a hard block. */
  otherInProgress?: TaskRecord;
}

/**
 * The `state` page's write path. `archive_counter` is kept in lockstep with the `archived`
 * transition on either side (mirrors `archiveAllDone`'s and `unarchive`'s own counter writes,
 * per the schema invariant "active tasks never carry a countdown"): entering `archived` sets
 * `archive_counter = 100`; leaving it unsets the counter (`NONE`).
 *
 * A `priority` mark is lifted the moment a task lands on `done`: a finished task holding rank 0
 * would otherwise sit at the head of the standing order forever — dead weight every future
 * insertion has to be placed around. Every completion path (`complete`, the feedback short-circuit
 * in `answer`, a manual `state` toggle) shares this one write, so none of them can leave a corpse
 * behind. Any other state stores the mark untouched — a task pulled back to `open` keeps its
 * place in the queue, since that is not a completion.
 *
 * NOTE: there is no `'blocked'` state to set here — blockedness is DERIVED from `blocked_by`
 * (binding AGENTS.md invariant). Callers must route a "mark blocked" request through the
 * `depends` page instead of this helper.
 */
export async function setTaskState(
  db: Surreal,
  id: RecordId<'task'>,
  state: TaskState,
): Promise<SetTaskStateResult> {
  const before = await getTask(db, id);
  if (!before) throw new Error(`setTaskState: task ${id.toString()} not found`);

  let otherInProgress: TaskRecord | undefined;
  if (state === 'in_progress') {
    const current = await activeTask(db);
    if (current && current.id.toString() !== id.toString()) otherInProgress = current;
  }

  const setClauses = ['state = $state'];
  const params: Record<string, unknown> = { id, state };
  if (state === 'archived' && before.state !== 'archived') {
    setClauses.push('archive_counter = $archive_counter');
    params.archive_counter = 100;
  } else if (state !== 'archived' && before.state === 'archived') {
    setClauses.push('archive_counter = NONE');
  }
  if (state === 'in_progress') {
    // Liveness AX: stamp the start of this in-progress run so a later resuming session can judge
    // whether the previous one died (see TaskRecord.started_at).
    setClauses.push('started_at = time::now()');
  } else if (before.state === 'in_progress') {
    // Leaving in-progress — the run is over; the stamp must not outlive it.
    setClauses.push('started_at = NONE');
    // Research the run spawned has nobody left to read it.
    if (before.research?.some(r => r.state === 'running')) {
      setClauses.push('research = $research');
      params.research = before.research.map(r =>
        r.state === 'running' ? { ...r, state: 'abandoned' } : r,
      );
    }
  }
  if (state === 'done' && before.priority !== undefined) {
    // Lift the mark on completion — see the doc comment above.
    setClauses.push('priority = NONE');
  }
  if (before.deferred_until !== undefined || before.deferred_on !== undefined) {
    // Any state set ends a deferral: a start is the wait over, a user's move overrides it.
    setClauses.push('deferred_until = NONE', 'deferred_on = NONE', 'deferred_reason = NONE');
  }

  const [rows] = await db.query<[TaskRecord[]]>(`UPDATE $id SET ${setClauses.join(', ')}`, params);
  const row = rows?.[0];
  if (!row) throw new Error(`setTaskState: task ${id.toString()} not found`);
  if (state === 'archived') await stripArchivedBlockers(db, [id]);
  return { task: row, otherInProgress };
}

/**
 * The LIVE direct children of `parent` (or the live root tasks when `parent` is `null`),
 * `sort_order` ascending — the sibling set the `reorder` page renders and validates against.
 *
 * `state IN LIVE_STATES` is the load-bearing clause, and it is a narrowing of what this used to
 * return. `parent = NONE` alone matches 2,392 of the 3,503 tasks — nearly every task ever
 * captured is a root, and nearly all of them are done or archived — so the unfiltered root read
 * cost 255 ms and the page printed a 2,392-line ordered list nobody can act on. The sort is the
 * cost and it cannot be indexed away: a compound `DEFINE INDEX ... FIELDS parent, sort_order`
 * still plans `IndexScan > SortByKey > SelectProject` at 235 ms in SurrealDB 3.0.0, and neither
 * `NUMERIC` nor `COLLATE` changes that. The only fix is to ask for fewer rows, and the rows the
 * page has any business reordering are the live ones: 62 roots, 39 ms.
 *
 * `reorderSiblings` applies the SAME filter, so the two halves of the page agree on what the
 * sibling set is; a done or archived sibling keeps whatever `sort_order` it already had.
 *
 * The root case can't reuse `getChildren` (which queries `parent = $id` for a concrete record),
 * so both branches are spelled out here.
 */
export async function getSiblings(
  db: Surreal,
  parent: null | RecordId<'task'>,
): Promise<TaskRecord[]> {
  if (parent === null) {
    const [rows] = await db.query<[TaskRecord[]]>(
      `SELECT * OMIT embedding FROM task WHERE parent = NONE AND state IN ${LIVE_STATES} ` +
        'ORDER BY sort_order',
    );
    return rows ?? [];
  }
  const [rows] = await db.query<[TaskRecord[]]>(
    `SELECT * OMIT embedding FROM task WHERE parent = $id AND state IN ${LIVE_STATES} ` +
      'ORDER BY sort_order',
    { id: parent },
  );
  return rows ?? [];
}

/** Thrown by `reorderSiblings` when the provided id list doesn't exactly match the actual sibling
 * set (spec: "count matches exactly"; on mismatch the caller shows which ids were
 * missing from the answer and which were unknown, then offers retry). Ids are returned as
 * `RecordId`s, not pre-formatted strings — display formatting (short-id form) is the action
 * layer's job, not db.ts's. */
export class ReorderMismatchError extends Error {
  constructor(
    public readonly missing: RecordId<'task'>[],
    public readonly unknown: RecordId<'task'>[],
  ) {
    super(`reorderSiblings: mismatch — missing ${missing.length}, unknown ${unknown.length}`);
  }
}

/**
 * The `reorder` page's write path: validates `orderedIds` is EXACTLY the sibling set of `parent`
 * (per `getSiblings`) — same count, same members, in either order — then assigns
 * `sort_order = 0..n` following `orderedIds`'s order. Throws `ReorderMismatchError` (missing +
 * unknown ids) rather than partially applying anything on a mismatch.
 */
export async function reorderSiblings(
  db: Surreal,
  parent: null | RecordId<'task'>,
  orderedIds: RecordId<'task'>[],
): Promise<TaskRecord[]> {
  const siblings = await getSiblings(db, parent);
  const siblingKeys = new Set(siblings.map(s => s.id.toString()));
  const providedKeys = new Set(orderedIds.map(i => i.toString()));

  const missing = siblings.filter(s => !providedKeys.has(s.id.toString())).map(s => s.id);
  const unknown = orderedIds.filter(i => !siblingKeys.has(i.toString()));

  if (missing.length > 0 || unknown.length > 0) {
    throw new ReorderMismatchError(missing, unknown);
  }

  // ONE statement for the whole reorder, not one round-trip per sibling: the record list is the
  // UPDATE's target AND the source of each row's new position — `array::find_index` is exactly the
  // `i` the old sequential loop carried. Ordering by the new `sort_order` hands them back in the
  // order the caller asked for, which is what that loop's push order happened to give.
  //
  // LITERAL list on both sides (`recordLiteralList`), not `$ids`. A bound record array is opaque
  // to more than the index planner: `array::find_index([task:a, task:b], task:b)` returns 1, while
  // the identical `array::find_index($ids, task:b)` returns NONE — which the schema then rejects
  // as "Expected `int` but found `NONE`" rather than silently mis-ordering. `UPDATE $ids` is not
  // an option either ("Cannot execute UPDATE statement using value"), so the target is literal too.
  const list = recordLiteralList('task', orderedIds);
  const [updated] = await db.query<[TaskRecord[]]>(
    `SELECT * OMIT embedding FROM (UPDATE ${list} SET sort_order = array::find_index(${list}, id) ` +
      'RETURN AFTER) ORDER BY sort_order',
  );
  return updated ?? [];
}

/**
 * Group children under a BRAND NEW parent: inserts a new parent task (same `parent` as the
 * grouped children — the new parent slots in at their level, not above the whole tree) then
 * reparents every child under it via `moveTask` (no cycle risk: the new parent is freshly
 * created, never a descendant of any child). The same-parent HARD requirement (spec: "Move them
 * to the same parent first") is enforced here, not in a caller — this is the one write path for
 * grouping under a new parent, so it re-validates rather than trusting a future caller.
 *
 * CALLER STATUS (2026-09-04): the `group` page calls this whenever the request names NO existing
 * parent and supplies a new-parent draft instead (`ask` + `summary`); naming a `parent` still
 * loops `moveTask` directly (see `runGroup` in `step.ts`). The same-parent refusal below is what
 * that page renders — it is validated here, never re-validated there.
 */
export async function groupUnderNewParent(
  db: Surreal,
  childIds: RecordId<'task'>[],
  parentFields: Partial<TaskRecord> & { title: string; summary: string },
  options: InsertTaskOptions = {},
): Promise<TaskRecord> {
  if (childIds.length === 0) throw new Error('groupUnderNewParent: no children given');

  const children: TaskRecord[] = [];
  for (const id of childIds) {
    const child = await getTask(db, id);
    if (!child) throw new Error(`groupUnderNewParent: child ${id.toString()} not found`);
    children.push(child);
  }
  const firstParent = children[0].parent;
  if (!children.every(c => sameParent(c.parent, firstParent))) {
    throw new Error('groupUnderNewParent: children do not share the same parent');
  }

  const newParent = await insertTask(db, { ...parentFields, parent: firstParent }, options);
  for (const id of childIds) {
    await moveTask(db, id, newParent.id);
  }
  return newParent;
}

/** The `archive-done` page's write path: every `done` task → `state = 'archived'`,
 * `archive_counter = 100`
 * in one statement (spec: "sets state = 'archived', archive_counter = 100 on all done tasks").
 * `started_at = NONE` rides along for the same reason `setTaskState` clears it: a bulk statement
 * is still a state write, and an archived row must not keep a stamp from some earlier run. */
export async function archiveAllDone(db: Surreal): Promise<TaskRecord[]> {
  const [rows] = await db.query<[TaskRecord[]]>(
    "UPDATE task SET state = 'archived', archive_counter = 100, started_at = NONE WHERE state = 'done'",
  );
  await stripArchivedBlockers(
    db,
    (rows ?? []).map(t => t.id),
  );
  return rows ?? [];
}

/** The `expiring` page's "last-chance review" pool: archived tasks whose countdown has reached
 * (or passed) zero (spec "Root task completion trigger": "<=0 expiring"). NEVER deletes — the
 * reader decides, one at a time, via the `delete` page. */
export async function listExpiringTasks(db: Surreal): Promise<TaskRecord[]> {
  // `archive_counter > -1e308` is the query-side spelling of the old `!== undefined` guard, and it
  // is not redundant next to `<= 0`: an UNSET counter must not compare its way into the pool.
  const [rows] = await db.query<[TaskRecord[]]>(
    'SELECT * OMIT embedding FROM task ' +
      "WHERE state = 'archived' AND archive_counter > -1e308 AND archive_counter <= 0 ORDER BY id",
  );
  return rows ?? [];
}

/**
 * How many rows `listExpiringTasks` would return — the `expiring` page only ever asked that pool
 * for its SIZE (`expiredTasks.size`), so it gets a number instead of 1,148 rows it then threw
 * away. Same WHERE as the list above, deliberately: the pool decides its own membership and this
 * is the same membership test, counted by the database.
 */
export async function countExpiringTasks(db: Surreal): Promise<number> {
  const [rows] = await db.query<[{ n: number }[]]>(
    'SELECT count() AS n FROM task ' +
      "WHERE state = 'archived' AND archive_counter > -1e308 AND archive_counter <= 0 GROUP ALL",
  );
  return rows?.[0]?.n ?? 0;
}

/** How many tasks `listCountingDownTasks` is showing the head of — the page prints "N archived
 * task(s) … are counting down" and "… X more", and both are this number minus what it rendered.
 * Counted in the database; nothing is transferred but the integer. */
export async function countCountingDownTasks(db: Surreal): Promise<number> {
  const [rows] = await db.query<[{ n: number }[]]>(
    'SELECT count() AS n FROM task ' +
      "WHERE state = 'archived' AND archive_counter > -1e308 GROUP ALL",
  );
  return rows?.[0]?.n ?? 0;
}

/**
 * The PRE-warning pool `listExpiringTasks` cannot give — every archived task with a LIVE
 * countdown, not just the ones already at the end of it, sorted ascending so the closest to
 * deletion reads first (the task twin of `db/context.ts`'s `listCountingDownContexts`). A row
 * whose `archive_counter` is unset never ticks (`completeTask`'s decrement pass skips it) and is
 * therefore not in the pool. NEVER deletes: the countdown is announced here, and ended by hand.
 */
export async function listCountingDownTasks(db: Surreal, within: number): Promise<TaskRecord[]> {
  // `id` is a tie-break the JS sort never had: `Array.prototype.sort` is stable, but it was stable
  // over whatever order the unordered SELECT happened to return, so two rows sharing a counter
  // could swap between calls. Ordering in the query makes equal counters deterministic instead.
  //
  // `archive_counter <= $within` is what keeps this small, and it is a RANGE on the indexed
  // column, not a `LIMIT`. The distinction is the whole point: `LIMIT` would still make the
  // database sort all 1,148 archived-with-a-counter rows before discarding all but the head,
  // whereas the double-bounded range hands `SortByKey` only the rows that are genuinely near
  // expiry. Unbounded this read was 46 ms; bounded at the default horizon it is a few, and it
  // stays a few as the archive grows, which is the property a `LIMIT` does not give.
  const [rows] = await db.query<[TaskRecord[]]>(
    'SELECT * OMIT embedding FROM task ' +
      "WHERE state = 'archived' AND archive_counter > -1e308 AND archive_counter <= $within " +
      'ORDER BY archive_counter, id',
    { within },
  );
  return rows ?? [];
}

export interface StaleFormalLink {
  taskId: string;
  taskTitle: string;
  field: 'blocked_by' | 'related_to';
  staleId: string;
}

/** `h5` pass 1 (spec "Formal links": "query all `blocked_by` and `related_to` arrays, verify each
 * referenced record exists"). Only reachable via a direct DB edit bypassing db/tasks.ts — the
 * REFERENCE cascade prevents this happening through normal writes — but h5 is exactly the safety
 * net for that case (spec: "catches direct DB edits, e.g. via Surrealist"). */
export async function findStaleFormalLinks(db: Surreal): Promise<StaleFormalLink[]> {
  // Only rows that HAVE a formal link can carry a stale one, and only three columns of them are
  // read — 190 narrow rows instead of all 1,230 whole ones (46 ms vs 162 ms, measured). The two
  // `!= NONE` halves are not redundant with `!= []`: the arrays are `option<array<record<task>>>`,
  // so a row written before the field existed reads NONE, which is neither `[]` nor iterable.
  const [rows] = await db.query<[TaskRecord[]]>(
    'SELECT id, title, blocked_by, related_to FROM task ' +
      'WHERE (blocked_by != NONE AND blocked_by != []) OR (related_to != NONE AND related_to != [])',
  );
  const tasks = rows ?? [];

  // Which of the referenced ids EXIST, asked of the database as one primary-key lookup over the
  // referenced ids alone — not by materialising every task id in the table to diff against.
  // A ref whose text is not a well-formed `task:<token>` cannot be a record this package ever
  // wrote (only a direct DB edit can produce one — the case this sweep exists for), so it is
  // reported stale without being looked up; `recordLiteralList` would reject it anyway.
  const refs = [
    ...new Set(tasks.flatMap(t => [...(t.blocked_by ?? []), ...(t.related_to ?? [])].map(String))),
  ];
  const lookupIds = refs.filter(ref => TASK_RECORD_SHAPE.test(ref));
  const [found] =
    lookupIds.length === 0
      ? [[]]
      : await db.query<[RecordId<'task'>[]]>(
          `SELECT VALUE id FROM ${recordLiteralList('task', lookupIds)}`,
        );
  // A literal list is positional: an id with no row yields an EMPTY slot rather than being
  // skipped, so the nullish ones are dropped here — they are precisely the stale refs.
  const existingIds = new Set((found ?? []).filter(Boolean).map(id => id.toString()));

  const findings: StaleFormalLink[] = [];
  for (const task of tasks) {
    for (const field of ['blocked_by', 'related_to'] as const) {
      for (const ref of task[field] ?? []) {
        if (!existingIds.has(ref.toString())) {
          findings.push({
            taskId: task.id.toString(),
            taskTitle: task.title,
            field,
            staleId: ref.toString(),
          });
        }
      }
    }
  }
  return findings;
}

/** `h5` pass 1 fix: strips one stale id out of the named formal-link array (a plain filtered
 * rewrite — the REFERENCE cascade doesn't apply here since the target record is already gone). */
export async function removeStaleFormalLink(
  db: Surreal,
  taskId: string,
  field: 'blocked_by' | 'related_to',
  staleId: string,
): Promise<void> {
  const [rows] = await db.query<[TaskRecord[]]>('SELECT * FROM type::record($id)', { id: taskId });
  const task = rows?.[0];
  if (!task) return;
  const remaining = (task[field] ?? []).filter(ref => ref.toString() !== staleId);
  await db.query(`UPDATE type::record($id) SET ${field} = $remaining`, {
    id: taskId,
    remaining,
  });
}

export interface StaleTextMention {
  taskId: string;
  taskTitle: string;
  field: (typeof STALE_MENTION_FIELDS)[number];
  mention: string;
}

const TASK_MENTION_RE = /task:[a-z0-9]+/g;
/** Spec's `task:<id>` pattern has no analog for `legacy_id` mentions — the DDL's own comment
 * ("keeps text mentions of old ids resolvable") implies old ids get mentioned in prose the same
 * way, so this scan recognizes an equivalent `legacy:<token>` marker rather than an un-anchored
 * bare-token scan (which would false-positive on ordinary prose). Resolved ambiguity, matching
 * this file's existing convention of documenting such ADR-style judgment calls inline. */
const LEGACY_MENTION_RE = /legacy:[\w.-]+/g;

/** `h5` pass 2 (spec "Text body mentions": "scans ALL task text fields for substrings matching
 * `task:[a-z0-9]+`, checks each ID against DB" — plus the `legacy:<token>` convention above for
 * old-id mentions). Reuses the same field list as `scanStaleMentions`'s post-delete scan, but
 * scans the *whole* table proactively rather than for one just-deleted id. */
export async function findStaleTextMentions(db: Surreal): Promise<StaleTextMention[]> {
  // The substring test runs in SurrealDB, exactly as in `scanStaleMentions` above — one `CONTAINS`
  // per (field, marker) pair, OR-ed — so only rows that mention SOMETHING come back, and only the
  // six text columns plus the title of them. A row mentioning no id at all can produce no finding,
  // and that is almost the whole table: 80 rows of 1,230 here (42 ms against 162 ms).
  const markers = ['task:', 'legacy:'];
  const where = markers
    .map((_, i) => STALE_MENTION_FIELDS.map(f => `${f} CONTAINS $m${i}`).join(' OR '))
    .join(' OR ');
  const [rows] = await db.query<[TaskRecord[]]>(
    `SELECT id, title, ${STALE_MENTION_FIELDS.join(', ')} FROM task WHERE ${where}`,
    Object.fromEntries(markers.map((m, i) => [`m${i}`, m])),
  );
  const tasks = rows ?? [];

  // Existence is then asked only of the ids actually MENTIONED, never of the whole table: the
  // `task:` tokens by primary key, the `legacy:` ones against the indexed `legacy_id` column.
  const mentionedIds = new Set<string>();
  const mentionedLegacy = new Set<string>();
  for (const task of tasks) {
    for (const field of STALE_MENTION_FIELDS) {
      const value = task[field];
      if (typeof value !== 'string') continue;
      for (const m of value.match(TASK_MENTION_RE) ?? []) mentionedIds.add(m);
      for (const m of value.match(LEGACY_MENTION_RE) ?? [])
        mentionedLegacy.add(m.slice('legacy:'.length));
    }
  }
  const [foundIds, foundLegacy] = await db.query<[RecordId<'task'>[], string[]]>(
    (mentionedIds.size === 0
      ? 'SELECT VALUE id FROM [];'
      : `SELECT VALUE id FROM ${recordLiteralList('task', [...mentionedIds])};`) +
      'SELECT VALUE legacy_id FROM task WHERE legacy_id IN $legacy;',
    { legacy: [...mentionedLegacy] },
  );
  // `.filter(Boolean)`: a literal list is positional, so an id with no row comes back as an
  // empty slot rather than being skipped — which is exactly what makes the mention stale.
  const existingIds = new Set((foundIds ?? []).filter(Boolean).map(id => id.toString()));
  const existingLegacyIds = new Set(foundLegacy ?? []);

  const findings: StaleTextMention[] = [];
  for (const task of tasks) {
    for (const field of STALE_MENTION_FIELDS) {
      const value = task[field];
      if (typeof value !== 'string') continue;

      for (const mention of value.match(TASK_MENTION_RE) ?? []) {
        if (!existingIds.has(mention)) {
          findings.push({ taskId: task.id.toString(), taskTitle: task.title, field, mention });
        }
      }
      for (const mention of value.match(LEGACY_MENTION_RE) ?? []) {
        if (!existingLegacyIds.has(mention.slice('legacy:'.length))) {
          findings.push({ taskId: task.id.toString(), taskTitle: task.title, field, mention });
        }
      }
    }
  }
  return findings;
}

/** `h5` pass 2 fix: strips one stale mention substring out of the named text field. `title` can
 * never go empty (schema requires `string`, not `option<string>`) — if stripping the mention
 * would empty it, the field is left untouched rather than writing an invalid title. `options` is
 * forwarded to the `updateTaskFields` write, so a caller (a test) can supply a pre-computed
 * `embedding` and skip loading the real model — the same escape hatch every other write path
 * here already offers. */
export async function removeTextMention(
  db: Surreal,
  taskId: string,
  field: (typeof STALE_MENTION_FIELDS)[number],
  mention: string,
  options: UpdateTaskFieldsOptions = {},
): Promise<void> {
  const [rows] = await db.query<[TaskRecord[]]>('SELECT * FROM type::record($id)', { id: taskId });
  const task = rows?.[0];
  if (!task) return;
  const current = task[field];
  if (typeof current !== 'string') return;

  const stripped = current
    .split(mention)
    .join(' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (stripped === '' && field === 'title') return;
  const value = stripped === '' ? undefined : stripped;
  await updateTaskFields(db, task.id, { [field]: value } as Partial<TaskRecord>, options);
}

export interface TaskSearchResult {
  task: TaskRecord;
  similarity: number;
}

export interface SearchTasksOptions {
  /** Pre-computed query embedding — lets tests skip loading the real model. */
  embedding?: number[];
}

/**
 * Semantic search over the task table — the `search` page (spec "Find a task" → free text
 * search: "embeds query via Xenova, queries cosine similarity against all tasks... shows top 10
 * matches with score, regardless of state"). Mirrors `db/context.ts`'s `searchContext`
 * exactly: KNN candidate selection via the HNSW `<|K,COSINE|>` operator (`k` interpolated as a
 * literal internal integer, never user text — matches every existing `<|N,COSINE|>` call site),
 * exact score via `vector::similarity::cosine`.
 */
export async function searchTasks(
  db: Surreal,
  text: string,
  k = 10,
  options: SearchTasksOptions = {},
): Promise<TaskSearchResult[]> {
  const emb = options.embedding ?? (await embed(text));
  const kInt = Math.max(1, Math.trunc(k));
  const [rows] = await db.query<[(TaskRecord & { similarity: number })[]]>(
    `SELECT *, vector::similarity::cosine(embedding, $emb) AS similarity OMIT embedding FROM task
     WHERE embedding <|${kInt},COSINE|> $emb
     ORDER BY similarity DESC`,
    { emb },
  );

  return (rows ?? []).map(row => {
    const { similarity, ...task } = row;
    return { task: task as TaskRecord, similarity };
  });
}

/**
 * The shortest string that may be treated as a duplicate signal on its own.
 *
 * Containment is checked in BOTH directions (an existing title inside the new ask catches the
 * commonest real duplicate shape: the new ask is a longer restatement of a title already filed),
 * and without a floor the shorter side does all the work: a junk row titled "y", "a" or "Test" is
 * a substring of almost any sentence, so it gated every capture that happened to contain those
 * characters (measured 2026-09-04 — an archived task titled "y" refused the ask "Why does the
 * duplicate gate block on a one-character archived title"). Twelve characters is about two words:
 * long enough that containment in an unrelated ask stops being an accident, short enough to keep
 * real terse titles matching. The floor is on the CONTAINED side of each direction, which is
 * always the shorter one.
 */
export const MIN_DUPLICATE_TITLE_CHARS = 12;

/**
 * Find potential duplicate tasks by title similarity.
 * Returns tasks with similar titles (case-insensitive substring match, both directions, each
 * guarded by `MIN_DUPLICATE_TITLE_CHARS` so a junk short title cannot match everything).
 */
export async function findPotentialDuplicates(
  db: Surreal,
  title: string,
  limit = 5,
): Promise<TaskRecord[]> {
  const titleLower = title.toLowerCase();
  const [rows] = await db.query<[TaskRecord[]]>(
    `SELECT * OMIT embedding FROM task
     WHERE (
       (string::len($search) >= $minChars AND
         string::contains(string::lowercase(title), $search)) OR
       (string::len(title) >= $minChars AND
         string::contains($search, string::lowercase(title)))
     )
     ORDER BY title ASC
     LIMIT $limit`,
    { search: titleLower, limit, minChars: MIN_DUPLICATE_TITLE_CHARS },
  );
  return rows ?? [];
}

/**
 * The one row an identical capture would duplicate: same title, same summary, same verify.
 *
 * This is NOT the duplicate check (`findPotentialDuplicates` + the semantic search do that, and
 * both are deliberately bypassable). This is an idempotency guard for the re-SEND: a caller that
 * cannot tell whether its capture landed re-runs the same payload, and every documented way
 * THROUGH the duplicate gate — `duplicateAction:"create"`, `ignoreDuplicates:true` — then files a
 * second identical task (happened on tqo7n15jvhm85mp47ja0; the twin had to be found by search and
 * deleted). Exact equality only, so it can never block genuinely different work.
 *
 * `done`/`archived` rows are excluded on purpose: re-filing the same ask after it was finished is
 * rework, which is real new work. The semantic gate still surfaces those as candidates.
 */
export async function findTaskByExactAsk(
  db: Surreal,
  fields: { title: string; summary: string; verify?: string },
): Promise<TaskRecord | undefined> {
  const [rows] = await db.query<[TaskRecord[]]>(
    `SELECT * OMIT embedding FROM task
     WHERE title = $title AND summary = $summary AND state IN ${LIVE_STATES}
     ORDER BY created_at ASC, id ASC`,
    { title: fields.title, summary: fields.summary },
  );
  const want = fields.verify ?? '';
  return (rows ?? []).find(r => (r.verify ?? '') === want);
}

/**
 * Get non-done task summary for session exit verification.
 * Returns count of open/in-progress tasks to determine if safe to exit.
 */
export async function getSessionExitStatus(
  db: Surreal,
): Promise<{ canExit: boolean; openCount: number; inProgressCount: number; tasks: TaskRecord[] }> {
  // The COUNTS come from an aggregate, not from measuring an array the caller never sees. This
  // used to pull every open and in-progress row across the wire only to `.filter().length` two
  // numbers out of it and throw all but ten rows away.
  const [countRows] = await db.query<[{ n: number; state: TaskState }[]]>(
    "SELECT state, count() AS n FROM task WHERE state IN ['open', 'in_progress'] GROUP BY state",
  );
  const byState = new Map((countRows ?? []).map(r => [r.state, r.n]));
  const inProgressCount = byState.get('in_progress') ?? 0;
  const openCount = byState.get('open') ?? 0;

  // The DISPLAY rows come back already ranked and already capped. `exit_rank` is `sessionExitRank`
  // expressed in the query so `LIMIT 10` can be applied by the database — sorting after a slice is
  // too late, and slicing after a full read is the thing being removed. Still explicit ranks and
  // never a lexical `ORDER BY state`, for the reason `SessionExitRank` documents: 'open' sorts
  // after 'in_progress' descending, which pushed every in-progress task past the ten-item cap.
  // `OMIT` must follow the projections, aliases included — it is a clause, not a field.
  const [rows] = await db.query<[TaskRecord[]]>(
    `SELECT *, IF state = 'in_progress' THEN 0 ELSE 1 END AS exit_rank OMIT embedding FROM task
     WHERE state IN ['open', 'in_progress']
     ORDER BY exit_rank ASC, sort_order ASC
     LIMIT 10`,
  );
  return {
    canExit: inProgressCount + openCount === 0,
    openCount,
    inProgressCount,
    tasks: rows ?? [],
  };
}
