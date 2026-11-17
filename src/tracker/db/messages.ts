import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DateTime, RecordId, type Surreal } from 'surrealdb';
import type {
  MessageAcMet,
  MessageAuthor,
  MessageContextEntry,
  MessageRecord,
  TaskRecord,
  Timestamp,
} from './schema.ts';
import { msOf } from './schema.ts';
import { guideDirPath, hasGuideDir } from './guide-dir.ts';
import { readFindingSettings } from './settings.ts';
import { activeTask, LIVE_STATES, stripTablePrefix } from './tasks.ts';

/**
 * `message` table write/read helpers (schema.ts's "message table" section). Every user message
 * logged via `guide capture-message` (the UserPromptSubmit hook) lands here, kept verbatim and separate from any one task's `original`
 * field — `prev` chains every message ever logged into a single GLOBAL chronological linked
 * list (not scoped to a task), so one ask can fan out to N tasks that all link the SAME message
 * (`task.messages`), and one task can accumulate N messages over time as later asks correct or
 * refine it.
 */

/**
 * The current head of the global message chain — the message no other message's `prev` points
 * at, or `null` if none exist yet. The chain itself is the source of truth: `created_at` DESC
 * alone is NOT sufficient, because two awaited inserts can land within the same millisecond
 * (observed in tests) and then tie-break arbitrarily — which would both mis-order recency
 * listings and corrupt the next insert's `prev`. The `ORDER BY` remains only as a tie-break if
 * the chain ever has multiple heads (corruption that no current flow can produce).
 *
 * "No message's `prev` points at me" is asked of the REFERENCE index on `message.prev`
 * (schema.ts: `REFERENCE ON DELETE UNSET`), not as a `NOTINSIDE (SELECT VALUE prev …)`
 * subquery. The subquery form is CORRELATED — it re-runs the inner scan once per candidate
 * row, which measured **21.3 s** on a 2,245-message store; the back-reference form answers
 * the same thing in **28 ms**. (Hoisting the subquery into a `LET` also fixes the blow-up —
 * 275 ms — but still materialises every taken `prev`.) Verified identical answers on the
 * pinned 3.2.4 daemon and on @surrealdb/wasm 3.0.3 `mem://`.
 */
export async function latestMessage(db: Surreal): Promise<MessageRecord | null> {
  const [rows] = await db.query<[MessageRecord[]]>(
    'SELECT * FROM message WHERE array::len(<~(message FIELD prev)) = 0 ' +
      'ORDER BY created_at DESC, id DESC LIMIT 1',
  );
  return rows?.[0] ?? null;
}

/**
 * Inserts a new message, chaining `prev` to whatever is currently the global-latest message
 * (omitted entirely — never written as `null` — when this is the very first message; NULL ≠
 * NONE, same convention as `db/tasks.ts`/`db/context.ts`). `context` (optional): shared context
 * captured with the message (IDE selections — see `extractMessageContext` below); omitted from
 * the row entirely when absent/empty.
 */
export async function insertMessage(
  db: Surreal,
  text: string,
  context?: MessageContextEntry[],
  author: MessageAuthor = 'user',
  taskContext?: RecordId<'task'>,
  finding?: { kind: FindingKind; approved: boolean },
): Promise<MessageRecord> {
  const prev = await latestMessage(db);
  const setClauses = ['text = $text', 'author = $author'];
  const params: Record<string, unknown> = { text, author };
  if (finding) {
    setClauses.push('finding_kind = $finding_kind');
    params.finding_kind = finding.kind;
    if (finding.approved) setClauses.push('approved_at = time::now()');
  }
  if (prev) {
    setClauses.push('prev = $prev');
    params.prev = prev.id;
  }
  if (context && context.length > 0) {
    setClauses.push('context = $context');
    params.context = context;
  }
  if (taskContext) {
    setClauses.push('task_context = $task_context');
    params.task_context = taskContext;
  }
  const [rows] = await db.query<[MessageRecord[]]>(
    `CREATE message SET ${setClauses.join(', ')}`,
    params,
  );
  const row = rows?.[0];
  if (!row) throw new Error('insertMessage: CREATE returned no row');
  return row;
}

/**
 * Marks a message processed — triaged into TODOs, or explicitly judged no-work (spec message
 * lifecycle, gate 1). Idempotent, first triage wins: an already-set `processed_at` is never
 * overwritten, so the timestamp always records the FIRST triage.
 */
export async function markMessageProcessed(
  db: Surreal,
  messageId: RecordId<'message'>,
): Promise<void> {
  await db.query('UPDATE $id SET processed_at = time::now() WHERE processed_at = NONE', {
    id: messageId,
  });
}

/**
 * Marks a message addressed — the EXPLICIT fulfillment verdict (spec message lifecycle, gate 2):
 * either the completion-time "request fulfilled in full? → y" check, or the `fulfillment` page's
 * no-work verdict. Addressed implies processed, so both timestamps are set (each idempotently —
 * first verdict wins, same as `markMessageProcessed`). Never called by any derivation — the
 * all-linked-tasks-done condition only TRIGGERS the check, it never writes this field.
 */
export async function markMessageAddressed(
  db: Surreal,
  messageId: RecordId<'message'>,
): Promise<void> {
  // Both idempotent guards in ONE round-trip (same one-call pattern as `appendMessageToTask`).
  await db.query(
    `UPDATE $id SET processed_at = time::now() WHERE processed_at = NONE;
     UPDATE $id SET addressed_at = time::now() WHERE addressed_at = NONE;`,
    { id: messageId },
  );
}

/**
 * Every EARLIER message with this exact text from the same author, oldest first.
 *
 * Byte equality on (text, author), the same shape capture-time dedupe used before the 2026-09-20
 * ruling retired it (see `captureMessage`) — as a READER, which is all it ever should have been. It shows a triage run what the identical earlier arrivals were dispositioned as,
 * so the same body cannot collect two different verdicts by accident — it never collapses
 * anything itself, because a bare word means whatever the message above it asked.
 */
export async function findIdenticalMessages(
  db: Surreal,
  message: MessageRecord,
): Promise<MessageRecord[]> {
  const author = message.author ?? 'user';
  const authorClause =
    author === 'user' ? "(author = NONE OR author = 'user')" : 'author = $author';
  const [rows] = await db.query<[MessageRecord[]]>(
    `SELECT * FROM message
     WHERE text = $text AND ${authorClause} AND id != $self AND created_at < $created
     ORDER BY created_at ASC, id ASC`,
    { text: message.text, author, self: message.id, created: message.created_at },
  );
  return rows ?? [];
}

/**
 * Records that `messageId` repeats `originalId`, and takes it out of the triage queue.
 *
 * The row is KEPT — a re-ask is information (the user said it twice) and `prev` must stay an
 * unbroken chain — so what is written is a link plus the two lifecycle stamps. Addressed as well
 * as processed, deliberately: the copy demands no fulfillment verdict of its own, the message it
 * points at owes that.
 */
export async function markMessageDuplicateOf(
  db: Surreal,
  messageId: RecordId<'message'>,
  originalId: RecordId<'message'>,
): Promise<void> {
  await db.query('UPDATE $id SET duplicate_of = $original', {
    id: messageId,
    original: originalId,
  });
  await markMessageAddressed(db, messageId);
}

/**
 * The CAPTURE door: insert a message. Every one of them, including a body that repeats an earlier
 * one word for word.
 *
 * USER RULING, 2026-09-20 (task ldc6lx9zrguiyvkbdo3i, option (a)): EVERY MESSAGE IS REAL WORK.
 * This door used to collapse a verbatim repeat of 60+ characters from the same author — the row
 * was written, then linked and dispositioned, so the queue depth did not grow. Measured against
 * the live store before the ruling: of 206 such repeats, 194 were seconds apart (sweep races: one
 * sentence arriving 9 times in 64 seconds) but the rest were genuine re-asks at 57 minutes, 3.5
 * hours and 6.8 hours, and the autonomous loop's own timer prompts repeat verbatim at 26 minutes
 * and longer. No length or time rule separates those, and the cost of the two mistakes is not
 * symmetric: a duplicated triage item is noise a triage run disposes of in one call, while a
 * swallowed re-ask is the user saying something twice and being answered never.
 *
 * Claude-authored rows are cheap for the same reason they always were: every queue reader here
 * filters `author != 'claude'`, so a self-authored note is never triage work to begin with (157
 * of those 206 repeats were Claude's own status lines, and collapsing them changed no queue).
 *
 * `duplicate_of` survives the ruling, written by ONE caller only: the triage page's `covered_by`
 * exit, where a human-driven run has decided this message repeats that one.
 *
 * Both live capture paths go through here (`guide capture-message` / the UserPromptSubmit hook,
 * and the transcript sweep).
 */
export async function captureMessage(
  db: Surreal,
  text: string,
  context?: MessageContextEntry[],
  author: 'claude' | 'user' = 'user',
  taskContext?: RecordId<'task'>,
): Promise<MessageRecord> {
  return insertMessage(db, text, context, author, taskContext);
}

/**
 * THE `capture-message` RULES, for every door that files words the user typed: the CLI and the
 * board's capture box, which calls it on the folder's own connection so the words land in the
 * folder they were typed in. A harness notification is skipped (`not-user-words`), the IDE's own
 * chatter is stripped, and what is left with no words in it is skipped (`content-free`); the rest
 * is filed against the active task, if any.
 */
export async function captureUserWords(
  db: Surreal,
  text: string,
): Promise<
  | { skipped: 'content-free' | 'not-user-words' }
  | { message: MessageRecord; active: null | TaskRecord }
> {
  if (isNonUserPrompt(text)) return { skipped: 'not-user-words' };
  const words = stripIdeNoise(text);
  if (isContentFreePrompt(words)) return { skipped: 'content-free' };
  const active = await activeTask(db);
  return { message: await captureMessage(db, words, undefined, 'user', active?.id), active };
}

/**
 * The GUIDANCE door: words the user wrote on the Harness Guidance tab as standing guidance for
 * agents. Captured like any user message, so triage is woken for it, and flagged so the triage page
 * asks the worker to split it into topic-index entries — tag, title and rule — itself.
 * `agentPlaces` = the user left where each entry applies to the agent: its page explains placement.
 */
export async function captureGuidance(
  db: Surreal,
  text: string,
  scope: string[] = [],
  agentPlaces = false,
): Promise<MessageRecord> {
  const message = await insertMessage(db, text);
  const [rows] = await db.query<[MessageRecord[]]>(
    `UPDATE $id SET guidance = true${scope.length > 0 ? ', guidance_scope = $scope' : ''}${
      agentPlaces ? ', guidance_agent_places = true' : ''
    } RETURN AFTER`,
    { id: message.id, scope },
  );
  return rows?.[0] ?? message;
}

/** What a parked finding reports — the vocabulary the user's capture policy is written against. */
export const FINDING_KINDS = ['bug', 'failing-test', 'leftover', 'improvement', 'other'] as const;
export type FindingKind = (typeof FINDING_KINDS)[number];

/**
 * The PARK door: a worker files something it found that is NOT its task's work — a bug, a failing
 * test, uncommitted leftovers, an improvement — as a Claude message (`author = 'agent'`). It is
 * held out of the triage queue until the user approves it, unless the user turned autoaccept on,
 * in which case it is approved on arrival and triaged like any user message.
 */
export async function parkFinding(
  db: Surreal,
  text: string,
  kind: FindingKind,
  taskContext?: RecordId<'task'>,
): Promise<MessageRecord & { folded?: true }> {
  // Audit issue 10: the supervisor parked one "worker spawn ENOENT" report five times. A report
  // identical to one triage has not consumed yet (waiting, held, or autoaccepted) folds into it;
  // once processed, a repeat files anew.
  const [same] = await db.query<[MessageRecord[]]>(
    `SELECT * FROM message WHERE author = 'agent' AND processed_at = NONE AND finding_kind = $kind AND string::trim(text) = $text LIMIT 1`,
    { kind, text: text.trim() },
  );
  if (same?.[0]) return { ...same[0], folded: true };
  const { autoaccept } = await readFindingSettings(db);
  return insertMessage(db, text, undefined, 'agent', taskContext, { kind, approved: autoaccept });
}

/** A parked finding the user has not decided yet — waiting, or on hold. */
const UNDECIDED_FINDING_WHERE = "author = 'agent' AND approved_at = NONE AND processed_at = NONE";

/** A parked finding still waiting for the user's approval: undecided and not on hold. */
const PARKED_FINDING_WHERE = `${UNDECIDED_FINDING_WHERE} AND finding_held_at = NONE`;

/** Every parked finding still waiting for the user's approval, oldest first. */
export async function listParkedFindings(db: Surreal): Promise<MessageRecord[]> {
  const [rows] = await db.query<[MessageRecord[]]>(
    `SELECT * FROM message WHERE ${PARKED_FINDING_WHERE} ORDER BY created_at ASC, id ASC`,
  );
  return rows ?? [];
}

/** Every finding the user put on hold, oldest first. */
export async function listHeldFindings(db: Surreal): Promise<MessageRecord[]> {
  const [rows] = await db.query<[MessageRecord[]]>(
    `SELECT * FROM message WHERE ${UNDECIDED_FINDING_WHERE} AND finding_held_at != NONE ORDER BY created_at ASC, id ASC`,
  );
  return rows ?? [];
}

/** A waiting finding as the board paints it: the row plus the one-liner of the task it was found
 *  during, resolved in the same read. */
export interface ParkedFindingRow {
  id: RecordId<'message'>;
  text: string;
  finding_kind?: string;
  /** Set = the user put it on hold (`holdFinding`). */
  finding_held_at?: Timestamp;
  /** The user's own context on it (`editFinding`). */
  finding_note?: string;
  task_context?: RecordId<'task'>;
  task_summary?: string;
  task_title?: string;
  created_at?: Timestamp;
}

/** The board's read of the undecided findings (`readBoard`) — waiting and on hold — oldest first. */
export const PARKED_FINDINGS_QUERY =
  'SELECT id, text, finding_kind, finding_held_at, finding_note, task_context, task_context.summary AS task_summary, ' +
  `task_context.title AS task_title, created_at FROM message WHERE ${UNDECIDED_FINDING_WHERE} ` +
  'ORDER BY created_at ASC, id ASC';

/** A finding that has left the waiting list — approved into triage, or dismissed — as the board's
 *  audit list paints it. `resolved_at` is when that happened: `approved_at`, else `processed_at`. */
export interface ResolvedFindingRow extends ParkedFindingRow {
  approved_at?: Timestamp;
  /** Set once triage consumed it (or it was dismissed) — an approval can no longer be reversed. */
  processed_at?: Timestamp;
  triage_started_at?: Timestamp;
  verdict_reason?: string;
  resolved_at: Timestamp;
}

/** How many decided findings the board reads back. The webview keeps only the ones decided since
 *  it last reloaded, so this bounds a long-lived tracker's history, not one session's decisions. */
export const RESOLVED_FINDINGS_LIMIT = 100;

/** The board's read of the decided findings (`readBoard`), newest decision first. */
export const RESOLVED_FINDINGS_QUERY =
  'SELECT id, text, finding_kind, finding_note, task_context, task_context.summary AS task_summary, ' +
  'task_context.title AS task_title, created_at, approved_at, processed_at, triage_started_at, ' +
  'verdict_reason, ' +
  '(approved_at ?? processed_at) AS resolved_at FROM message ' +
  "WHERE author = 'agent' AND (approved_at != NONE OR processed_at != NONE) " +
  `ORDER BY resolved_at DESC LIMIT ${RESOLVED_FINDINGS_LIMIT}`;

/**
 * The user approves a parked finding: it enters the triage queue, and the write itself wakes the
 * triage supervisor's LIVE SELECT on `message`. A held finding may be approved too; the hold goes.
 * Returns false when the row is not an undecided finding (already approved, dismissed, or not a
 * finding at all) — nothing is written.
 */
export async function approveFinding(db: Surreal, id: RecordId<'message'>): Promise<boolean> {
  const [rows] = await db.query<[MessageRecord[]]>(
    `UPDATE $id SET approved_at = time::now(), finding_held_at = NONE WHERE ${UNDECIDED_FINDING_WHERE} RETURN AFTER`,
    { id },
  );
  return (rows ?? []).length > 0;
}

/**
 * The user dismisses a parked finding: it leaves the queue for good with a user verdict, so the
 * row stays auditable and is never mistaken for one consumed without a verdict. Same return
 * contract as `approveFinding`.
 */
export async function dismissFinding(
  db: Surreal,
  id: RecordId<'message'>,
  reason?: string,
): Promise<boolean> {
  const [rows] = await db.query<[MessageRecord[]]>(
    `UPDATE $id SET processed_at = time::now(), addressed_at = time::now(), verdict_by = 'user', verdict_reason = $reason, finding_held_at = NONE WHERE ${UNDECIDED_FINDING_WHERE} RETURN AFTER`,
    { id, reason: reason || undefined },
  );
  return (rows ?? []).length > 0;
}

/**
 * The user reverses an approval: the finding leaves the triage queue and waits for a decision
 * again. Only while triage has not processed it and no live triage checkout holds it — a finding
 * triage already turned into a task, or is reading right now, is not taken back. Drops any stale
 * checkout with it. Returns false (nothing written) when refused.
 */
export async function disapproveFinding(
  db: Surreal,
  id: RecordId<'message'>,
  leaseMs: number = TRIAGE_LEASE_MS,
): Promise<boolean> {
  const stale = new Date(Date.now() - leaseMs);
  const [rows] = await db.query<[MessageRecord[]]>(
    `UPDATE $id SET approved_at = NONE, triage_lane = NONE, triage_started_at = NONE
     WHERE author = 'agent' AND approved_at != NONE AND processed_at = NONE
       AND (triage_started_at = NONE OR triage_started_at < $stale)
     RETURN AFTER`,
    { id, stale },
  );
  return (rows ?? []).length > 0;
}

/**
 * The user puts a waiting finding ON HOLD: out of the waiting list, still out of the triage queue
 * (it has no `approved_at`), and not dismissed. False when it was not waiting.
 */
export async function holdFinding(db: Surreal, id: RecordId<'message'>): Promise<boolean> {
  const [rows] = await db.query<[MessageRecord[]]>(
    `UPDATE $id SET finding_held_at = time::now() WHERE ${PARKED_FINDING_WHERE} RETURN AFTER`,
    { id },
  );
  return (rows ?? []).length > 0;
}

/** The user takes a finding off hold: it waits for a decision again. False when it was not held. */
export async function unholdFinding(db: Surreal, id: RecordId<'message'>): Promise<boolean> {
  const [rows] = await db.query<[MessageRecord[]]>(
    `UPDATE $id SET finding_held_at = NONE WHERE ${UNDECIDED_FINDING_WHERE} AND finding_held_at != NONE RETURN AFTER`,
    { id },
  );
  return (rows ?? []).length > 0;
}

/**
 * The user rewrites an undecided finding's text and/or sets the context they add to it (an empty
 * `note` clears it). Only while it is undecided — waiting or on hold — so triage never reads words
 * that changed under it; an approval is taken back first. False (nothing written) otherwise.
 */
export async function editFinding(
  db: Surreal,
  id: RecordId<'message'>,
  change: { text?: string; note?: string },
): Promise<boolean> {
  const sets: string[] = [];
  if (change.text !== undefined) sets.push('text = $text');
  if (change.note !== undefined) sets.push('finding_note = $note');
  if (sets.length === 0) return false;
  const [rows] = await db.query<[MessageRecord[]]>(
    `UPDATE $id SET ${sets.join(', ')} WHERE ${UNDECIDED_FINDING_WHERE} RETURN AFTER`,
    { id, text: change.text, note: change.note || undefined },
  );
  return (rows ?? []).length > 0;
}

/**
 * Records the triage AC board on the message, so the board is stated ONCE per message instead of
 * being retyped on every triage call. LAST WRITE WINS (unlike the first-touch lifecycle stamps):
 * a triage run legitimately revises its own board — splitting an AC in two, rewording one — and
 * the newest statement is the board the run is working from.
 *
 * Never called with an empty array: `acs: []` is the zero-work claim, and persisting it would
 * leave a later acs-less call reading back a board that says "this message demands nothing".
 * Absence stays the only encoding of "never stated", which is what the AC-first gate reads.
 */
export async function saveMessageAcs(
  db: Surreal,
  messageId: RecordId<'message'>,
  acs: string[],
): Promise<void> {
  await db.query('UPDATE $id SET acs = $acs', { id: messageId, acs });
}

/**
 * Records read-only MET citations on a message: AC `ac` of its board was delivered by `task`,
 * which was already done/archived when the verdict was given (`MessageAcMet`). The ONE per-AC
 * verdict this table persists, and the reason the fulfillment board can tell judged-and-met apart
 * from never-judged — everything else about resolution is recomputed from the current call.
 *
 * A citation is a CITATION: nothing is written to the cited task (no AC appended, no state
 * change), which is the whole difference from the link half of the same verdict. Last write wins
 * PER AC — a re-verdict on the same AC replaces its citation instead of stacking a second one —
 * and other ACs' citations are preserved, so one message can accumulate them one call at a time.
 *
 * `?? []` on the read is load-bearing, not defensive noise: `DEFINE FIELD` does NOT backfill, so
 * every message row written before `ac_met` existed reads the field back as NONE, and a blind
 * spread of it would throw on exactly the rows an upgraded store is full of.
 */
export async function recordMessageAcMet(
  db: Surreal,
  messageId: RecordId<'message'>,
  entries: { ac: number; task: RecordId<'task'> }[],
): Promise<void> {
  const [rows] = await db.query<[MessageRecord[]]>('SELECT * FROM $id', { id: messageId });
  const current = rows?.[0]?.ac_met ?? [];
  const at = new DateTime();
  const replaced = new Set(entries.map(e => e.ac));
  const next: MessageAcMet[] = [
    ...current.filter(c => !replaced.has(c.ac)),
    ...entries.map(e => ({ ac: e.ac, task: e.task, at })),
  ].sort((a, b) => a.ac - b.ac);
  await db.query('UPDATE $id SET ac_met = $ac_met', { id: messageId, ac_met: next });
}

/**
 * Records WHY the fulfillment verdict was reached (`MessageRecord.verdict_reason`) — the verdict's
 * own prose, about the verdict AS A WHOLE and not about one criterion. Written by both verdict
 * sides, because a substance-over-literal-wording judgement is exactly as invisible on a green as
 * on a mixed one, and `acVerdicts` (the true side's only per-AC field) is refused outright on a
 * false verdict, so a per-entry note would exist on one shape only.
 *
 * ONE `UPDATE`, LAST WRITE WINS: a re-verdict states its own reasoning, and the newest verdict is
 * the one the record should explain. The caller trims and refuses an empty string, so nothing here
 * can store a rationale that says nothing.
 */
export async function recordMessageVerdictReason(
  db: Surreal,
  messageId: RecordId<'message'>,
  reason: string,
): Promise<void> {
  await db.query('UPDATE $id SET verdict_reason = $reason', { id: messageId, reason });
}

/**
 * Records WHICH LANE gave the verdict (`MessageRecord.verdict_by`) — the `role` of the call that
 * dispositioned the message, or `"unstated"` when it named none.
 *
 * MEASURED 2026-09-09 (task 2lbdtfvslfwx6cmsge1u): a zero-work verdict wrote nothing but
 * `processed_at` + `addressed_at`, which every other consuming path writes too, so the row of a
 * message legitimately dispositioned carried no field distinguishing it from the row of one
 * destroyed without triage. Two genuine user messages were reasoned about for three passes on
 * that basis. Written ONLY where a verdict was actually given, so ABSENCE keeps meaning "left the
 * queue with no verdict" — a default would erase the distinction this field exists to make.
 */
export async function recordMessageVerdictBy(
  db: Surreal,
  messageId: RecordId<'message'>,
  lane: string,
): Promise<void> {
  await db.query('UPDATE $id SET verdict_by = $lane', { id: messageId, lane });
}

/**
 * Marks a message NOT processed — reverses `markMessageProcessed` / a no-work verdict so the
 * message re-enters the unprocessed pool (the `retriage` page). Clears BOTH lifecycle timestamps:
 * addressed implies processed, so a message cannot stay addressed while awaiting re-triage.
 *
 * There is no batch-selection reader beside this write path, deliberately. ADJUDICATED
 * (y7zj3nj9lsk3yk7ea6mk, twelfth case): `listUnlinkedProcessedMessages` — every processed USER
 * message linked to ZERO tasks, oldest first — was DEAD CODE and is REMOVED here. Grep over the
 * whole package found its only occurrence to be its own definition: no production caller, and no
 * test either, so nothing it uniquely stated survived it. The operation it would have fed, "put
 * every no-work-triaged message back", is ALREADY EXPRESSED: `retriage` takes an ARRAY —
 * `{"page":"retriage","messages":["<id>",...],"confirm":true}` (`parseMessageRefList`,
 * all-or-nothing, confirm-gated) — so only the automatic SELECTION was missing, and that is
 * exactly the part a verdict has to make by hand. Auto-selecting it is also the one shape the
 * FIFO discipline exists to prevent: the unprocessed pool GATES all task work while non-empty
 * (`listUnprocessedMessages`), so a bulk reset of messages already judged no-work turns a
 * bad-triage recovery into a global work stoppage and makes "unprocessed" stop meaning "not yet
 * judged". Nor was it a diagnostic gap — zero linked tasks is a legitimate TERMINAL state of a
 * no-work verdict, not an anomaly, and gate 2's real anomaly set has its own reader in
 * `listUnaddressedMessages`. Its `(author = NONE OR author != 'claude')` NONE-tolerance clause
 * (`DEFINE FIELD` does not backfill) is not lost with it: `listUnprocessedMessages`,
 * `countUnprocessedMessages` and `listUnaddressedMessages` below all still carry it.
 */
export async function markMessageUnprocessed(
  db: Surreal,
  messageId: RecordId<'message'>,
): Promise<void> {
  await db.query('UPDATE $id SET processed_at = NONE, addressed_at = NONE', { id: messageId });
}

/**
 * Every message not yet triaged (`processed_at = NONE`), oldest first — the "unprocessed" set
 * (spec message lifecycle, gate 1): persisted (usually by the UserPromptSubmit hook via `guide
 * capture-message`) but not yet turned into TODOs or judged no-work. This set gates the role-less
 * router: no task work is offered while it is non-empty (a `"role":"task"` worker is exempt — it
 * drains the task pool in parallel). `ORDER BY created_at ASC, id ASC` is explicit — SELECT
 * without ORDER BY has no guaranteed order, and `created_at` alone is not a total order either:
 * `time::now()` resolves to milliseconds, so two messages captured inside one millisecond share
 * the key. `id` breaks that tie so the same rows always come back in the same order; ids are
 * random, so it does NOT recover which of two same-millisecond rows was captured first (nothing
 * stored can — that is what `prev` is for).
 */
/**
 * THE TRIAGE QUEUE, stated once for every reader of it (the list, both counts). A message is
 * queued while it is untriaged, is not one of Claude's own transcript statements, and — when a
 * worker PARKED it (`author = 'agent'`) — once the user has approved it (`approved_at`). A parked
 * finding waiting for approval is therefore neither triage work nor a gate on task work.
 */
export const TRIAGE_QUEUE_WHERE =
  "processed_at = NONE AND (author = NONE OR author != 'claude') AND (author != 'agent' OR approved_at != NONE) AND user_hold_at = NONE";

export async function listUnprocessedMessages(db: Surreal): Promise<MessageRecord[]> {
  // USER messages only (spec Provenance): Claude notes are AX annotations, never asks — they
  // must not clutter the list or trip the no-start gate. `author = NONE` (pre-field rows) counts
  // as user.
  const [rows] = await db.query<[MessageRecord[]]>(
    `SELECT * FROM message WHERE ${TRIAGE_QUEUE_WHERE} ORDER BY created_at ASC, id ASC`,
  );
  return rows ?? [];
}

export const UNPROCESSED_COUNT_QUERY =
  // GROUP ALL is required: without it SurrealDB returns one row per match (each count = 1),
  // so reading row 0 silently caps the tally at 1.
  `SELECT count() as count FROM message WHERE ${TRIAGE_QUEUE_WHERE} GROUP ALL`;

/** User messages triaged but not yet judged fulfilled — `listUnaddressedMessages`' set, counted. */
export const UNFULFILLED_COUNT_QUERY =
  "SELECT count() as count FROM message WHERE processed_at != NONE AND addressed_at = NONE AND transferred_at = NONE AND (author = NONE OR author != 'claude') GROUP ALL";

/** ALL-TIME count of fulfilled user messages; the board turns rises in it into "this session". */
export const FULFILLED_COUNT_QUERY =
  "SELECT count() as count FROM message WHERE addressed_at != NONE AND (author = NONE OR author != 'claude') GROUP ALL";

export async function countUnprocessedMessages(db: Surreal): Promise<number> {
  const [result] = await db.query<[{ count: number }[]]>(UNPROCESSED_COUNT_QUERY);
  return result?.[0]?.count ?? 0;
}

/** The line a requeued message carries back into triage (`MessageRecord.requeue_reason`). */
export const UNTASKED_REQUEUE_REASON =
  'Back in triage: this message has acceptance criteria but no task is linked to it, so none of its work was ever filed. Give each criterion a task (extract or link), or close it with an explicit zero-work verdict.';

/**
 * A MESSAGE WITH CRITERIA BUT NO LINKED TASK IS NOT TRIAGED (user ruling on pux2jx0frv4sundf1k9s).
 * Finds every processed user message that carries an AC board, links no task in any state, and was
 * not dispositioned on purpose — a zero-work verdict (`verdict_by`, written by that verdict alone)
 * or a duplicate (`duplicate_of`) — and puts it back in the triage queue with
 * `UNTASKED_REQUEUE_REASON`. Archived tasks count as linked: `archive-done` archives every done
 * task, so reading only live/done links would requeue every finished message.
 *
 * Two queries, not a per-message reference lookup, for the reason `listUnaddressedMessages` gives.
 * Returns the requeued rows.
 */
export async function requeueUntaskedMessages(db: Surreal): Promise<MessageRecord[]> {
  const [rows] = await db.query<[MessageRecord[]]>(
    "SELECT * FROM message WHERE processed_at != NONE AND (author = NONE OR author != 'claude') " +
      'AND array::len(acs ?? []) > 0 AND duplicate_of = NONE AND verdict_by = NONE AND transferred_at = NONE',
  );
  const candidates = rows ?? [];
  if (candidates.length === 0) return [];
  const [linkedRows] = await db.query<[RecordId<'message'>[][]]>(
    'SELECT VALUE messages FROM task WHERE messages CONTAINSANY $ids',
    { ids: candidates.map(m => m.id) },
  );
  const linked = new Set((linkedRows ?? []).flat().map(id => id.toString()));
  const untasked = candidates.filter(m => !linked.has(m.id.toString()));
  if (untasked.length === 0) return [];
  await db.query(
    'UPDATE $ids SET processed_at = NONE, addressed_at = NONE, requeue_reason = $reason',
    { ids: untasked.map(m => m.id), reason: UNTASKED_REQUEUE_REASON },
  );
  return untasked;
}

/**
 * Checks a message OUT to a triage run — the TRIAGE lane's answer to "what is in progress?".
 * The triage lane never holds a task, so `task.state = in_progress` (counts `active`) is 0 for
 * its entire run and a working triage lane reads exactly like an idle tracker. Its unit of work
 * is the MESSAGE, so the message table carries the same record a task carries: this is the twin
 * of `task.started_at`, written every time the triage page is rendered for the message.
 *
 * Re-stamped, NOT first-touch (the opposite convention to `markMessageProcessed`): the value is a
 * heartbeat — the last time an agent was actually handed this message — so a stale checkout is
 * legible as such, and a checkout is never a claim about who triaged it first. Nothing clears it
 * explicitly: `countTriagingMessages` only counts messages still in the unprocessed pool, so
 * finishing the triage (which processes the message) ends the run by itself.
 *
 * THIS IS A REAL CHECKOUT, so a DIAGNOSTIC must never reach it against the live tracker. Rendering
 * the triage page to reproduce a hook problem is enough to stamp a pending USER message as checked
 * out to a run that does not exist (done on 2026-08-29 — the tracker then read triaging:1 with no
 * triage worker anywhere, and the queue looked attended). Probe the THROWAWAY engine instead:
 * `GUIDE_ENGINE=mem` gives the process its own in-memory db (`db/engine.ts`, `index.ts`), so every
 * write lands on a tracker nobody is working.
 */
export async function markMessageTriageStarted(
  db: Surreal,
  messageId: RecordId<'message'>,
): Promise<void> {
  await db.query('UPDATE $id SET triage_started_at = time::now()', { id: messageId });
}

/**
 * WHO is asking, as far as anything a guide-cli process can observe: the session it runs under
 * plus that session's pid. Every `guide` call a lane makes is a fresh short-lived process, so the
 * token has to come from the environment the harness sets, and this is all of it — a subagent
 * shares its parent's `CLAUDE_CODE_SESSION_ID`, `CLAUDE_PID` and messaging socket verbatim, and
 * the only per-subagent field the runtime ships (`agent_type`) reaches HOOKS, never the command
 * they run.
 *
 * So the separation this buys is between SESSIONS, which is the case that was actually observed:
 * the 2026-09-15 double triage had two live lanes in two different sessions (transcripts 963d64bb
 * and b46b6f58). Two triage lanes inside ONE session share a token and are NOT told apart — that
 * is a limit of what is knowable here, not a policy, and the refusal message says as much rather
 * than claiming an exclusivity it cannot deliver.
 *
 * `GUIDE_LANE` overrides it, which is how a test (or a deliberately separated lane) states its
 * own identity.
 *
 * WITHOUT `CLAUDE_PID` the token cannot come from the environment at all, and `process.pid` — the
 * obvious substitute — is the WRONG answer, because every `guide` call is its own short-lived
 * node process. Measured 2026-09-20 from an opencode shell (task nr14ki9fee3mbkaj80kv, note
 * dx1070cf): the first triage call claimed the head as `no-session:<pid>` and the very next call,
 * a new process with a new pid, was refused its own checkout with `checked out to another triage
 * lane`. A multi-step triage (claim -> extract -> link) was therefore impossible from any plain
 * shell unless the caller first dug the held token out of the write-ahead log and pinned
 * `GUIDE_LANE` to it. So that case goes through `stickyLaneToken` and gets a token that OUTLIVES
 * the process which minted it.
 */
export function triageLaneToken(
  root: string | undefined = process.env.GUIDE_PROJECT_ROOT ?? process.env.GUIDE_DB_DIR,
  pid: number = process.pid,
): string {
  const explicit = (process.env.GUIDE_LANE ?? '').trim();
  if (explicit !== '') return explicit;
  const session = process.env.CLAUDE_CODE_SESSION_ID ?? 'no-session';
  const harnessPid = (process.env.CLAUDE_PID ?? '').trim();
  // The harness sets it once per session, so it is already stable across calls: unchanged path.
  if (harnessPid !== '') return `${session}:${harnessPid}`;
  const minted = `${session}:${pid}`;
  return root === undefined ? minted : stickyLaneToken(root, session, minted);
}

/**
 * The lane identity of a caller whose environment says nothing about who it is — kept in
 * `.guide/triage-lane` so that the NEXT process to ask gets the same answer.
 *
 * Its rotation window is deliberately `TRIAGE_LEASE_MS`, the very constant a checkout lapses on,
 * and every call rewrites the file, so the mtime is this lane's last sign of life. That pairing is
 * what makes the file safe: a token is only replaced once it has been silent long enough that any
 * checkout it holds has ALSO lapsed and is free for the taking anyway. There is no window in which
 * rotating the file steals a live claim from the lane that made it.
 *
 * The limit, stated rather than papered over: one checkout has ONE anonymous lane, so two plain
 * shells triaging the same tracker at the same moment share a token and are not told apart. That
 * is the same limit the paragraph above accepts for two lanes inside one session — callers that
 * cannot name themselves are indistinguishable by construction — and it replaces a failure mode
 * that broke EVERY such run with one that needs two of them to overlap.
 */
function stickyLaneToken(root: string, session: string, minted: string): string {
  // Never a reason to mint a tracker: a folder without one has nothing to triage.
  if (!hasGuideDir(root)) return minted;
  const path = join(guideDirPath(root), 'triage-lane');
  const token = recordedLaneToken(path, session) ?? minted;
  try {
    writeFileSync(path, `${token}\n`);
  } catch {
    // A checkout this process cannot write to falls back to the old per-process token rather than
    // failing the call: an unstable lane is still better than no triage page at all.
  }
  return token;
}

/** The recorded token when it is still THIS lane's to renew, `undefined` when a fresh one is due. */
function recordedLaneToken(path: string, session: string): string | undefined {
  let recorded: string;
  try {
    if (Date.now() - statSync(path).mtimeMs >= TRIAGE_LEASE_MS) return undefined;
    recorded = readFileSync(path, 'utf8').trim();
  } catch {
    return undefined; // never written, or removed under us
  }
  // Only ever speak for the session actually running: a token another session minted NAMES that
  // session, and reusing it would put a false holder in the refusal a human reads.
  return recorded.startsWith(`${session}:`) ? recorded : undefined;
}

/**
 * How long a checkout keeps other lanes out before it is assumed dead. A triage lane legitimately
 * goes quiet while it reads the codebase and writes a task — the supervisor only starts looking
 * into a run after ~10 minutes of silence — so a shorter lease would hand a live lane's message
 * away mid-run. Nothing clears the claim on the way out: the message becomes `processed`, and
 * every triage read is scoped to unprocessed messages.
 */
export const TRIAGE_LEASE_MS = 15 * 60 * 1000;

/** The outcome of a claim: whether this lane may work the message, and (when it may not) who holds
 * it and since when, so the refusal can say something the caller can act on. */
export interface TriageClaim {
  held: boolean;
  /** The user took the message over to edit it (`takeOverMessage`) — no lane may have it. */
  byUser?: boolean;
  holder?: string;
  since?: Timestamp;
}

/**
 * Checks a message out EXCLUSIVELY to one triage lane — the claim half of the heartbeat above.
 *
 * `markMessageTriageStarted` re-stamps unconditionally, so two lanes rendering the triage page for
 * the same message both got it and both triaged it: on 2026-09-15 that put criteria 3 and 4 on
 * task l4v3ngx5jx13ugcqc163 as verbatim copies of 1 and 2. Triage is head-only by design (the
 * oldest unprocessed message is the ONLY processable one), so there is no second message to hand
 * the loser — the fix is to refuse it, not to route it elsewhere.
 *
 * ONE conditional `UPDATE` does the whole thing, and that is what makes it atomic: SurrealDB
 * evaluates the `WHERE` and the `SET` as a single statement, so of two concurrent callers exactly
 * one matches and the other comes back empty-handed. A lane may take a message that nobody holds,
 * one it ALREADY holds (re-entrant — a lane renders this page several times across one triage
 * run), or one whose holder has been silent longer than `TRIAGE_LEASE_MS`.
 */
export async function claimMessageForTriage(
  db: Surreal,
  messageId: RecordId<'message'>,
  lane: string = triageLaneToken(),
  leaseMs: number = TRIAGE_LEASE_MS,
): Promise<TriageClaim> {
  const stale = new Date(Date.now() - leaseMs);
  const [won] = await db.query<[MessageRecord[]]>(
    `UPDATE $id SET triage_lane = $lane, triage_started_at = time::now()
     WHERE user_hold_at = NONE AND (triage_lane = NONE OR triage_lane = $lane
        OR triage_started_at = NONE OR triage_started_at < $stale)
     RETURN AFTER`,
    { id: messageId, lane, stale },
  );
  if ((won?.length ?? 0) > 0) return { held: true };
  const [rows] = await db.query<[MessageRecord[]]>('SELECT * FROM $id', { id: messageId });
  const holder = rows?.[0];
  if (holder?.user_hold_at !== undefined) return { held: false, byUser: true };
  return { held: false, holder: holder?.triage_lane, since: holder?.triage_started_at };
}

/** The untriaged message this lane holds a live checkout on (`claimMessageForTriage`), if any. */
export async function heldTriageMessage(
  db: Surreal,
  lane: string = triageLaneToken(),
  leaseMs: number = TRIAGE_LEASE_MS,
): Promise<MessageRecord | undefined> {
  const [rows] = await db.query<[MessageRecord[]]>(
    `SELECT * FROM message
     WHERE processed_at = NONE AND triage_lane = $lane AND triage_started_at >= $stale LIMIT 1`,
    { lane, stale: new Date(Date.now() - leaseMs) },
  );
  return rows?.[0];
}

/**
 * THE MESSAGES THE USER CAN STILL CHANGE — every untriaged one that is theirs or a worker's parked
 * finding (Claude's transcript notes are not asks and stay out), oldest first. The Tasks view
 * lists these, editable while no triage run holds them (`inboxState`).
 */
const INBOX_WHERE = "processed_at = NONE AND (author = NONE OR author != 'claude')";

export interface InboxMessageRow {
  id: RecordId<'message'>;
  text: string;
  author?: MessageAuthor;
  approved_at?: Timestamp;
  finding_kind?: string;
  guidance?: boolean;
  triage_started_at?: Timestamp;
  user_hold_at?: Timestamp;
  created_at?: Timestamp;
  /** The files that came with the message — the card shows them, as triage reads them. */
  attachments?: RecordId<'attachment'>[];
}

export const INBOX_QUERY =
  'SELECT id, text, author, approved_at, finding_kind, guidance, triage_started_at, user_hold_at, created_at, attachments ' +
  `FROM message WHERE ${INBOX_WHERE} ORDER BY created_at ASC, id ASC`;

/** Where an untriaged message stands for the user: taken over by them, held by a live triage
 *  checkout (stamped within `TRIAGE_LEASE_MS`), or waiting and free to edit. */
export type InboxState = 'held' | 'triaging' | 'waiting';

export function inboxState(
  row: Pick<InboxMessageRow, 'triage_started_at' | 'user_hold_at'>,
  now: number = Date.now(),
  leaseMs: number = TRIAGE_LEASE_MS,
): InboxState {
  if (row.user_hold_at !== undefined) return 'held';
  if (row.triage_started_at !== undefined && now - msOf(row.triage_started_at) < leaseMs)
    return 'triaging';
  return 'waiting';
}

/**
 * The user rewrites an untriaged message. ONE conditional UPDATE, so it can never land under a
 * triage run that is reading the old words: it is refused while a live checkout holds the row,
 * unless the user took it over. Returns false (nothing written) when refused or already triaged.
 */
export async function editMessageText(
  db: Surreal,
  id: RecordId<'message'>,
  text: string,
  leaseMs: number = TRIAGE_LEASE_MS,
): Promise<boolean> {
  const stale = new Date(Date.now() - leaseMs);
  const [rows] = await db.query<[MessageRecord[]]>(
    `UPDATE $id SET text = $text WHERE ${INBOX_WHERE}
       AND (user_hold_at != NONE OR triage_started_at = NONE OR triage_started_at < $stale)
     RETURN AFTER`,
    { id, text, stale },
  );
  return (rows ?? []).length > 0;
}

/**
 * The user TAKES A MESSAGE OVER from triage: the checkout is dropped and the row is held out of the
 * queue until `releaseMessage`, so no lane can claim it back while it is being edited. Stopping
 * the triage worker already on it is the host's half. False when it is already triaged.
 */
export async function takeOverMessage(db: Surreal, id: RecordId<'message'>): Promise<boolean> {
  const [rows] = await db.query<[MessageRecord[]]>(
    `UPDATE $id SET user_hold_at = time::now(), triage_lane = NONE, triage_started_at = NONE
     WHERE ${INBOX_WHERE} RETURN AFTER`,
    { id },
  );
  return (rows ?? []).length > 0;
}

/** Hands a taken-over message back to triage. False when it was not held. */
export async function releaseMessage(db: Surreal, id: RecordId<'message'>): Promise<boolean> {
  const [rows] = await db.query<[MessageRecord[]]>(
    `UPDATE $id SET user_hold_at = NONE WHERE ${INBOX_WHERE} AND user_hold_at != NONE RETURN AFTER`,
    { id },
  );
  return (rows ?? []).length > 0;
}

/**
 * The user DELETES an untriaged message. ONE conditional DELETE with `editMessageText`'s guard, so
 * a triage run reading the row never loses it mid-read: refused while a live checkout holds it,
 * unless the user took it over. Tasks linking it lose the link through `task.messages`'
 * `REFERENCE ON DELETE`. Returns false (nothing removed) when refused or already triaged.
 */
export async function deleteMessage(
  db: Surreal,
  id: RecordId<'message'>,
  leaseMs: number = TRIAGE_LEASE_MS,
): Promise<boolean> {
  const stale = new Date(Date.now() - leaseMs);
  const [rows] = await db.query<[MessageRecord[]]>(
    `DELETE $id WHERE ${INBOX_WHERE}
       AND (user_hold_at != NONE OR triage_started_at = NONE OR triage_started_at < $stale)
     RETURN BEFORE`,
    { id, stale },
  );
  return (rows ?? []).length > 0;
}

/**
 * How many messages a triage run currently holds — the triage lane's `active`. Counts only
 * UNPROCESSED messages, so it can never exceed `countUnprocessedMessages`, and a finished triage
 * drops out of it without any clearing write.
 *
 * Only a LIVE checkout counts — stamped within `TRIAGE_LEASE_MS`, the same window `inboxState` and
 * `claimMessageForTriage` read. It used to count every stamp ever written, and a worker that ends
 * without processing its message leaves its stamp behind, so the board read "Being triaged 4"
 * beside one triage worker (task scuy1v9jb68cjhx84dr4). The lane clears its own worker's stamp on
 * the way out (`releaseTriageCheckout`); the window covers a holder that died without that.
 */
export const TRIAGING_COUNT_QUERY =
  // GROUP ALL for the same reason as `countUnprocessedMessages` — without it every count is 1.
  `SELECT count() as count FROM message WHERE ${TRIAGE_QUEUE_WHERE} AND triage_started_at != NONE AND triage_started_at > time::now() - ${TRIAGE_LEASE_MS / 60000}m GROUP ALL`;

/**
 * Drops the checkout on a message the triage worker holding it has ENDED on without processing it.
 * The lane runs one triage worker at a time, so once that worker has returned nobody is reading
 * the message — without this the dead stamp holds the message for the rest of `TRIAGE_LEASE_MS`.
 */
export async function releaseTriageCheckout(
  db: Surreal,
  messageId: RecordId<'message'>,
): Promise<void> {
  await db.query(
    `UPDATE $id SET triage_lane = NONE, triage_started_at = NONE
     WHERE processed_at = NONE AND triage_started_at != NONE`,
    { id: messageId },
  );
}

export async function countTriagingMessages(db: Surreal): Promise<number> {
  const [result] = await db.query<[{ count: number }[]]>(TRIAGING_COUNT_QUERY);
  return result?.[0]?.count ?? 0;
}

/**
 * The newest `limit` Claude-authored rows (`author = 'claude'`), newest first — the AGENT-ONLY
 * read surface for the write-only half of the message table (spec: "so the agent triages them").
 * Deliberately mirror-opposite of every other reader here: those all filter `author != 'claude'`
 * to keep these rows out of the user queue/gates; this is the ONE place that filters them IN.
 * On-demand lookup, never auto-injected — no caller wires this into `listUnprocessedMessages`,
 * `countUnprocessedMessages`, `countTriagingMessages`, or any stop/lifecycle gate.
 */
export async function listClaudeMessages(db: Surreal, limit = 20): Promise<MessageRecord[]> {
  const [rows] = await db.query<[MessageRecord[]]>(
    "SELECT * FROM message WHERE author = 'claude' ORDER BY created_at DESC, id DESC LIMIT $limit",
    { limit },
  );
  return rows ?? [];
}

/** One unaddressed message + why: the linked tasks still not done/archived (empty = all linked
 * work is done but the fulfillment check was declined or never answered). */
export interface UnaddressedMessage {
  message: MessageRecord;
  pendingTasks: TaskRecord[];
}

/**
 * Every processed message whose fulfillment is still unconfirmed (`addressed_at = NONE`), oldest
 * first, each with its not-done linked tasks (spec message lifecycle, gate 2). Unprocessed
 * messages are deliberately EXCLUDED — they surface via `listUnprocessedMessages` (different
 * failure mode, different fix).
 *
 * TWO queries, never one-per-message. This used to call `getTasksLinkingMessage` in a loop, so
 * every unaddressed message paid its own full `task` scan; measured 2026-09-16 against the live
 * tracker (3,503 tasks, 22 unaddressed messages) that loop cost **831 ms** and grew LINEARLY with
 * the pool it exists to drain — the slowest read in this folder. The one `CONTAINSANY` below
 * returns the same rows in **11 ms** and is flat in message count, because `state IN` drives a
 * `UnionIndexScan` on `task_state` (64 live rows) that the membership test then filters, instead
 * of walking all 3,503 rows 22 times.
 *
 * The state filter now runs IN THE QUERY rather than as a JS `.filter` on the result: only live
 * tasks can be pending, so the finished ones never need to leave the database. The grouping stays
 * app-side — one pass over the tasks, not a query per message — and preserves each message's
 * `created_at ASC, id ASC` task order because it reads a result already sorted that way.
 */
export async function listUnaddressedMessages(db: Surreal): Promise<UnaddressedMessage[]> {
  // USER messages only — same provenance filter (and rationale) as `listUnprocessedMessages`.
  const [rows] = await db.query<[MessageRecord[]]>(
    "SELECT * FROM message WHERE processed_at != NONE AND addressed_at = NONE AND transferred_at = NONE AND (author = NONE OR author != 'claude') ORDER BY created_at ASC, id ASC",
  );
  const messages = rows ?? [];
  if (messages.length === 0) return [];

  const ids = messages.map(m => m.id);
  const [taskRows] = await db.query<[TaskRecord[]]>(
    `SELECT * OMIT embedding FROM task
     WHERE state IN ${LIVE_STATES} AND messages CONTAINSANY $ids
     ORDER BY created_at ASC, id ASC`,
    { ids },
  );

  const pendingByMessage = new Map<string, TaskRecord[]>();
  for (const task of taskRows ?? []) {
    for (const messageId of task.messages ?? []) {
      const key = messageId.toString();
      const bucket = pendingByMessage.get(key);
      if (bucket) bucket.push(task);
      else pendingByMessage.set(key, [task]);
    }
  }

  return messages.map(message => ({
    message,
    pendingTasks: pendingByMessage.get(message.id.toString()) ?? [],
  }));
}

/**
 * Unaddressed messages ready for a fulfillment verdict, oldest first: no pending (open /
 * in-progress / blocked) linked tasks remain. Two shapes both qualify — (a) linked tasks that are
 * ALL done, and (b) a message whose linked tasks were since archived or deleted, leaving zero LIVE
 * links (excluding case (b) used to strand such messages as permanently unaddressed).
 *
 * THE SECOND HALF OF WHAT THE TRIAGE LANE OWNS, and it lives here rather than beside its renderer
 * because two callers have to agree about it: the router serves this pool to a `"role":"triage"`
 * worker after the unprocessed one, and `watch --role triage` answers that same worker's "is there
 * an item for me right now?". While only the router knew about it, a worker was told the queue was
 * empty and the very next call handed it a fulfillment board for a message that had been sitting
 * there the whole time (task 71cd20ht71ytonzc71cp) — a fulfillment check has `processed_at` SET,
 * so it is not in the unprocessed pool by construction and no amount of waiting surfaces it.
 */
export async function listFulfillmentReadyMessages(db: Surreal): Promise<MessageRecord[]> {
  const unaddressed = await listUnaddressedMessages(db);
  return unaddressed.filter(u => u.pendingTasks.length === 0).map(u => u.message);
}

/**
 * THE FULFILLMENT RULE, applied by the machine: a message whose linked tasks are all done (or
 * all gone) is addressed — no triage worker is spent on the verdict. Idempotent; run on every
 * task change and once at startup, which is also the backfill of old data. Returns how many
 * messages it closed.
 */
export async function addressFulfilledMessages(db: Surreal): Promise<number> {
  const ready = await listFulfillmentReadyMessages(db);
  for (const m of ready) await markMessageAddressed(db, m.id);
  return ready.length;
}

/** Every task whose `messages` array references `messageId`, oldest first — the reverse lookup
 * behind the fulfillment check's trigger and the `chain` page's message view. */
export async function getTasksLinkingMessage(
  db: Surreal,
  messageId: RecordId<'message'>,
): Promise<TaskRecord[]> {
  // Asked of the REFERENCE index on `task.messages` (schema.ts: `REFERENCE ON DELETE THEN …`),
  // not as `WHERE messages CONTAINS $id` — which cannot use an index and scans every task row to
  // test one array each: 39.4 ms against this form's 1.8 ms on the live 3,503-task store, for a
  // lookup the `chain` page runs once PER message it walks. Identical ids, identical order.
  //
  // The `(SELECT VALUE … )[0]` wrapper is not decoration: `FROM $id.<~(task FIELD messages)` is a
  // parse error on both engines, so the back-reference has to be read as a projection first and
  // the resulting id array then used as the outer FROM.
  //
  // `OMIT embedding`: the reverse lookup wants the task's fields, never its 384-float vector.
  const [rows] = await db.query<[TaskRecord[]]>(
    'SELECT * OMIT embedding FROM (SELECT VALUE <~(task FIELD messages) FROM $id)[0] ' +
      'ORDER BY created_at ASC, id ASC',
    { id: messageId },
  );
  return rows ?? [];
}

/** The chain successor of `messageId` — the message whose `prev` points at it (`null` at the
 * chain head). With `prev` on the record itself this gives the `chain` page both traversal
 * directions. */
export async function nextMessage(
  db: Surreal,
  messageId: RecordId<'message'>,
): Promise<MessageRecord | null> {
  const [rows] = await db.query<[MessageRecord[]]>('SELECT * FROM message WHERE prev = $id', {
    id: messageId,
  });
  return rows?.[0] ?? null;
}

/** Total message count — the message-listing summary line. */
export async function countMessages(db: Surreal): Promise<number> {
  const [rows] = await db.query<[{ count: number }[]]>(
    'SELECT count() AS count FROM message GROUP ALL',
  );
  return rows?.[0]?.count ?? 0;
}

/** The newest `limit` messages, returned OLDEST FIRST (chronological reading order) — the
 * `chain` page's entry point for traversal. Walks the `prev` chain from the head rather than
 * sorting by `created_at`: same-millisecond inserts tie on timestamps (see `latestMessage`), but
 * the chain order is exact by construction. */
export async function listRecentMessages(db: Surreal, limit: number): Promise<MessageRecord[]> {
  if (limit < 1) return [];
  // The walk runs IN the database: `LET` pins the head, and the recursive link idiom
  // `.{..N+collect}(.prev)` follows `prev` up to N times and returns the rows it passed, IN ORDER
  // (verified — a record-array source preserves its array order), and `array::reverse` flips the
  // newest-first walk into the chronological order this returns. That is ONE round-trip for what
  // used to be one `SELECT * FROM $id` per link, i.e. `limit` sequential round-trips.
  // The depth is interpolated, not bound: it is recursion SYNTAX, not a value, so `$depth` does
  // not parse there. `limit` is an integer floor'd below, so nothing else can reach the string.
  const depth = Math.floor(limit) - 1;
  // `$walk` is its own LET because 4.0 cannot run `SELECT * FROM $head.id.{…}` ("IR entry point
  // not implemented: ir_lower::pipe"); selecting from the walked ids keeps their order.
  const results = await db.query(
    `LET $head = (SELECT * FROM message WHERE array::len(<~(message FIELD prev)) = 0
                  ORDER BY created_at DESC, id DESC LIMIT 1)[0];
     LET $walk = $head.id.{..${depth}+collect}(.prev);
     RETURN IF $head = NONE THEN []
            ELSE array::reverse(array::concat([$head], (SELECT * FROM $walk))) END;`,
  );
  return (results[results.length - 1] ?? []) as MessageRecord[];
}

/** Resolves a display-form short id (or the full `message:<id>` record form — see
 * `stripTablePrefix`) back to its message record; `null` when no such record exists. The lookup
 * behind every `msg:<id>` reference (the `triage`, `retriage` and `chain` pages' message ids) —
 * mirrors `db/tasks.ts`'s `findTaskByShortId`. */
export async function findMessageByShortId(
  db: Surreal,
  shortId: string,
): Promise<MessageRecord | null> {
  const [rows] = await db.query<[MessageRecord[]]>('SELECT * FROM $id', {
    id: new RecordId('message', stripTablePrefix(shortId, 'message')),
  });
  return rows?.[0] ?? null;
}

/**
 * Appends `messageId` to `taskId.messages` — ONE atomic statement: `array::union` dedupes
 * server-side and `?? []` covers a task that has never carried a message (the field has no
 * DEFAULT, so a blind `+=` would fail there); order-preservation, NONE-handling, and dedupe all
 * verified on the @surrealdb/wasm mem engine the tests run on. By default the processed-marking
 * rides in the SAME `db.query` round-trip: linking IS triage (the wizard-era lifecycle). The
 * step protocol's AC-FIRST triage passes `markProcessed: false` — there, a link resolves ONE AC
 * of a still-open board and the message stays the current unprocessed head until the explicit
 * "done" verdict processes it (spec msgs lgoneql0 + 2th3mzhs).
 */
export async function appendMessageToTask(
  db: Surreal,
  taskId: RecordId<'task'>,
  messageId: RecordId<'message'>,
  options: { markProcessed?: boolean } = {},
): Promise<void> {
  const markProcessed = options.markProcessed ?? true;
  await db.query(
    `UPDATE $taskId SET messages = array::union(messages ?? [], [$messageId]);
     ${markProcessed ? 'UPDATE $messageId SET processed_at = time::now() WHERE processed_at = NONE;' : ''}`,
    { taskId, messageId },
  );
}

/**
 * Full message history for a task, oldest first — the `complete` page's display (spec: "print
 * them in chronological order ... so whoever is completing the task sees the FULL history of
 * what was actually asked"). Fetches the records behind `task.messages` (ids missing their
 * record are silently skipped, same defensive convention as `db/context.ts`'s `getContexts`) and
 * sorts by `created_at` ascending — simpler and equally correct vs. walking each entry's `prev`
 * chain, since every entry here is already known to be linked from this one task.
 */
export async function getMessagesForTask(
  db: Surreal,
  taskId: RecordId<'task'>,
): Promise<MessageRecord[]> {
  const [rows] = await db.query<[{ messages?: RecordId<'message'>[] }[]]>(
    'SELECT messages FROM $id',
    { id: taskId },
  );
  const ids = rows?.[0]?.messages ?? [];
  if (ids.length === 0) return [];
  // ONE fetch for the whole list, ordered by the database. `FROM $ids` takes the array of record
  // ids directly; it was a round-trip PER id plus a JS sort. Ids with no record simply do not come
  // back, which is the same silent skip the loop's `if (row)` performed.
  const [messages] = await db.query<[MessageRecord[]]>(
    'SELECT * FROM $ids ORDER BY created_at ASC, id ASC',
    { ids },
  );
  return messages ?? [];
}

/**
 * The fields of a message the board reads: what it SAYS and when, its triage state, and the
 * attachment refs the file walk needs. Everything a message row carries about its own lifecycle
 * past `processed_at` — verdicts, lane tokens, the AC board — is a triage concern and stays out.
 */
export type MessageProvenance = Pick<
  MessageRecord,
  | 'attachments'
  | 'author'
  | 'context'
  | 'created_at'
  | 'id'
  | 'processed_at'
  | 'text'
>;

/**
 * `getMessagesForTask`, done over rows ALREADY READ instead of over a query — the fold the board
 * uses, where the tasks and their messages all came back inside one transaction and a per-task
 * round trip would be one query per row on screen. The sibling of `foldTaskAttachments`, over the
 * same `$messages` set.
 *
 * Same SET and same ORDER as `getMessagesForTask` for each task: the messages it was filed from,
 * oldest first by `created_at` (ties broken by id, as the database's own `ORDER BY` breaks them),
 * each ONCE even if `task.messages` names it twice. A task filed from no message is absent from
 * the map rather than present with an empty array — what lets the card paint no heading at all.
 */
export function foldTaskMessages(
  tasks: TaskRecord[],
  messages: MessageProvenance[],
): Map<string, MessageProvenance[]> {
  const byId = new Map<string, MessageProvenance>();
  for (const message of messages) byId.set(message.id.toString(), message);

  const found = new Map<string, MessageProvenance[]>();
  for (const task of tasks) {
    const seen = new Set<string>();
    const rows: MessageProvenance[] = [];
    for (const ref of task.messages ?? []) {
      const key = ref.toString();
      if (seen.has(key)) continue;
      seen.add(key);
      const row = byId.get(key);
      // A ref with no row is a message deleted under the task. Skipped rather than shown as a
      // placeholder, the same silent skip `getMessagesForTask` makes when an id fetches nothing.
      if (row) rows.push(row);
    }
    rows.sort(
      (a, b) =>
        String(a.created_at ?? '').localeCompare(String(b.created_at ?? '')) ||
        a.id.toString().localeCompare(b.id.toString()),
    );
    if (rows.length > 0) found.set(task.id.toString(), rows);
  }
  return found;
}

/** Who a task came from: a message the user typed, or Claude (a finding it parked or filed, or a
 *  task it filed on its own). */
export type TaskOrigin = 'claude' | 'user';

/**
 * Each task's ORIGIN, by `task.id.toString()`, over rows already read. A task marked `finding` is
 * `claude` whatever its parent: an agent found that work. A task filed from messages
 * is `user` when any of them is the user's (`author` NONE on pre-field rows counts as the user, as
 * in every queue reader here), `claude` when all of them are Claude's. A task filed from none — a
 * child a worker split off — takes the origin of its nearest ancestor that has messages, since a
 * child is the same kind of work as its parent. No message anywhere up the chain: Claude filed it.
 *
 * `tasks` must hold the ancestors too, and `messages` theirs: the board reads both in one instant.
 */
export function foldTaskOrigins(
  tasks: Pick<TaskRecord, 'finding' | 'id' | 'messages' | 'parent'>[],
  messages: Pick<MessageProvenance, 'author' | 'id'>[],
): Map<string, TaskOrigin> {
  const authorById = new Map<string, MessageProvenance['author']>();
  for (const message of messages)
    authorById.set(message.id.toString(), message.author);
  const taskById = new Map<string, (typeof tasks)[number]>();
  for (const task of tasks) taskById.set(task.id.toString(), task);

  const origins = new Map<string, TaskOrigin>();
  const originOf = (task: (typeof tasks)[number], seen: Set<string>): TaskOrigin => {
    const key = task.id.toString();
    const known = origins.get(key);
    if (known) return known;
    // A parent cycle is corrupt data, not a shape to recurse forever on.
    if (seen.has(key)) return 'claude';
    seen.add(key);
    // A ref with no row read is a deleted message, skipped as `foldTaskMessages` skips it.
    const authors = (task.messages ?? [])
      .map(ref => ref.toString())
      .filter(id => authorById.has(id))
      .map(id => authorById.get(id));
    const parent = task.parent && taskById.get(task.parent.toString());
    const origin: TaskOrigin = task.finding
      ? 'claude'
      : authors.length > 0
        ? authors.some(author => author === undefined || author === 'user')
          ? 'user'
          : 'claude'
        : parent
          ? originOf(parent, seen)
          : 'claude';
    origins.set(key, origin);
    return origin;
  };
  for (const task of tasks) originOf(task, new Set());
  return origins;
}

// ---------------------------------------------------------------------------
// Shared-context extraction (pure — no DB). Lives here because it produces the
// `MessageContextEntry[]` shape `insertMessage` persists.
// ---------------------------------------------------------------------------

/** `extractMessageContext`'s result: the prompt with every `<ide_selection>` block stripped, plus
 * one `kind: 'selection'` entry per block. */
export interface ExtractedMessage {
  text: string;
  context: MessageContextEntry[];
}

const SELECTION_BLOCK_RE = /<ide_selection>([\s\S]*?)<\/ide_selection>/g;
/** Claude Code's injected header: `The user selected the lines <a> to <b> from <path>:`. */
const SELECTION_HEADER_RE =
  /^\s*The user selected the lines (\d+) to (\d+) from (.+?):\s*\n?([\s\S]*)$/;
/** Claude Code's injected trailer sentence — boilerplate, not part of the selection. */
const SELECTION_TRAILER_RE = /\s*This may or may not be related to the current task\.\s*$/;

/**
 * Splits a raw UserPromptSubmit prompt into what the user actually SAID (`text`) and the IDE
 * selections that rode along with it (`context` — spec `message` table, "Shared context"). Each
 * `<ide_selection>` block becomes one `kind: 'selection'` entry: the selected text is snapshotted
 * verbatim as the durable anchor, `file` + `lines` kept as at-capture hints (line numbers drift
 * the moment the file is edited — the snapshot is what you search for later). A block whose inner
 * format isn't recognizable is still captured (whole block body as `text`, no `file`/`lines`) —
 * context is never dropped. No blocks → `text` is the input unchanged, `context` empty.
 */
export function extractMessageContext(raw: string): ExtractedMessage {
  const context: MessageContextEntry[] = [];
  const text = raw
    .replace(SELECTION_BLOCK_RE, (_match, inner: string) => {
      const body = inner.replace(SELECTION_TRAILER_RE, '');
      const header = SELECTION_HEADER_RE.exec(body);
      if (header) {
        const [, start, end, file, selected] = header;
        context.push({ kind: 'selection', file, lines: `${start}-${end}`, text: selected });
      } else {
        context.push({ kind: 'selection', text: body.trim() });
      }
      return '';
    })
    .trim();
  return { text, context };
}

/**
 * Parses a `msg:<id>` (or full `message:<id>`) reference answer — the linking affordance shared
 * by every page that takes a message id (`triage`, `retriage`, `chain`).
 * Returns the short id, or `null` when the answer isn't a reference (i.e. it's ordinary text).
 * The WHOLE trimmed answer must be the reference — a longer sentence that merely starts with
 * "msg:" is treated as text, never mis-parsed.
 */
export function parseMessageRef(answer: string): null | string {
  const match = /^(?:msg|message):(\S+)$/i.exec(answer.trim());
  return match ? match[1] : null;
}

/**
 * Parses an answer consisting ENTIRELY of two or more whitespace-separated `msg:<id>` references
 * (a single no-work verdict can cover a batch — e.g. several hook-captured messages that all
 * turn out to be no-work). Returns their short ids in answer order. `null` when the answer is a
 * single token (that's `parseMessageRef`'s case) or when ANY token isn't a reference — a sentence
 * that merely mentions `msg:` stays ordinary text, same contract as `parseMessageRef`.
 */
export function parseMessageRefList(answer: string): null | string[] {
  const tokens = answer.trim().split(/\s+/);
  if (tokens.length < 2) return null;
  const ids: string[] = [];
  for (const token of tokens) {
    const id = parseMessageRef(token);
    if (id === null) return null;
    ids.push(id);
  }
  return ids;
}

/**
 * Non-user text detection for `guide capture-message` (spec `message` table, "User words ONLY"):
 * the message table holds GENUINE USER WORDS exclusively, and the hook's insert boundary is
 * where that's enforced. UserPromptSubmit already fires only on prompt submission, but the
 * submitted text can still be machinery rather than the user's words — slash-command wrappers,
 * injected system reminders, background-task notifications, interruption stubs. Prefix-matched
 * (after leading-whitespace trim) as defense in depth; anything matched is skipped, never
 * inserted.
 */
const NON_USER_PREFIXES = [
  '<local-command-caveat>', // slash-command caveat wrapper
  '<local-command-stdout>', // slash-command output replay
  '<command-name>', // slash-command invocation record
  '<system-reminder>', // injected system turn (hook feedback, notifications)
  '<task-notification>', // background-task completion notice
  '[Request interrupted', // interruption stub, not words the user chose
  '[SYSTEM NOTIFICATION', // background-agent notice the harness itself labels as not user input
  '[progress-guide harness brief]', // worker spawn brief — harness text addressed to an agent
  '<agent-message', // subagent hand-back — model output the frame itself labels as not the user
];

export function isNonUserPrompt(raw: string): boolean {
  const text = raw.trimStart();
  return NON_USER_PREFIXES.some(prefix => text.startsWith(prefix));
}

/**
 * The IDE chatter Claude Code rides along with a prompt: the editor announces which file is open,
 * or what its diagnostics say, in a tag block the user never typed. It is stripped, not
 * REJECTED — the wrapper carries the user's own words in the same turn (measured: a standing
 * instruction and a stray period arrived in identical wrappers), so a rule that discarded the
 * whole turn would discard the instruction.
 *
 * The closing tag is preferred (the lazy match stops there) but not required: an UNCLOSED block
 * runs to the end of the text, which is what the prefix-based skip this replaced already did.
 */
const IDE_NOISE_BLOCK_RE = /<(ide_opened_file|ide_diagnostics)>[\s\S]*?(?:<\/\1>|$)/g;

export function stripIdeNoise(raw: string): string {
  return raw.replace(IDE_NOISE_BLOCK_RE, '').trim();
}

/**
 * CONTENT-FREE BY CONSTRUCTION — the shapes that carry no words of the user's at all, and so must
 * never become a triage item (task jbqnmtjprxld88hzoy0g: four of five queue entries in one lane
 * were these, each costing a full worker spawn to close as zero work). Applied AFTER
 * `stripIdeNoise`, at both capture doors, so the hook channel and the transcript sweep obey one
 * rule.
 *
 * Exactly two shapes, each content-free by construction rather than merely short:
 *
 * 1. NO WORD CHARACTER AT ALL. Punctuation and whitespace only ('.', '...') — zero characters of
 *    language, so there is nothing to read whatever the length. A LENGTH RULE IS REJECTED here on
 *    purpose: the shortest turns in the motivating incident ('model', 'models', a bare option
 *    letter) were the user ANSWERING a parked question, and a floor would have eaten them.
 * 2. A BARE STEP PAYLOAD. The whole turn is one JSON object in the step protocol's own shape —
 *    a `page`, or the capture pair `ask` + `confirm`. That is a command addressed to the CLI's
 *    argv that landed in the chat by mistake; its content is a tracker WRITE, not words for the
 *    reader, and triaging it can only re-derive the call the user already wrote. Required to be
 *    the ENTIRE trimmed turn: a payload quoted inside a sentence leaves the sentence, which is
 *    the user talking about a call, and is kept.
 */
export function isContentFreePrompt(raw: string): boolean {
  const text = raw.trim();
  if (text === '') return true;
  if (!/[\p{L}\p{N}]/u.test(text)) return true;
  return isBareStepPayload(text);
}

function isBareStepPayload(text: string): boolean {
  if (!text.startsWith('{') || !text.endsWith('}')) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return false;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return false;
  const keys = Object.keys(parsed);
  return keys.includes('page') || (keys.includes('ask') && keys.includes('confirm'));
}
