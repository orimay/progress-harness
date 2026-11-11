import type { DateTime, RecordId, Surreal } from 'surrealdb';
import { createHash } from 'node:crypto';
import { SEED } from '../recipes/seed.ts';

/**
 * What a `datetime` column actually is on the JS side: SurrealDB's own `DateTime`, never a
 * `Date` and never a `string`. Measured on BOTH engines this package talks to (the in-memory WASM
 * engine and a real `surreal` daemon over ws): `row.created_at.constructor.name === 'DateTime'`,
 * `row.created_at instanceof Date === false`, `typeof row.created_at === 'object'`.
 *
 * Every field here was typed `Date` before, which made `task.created_at.getTime()` compile and
 * then return `undefined is not a function` at runtime, and made
 * `a.created_at <= b.created_at` compile into a LEXICOGRAPHIC comparison of the two ISO strings
 * `DateTime.toString()` produces. Those strings have their trailing millisecond zeros TRIMMED, so
 * `"…:43.47Z"` (470ms, earlier) sorts AFTER `"…:43.474Z"` (474ms, later) — `Z` is 0x5A, `4` is
 * 0x34. That shipped twice (the context duplicates view offered to retire the KEEPER; the gap-task
 * following-messages filter dropped rows), fixed under `635mdwg911rcgx6yhij9` — see `msOf`.
 *
 * The alias is documentation, NOT enforcement: `tsc --strict` accepts `<` between any two
 * operands, objects and branded strings included (measured — the branded-`Timestamp` idea does
 * not reject a stray `<`). Ordering is safe only when it goes through `msOf`.
 */
export type Timestamp = DateTime;

/** THE conversion every timestamp comparison goes through — epoch milliseconds, which order
 * numerically and therefore correctly. Use `msOf(a) - msOf(b)` (or `<`) and never a relational
 * operator on the `Timestamp` values themselves; see `Timestamp` for what that silently does. */
export function msOf(value: Timestamp): number {
  return value.toDate().getTime();
}

/** A real JS `Date` for the callers that need one — formatting (`toISOString`) and age arithmetic.
 * Normalises the trimmed millisecond back to three digits, unlike `Timestamp.toISOString()`. */
export function dateOf(value: Timestamp): Date {
  return value.toDate();
}

/** No 'blocked' value — blockedness is DERIVED: array::len(blocked_by) > 0.
 *
 * 'questions' IS a real state (unlike 'blocked'), but it is never SET directly by any code path —
 * the ONLY writer is the `task_questions_state` EVENT in `applySchema`, which flips it purely off
 * the embedded `questions[]` array's unanswered count (0→>0 sets it, >0→0 clears it back to
 * 'open'). Every mutation of `questions[]` (asking, answering, moving a question between tasks)
 * therefore toggles this state as a SIDE EFFECT of that array write, never as a second, separately
 * maintained assignment — the old design here explicitly had NO such state (an unanswered question
 * was non-actionable by derivation only); the user demanded the visible state flip instead, so the
 * derivation now also drives this field, through the event, and nothing else. */
/** 'validating' is the state a task sits in between "a worker says it is finished" and "it counts
 * as finished". It exists because the two were the SAME state: a task handed to the validate lane
 * was already `done`, so nothing could tell a checked task from an unchecked one — not the board,
 * not a query, and not the validator itself after a restart, which is how a pending validation was
 * silently dropped whenever the window reloaded. It is a LIVE state (work is still owed on it) and
 * it is SELECTABLE by the validator alone: the task lane never serves it, because there is nothing
 * left to build.
 *
 * Only the harness tree's `complete` page lands a task here — the guide-cli/plugin tree has no
 * validate lane, so a completion there goes straight to `done` and nothing waits for a validator
 * that does not exist (user ruling, 2026-09-17). Both trees KNOW the state, so a row written by one
 * is legible to the other.
 *
 * A question parked on a validating task flips it to 'questions' like any other live state (the
 * `task_questions_state` event), and answering it lands on 'open' — a validator that found a real
 * gap has, correctly, sent the work back rather than kept it waiting on a check it already failed. */
export type TaskState =
  | 'archived'
  | 'done'
  | 'feedback'
  | 'in_progress'
  | 'open'
  | 'questions'
  | 'validating';

/** A decision the task needs resolved before it is worked again. LIVES ON the task it is about —
 * never a separate task row — so the answer can never be detached from the work (the legacy
 * question-state/separate-task path that ignored answers). `answer` absent = still open. */
export interface TaskQuestion {
  /**
   * Stable handle for this question — `q` + 6 lowercase base36 chars (see `newQuestionId`). The
   * ONLY way to address a question: the `answer` page takes this id, never a position. A position
   * cannot be used safely because every surface the USER reads renders the UNANSWERED subset, so
   * the number they see and the number the write path would index drift apart the moment any
   * question is answered — a silent mis-answer. Backfilled onto pre-existing questions by the
   * migration in `applySchema`, which never regenerates an id that already exists.
   */
  id: string;
  /** The question, one sentence, user-facing. */
  ask: string;
  /** When the question was parked — the arrival order every question surface renders (oldest
   * first, so a new ask APPENDS instead of reshuffling the list the user is reading). Absent on
   * questions parked before this field existed; those sort ahead of every stamped one. Compare via
   * `msOf`, never `<` on the raw value: DateTime coerces to a trimmed-millisecond ISO string under
   * `<`, which mis-orders '.47Z' against '.474Z'. */
  asked_at?: Timestamp;
  /** Done-when for the answer — the evidence that the decision is resolved. */
  verify?: string;
  /** ~10-word summary for compact display. */
  summary?: string;
  /** The USER's answer, verbatim where possible — and NOTHING else ever writes here. A
   * settlement (below) is deliberately kept out of this field so that no surface can render, quote
   * or replay an agent's own reasoning as something the user said. Absent = the user has not
   * answered (which is not the same as unresolved — see `isUnresolved`). */
  answer?: string;
  answered_at?: Timestamp;
  /**
   * The resolution that RECORDED EVIDENCE (or the code) already determines — written by a worker,
   * never by the user, and never presentable as the user's words.
   *
   * The narrowed standing rule this exists for: never answer a question whose answer is a genuine
   * PREFERENCE, or a decision about the user's own machine, product or priorities; DO settle one
   * that the tracker or the code already determines, and RECORD WHAT DETERMINED IT. Before this
   * existed the only ways to clear a question were an answer only the user may give or a move that
   * just relocates the freeze, so a question the tracker could already answer still cost the user
   * an interruption and held its task non-actionable until they paid it.
   *
   * Set together with `settled_by` or not at all (`settleQuestion` refuses a settlement with no
   * evidence — the same rule `supersede-context` applies to a retired context row, which is never
   * retired into thin air but always INTO the row that replaced it).
   */
  settled?: string;
  /** WHAT determined `settled`: the task/row/file/measurement a reader can go and check. A
   * settlement without this is refused, so a cleared question always names its own justification. */
  settled_by?: string;
  settled_at?: Timestamp;
  /** Set when a validator parks the question: the criteria (1-based) it asks the user to confirm
   * by eye, because no command can prove them. Answering it hands the task back to `validating`,
   * and `complete` accepts a judgement-only verdict on these criteria only. */
  confirm_acs?: number[];
  /**
   * The REPLACEMENT a wrong recorded answer was retracted INTO — the question, task, note or
   * prose that now stands instead of `answer`. Written by `retractAnswer`, never by the user.
   *
   * The answer above is theirs and is never rewritten, so a retracted one stays readable verbatim;
   * this field is what stops it being read as CURRENT. Observed 2026-09-07 on question qeql0rt of
   * task 5aydbzwvpzr1hgmklymc: the user answered "get rid of guide-cli", corrected themselves in
   * their next message (guide-cli is the one to KEEP), and no verb could mark the recorded answer
   * itself — so the wrong wording still rendered as `→ answer: … guide-cli must be removed`, which
   * a worker reading it literally would have acted on.
   *
   * Set together with `answer_retracted_by` or not at all, and never into thin air: `retractAnswer`
   * refuses a retraction that names no replacement, the same rule `settleQuestion` applies to its
   * evidence and `supersedeContext` to a retired row.
   */
  answer_retracted_to?: string;
  /** WHAT says the recorded answer was wrong — normally the user's own later words, quoted. A
   * retraction without this is refused, so an answer is never marked wrong on an agent's say-so
   * alone. */
  answer_retracted_by?: string;
  answer_retracted_at?: Timestamp;
  /**
   * Absent = the USER has not acknowledged this question's resolution yet, so it still belongs on
   * the Progress board's answered list. Set = they have read it and asked for it to leave
   * the view.
   *
   * ONLY MEANINGFUL ON A RESOLVED QUESTION (`!isUnresolved`) — `acknowledgeQuestion` refuses an
   * unresolved one, because there is nothing to have read yet. Acknowledging never DELETES and
   * never touches `answer`/`settled`: the row keeps every word, and `listAcknowledgedQuestions`
   * reads the acknowledged set back on demand. The requirement is that an acknowledged item leave
   * the view, not that it stop existing — the same rule `ClaudeNoteRecord.acknowledged_at` states
   * for the other direction.
   *
   * Deliberately NOT part of `isUnresolved`: acknowledging is a reading gesture by the user and
   * must never change whether a question holds its task.
   */
  acknowledged_at?: Timestamp;
  /** Files the user attached WITH their answer (paste or picker in the board's answer box) — see
   * `attachToAnswer` in `db/attachments.ts`. Kept here, next to the words, rather than in `answer`,
   * which holds the user's text and nothing else. ABSENT on every answer that carried none. */
  attachments?: RecordId<'attachment'>[];
  /** Superseded ask/verify/summary texts, oldest first — `revisions[0]` is the ORIGINAL wording.
   * A question written from a diagnosis that was later disproved has to be correctable in place:
   * the alternatives were parking a SECOND question (asking the user twice) or moving the stale
   * one somewhere and hoping. Revising never resolves anything; the original stays readable. */
  revisions?: QuestionRevision[];
}

/** One superseded wording of a `TaskQuestion`, captured by `reviseQuestion` before it overwrites
 * the live text. Holds the fields a revision may touch, exactly as they read beforehand. */
export interface QuestionRevision {
  ask: string;
  verify?: string;
  summary?: string;
  revised_at: Timestamp;
}

/**
 * THE definition of "still holding its task", and the only one anywhere in this package: a
 * question is unresolved until the USER answers it (`answer`) or a worker SETTLES it on recorded
 * evidence (`settled`). Named `isUnresolved` rather than `isUnanswered` since settlement arrived:
 * a settled question is genuinely un-ANSWERED — the user never spoke — and a predicate that
 * claimed otherwise would be a lie in every call site that reads it.
 *
 * Deliberately `!q.answer && !q.settled` rather than `=== undefined` on either, because that is
 * character-for-character what the `task_questions_state` DB event below evaluates in SurrealQL
 * (`!$q.answer AND !$q.settled` — NONE and '' are both falsy). The two used to disagree on an
 * empty-string answer, so a row could be `state: 'questions'` (DB: unanswered) while every
 * TypeScript tally called it answered — parked forever, never surfaced in the batch of questions
 * the user is asked, and un-completable. Every gate, tally and display in the package routes
 * through this one predicate, which is why settlement is expressed HERE and not as a second flag
 * each caller has to remember.
 */
export function isUnresolved(q: TaskQuestion): boolean {
  return !q.answer && !q.settled;
}

/** Narrow a `RecordId` to the string form of its id part (`task:abc` -> `abc`). Exists because
 * surrealdb types `RecordId.id` as `RecordIdValue`, a union that includes objects and arrays, so
 * every `${row.id.id}` interpolation is a no-base-to-string error even though guide-cli only ever
 * mints string ids. THE single narrowing point for that union — do not re-declare a local copy or
 * cast at the call site. Re-exported from `display.ts` (which cannot be imported from `db/`
 * without a cycle) so both layers share one implementation. */
export function shortId(id: RecordId): string {
  return typeof id.id === 'string' ? id.id : JSON.stringify(id.id);
}

/** Mint a `TaskQuestion.id`: `q` + 6 lowercase base36 chars (~2.2e9 values). Short enough for a
 * user to quote back verbatim, `q`-prefixed so it reads as a question handle and can never be
 * mistaken for a positional index. Mirrors the SQL the backfill migration uses. */
export function newQuestionId(): string {
  let out = 'q';
  for (let i = 0; i < 6; i++) out += Math.floor(Math.random() * 36).toString(36);
  return out;
}

/** Mint a `ClaudeNoteRecord` id: `n` + 6 lowercase base36 chars — same shape as `newQuestionId`,
 * `n`-prefixed so it can never be mistaken for a question handle. */
export function newNoteId(): string {
  let out = 'n';
  for (let i = 0; i < 6; i++) out += Math.floor(Math.random() * 36).toString(36);
  return out;
}

/** Mint a `TopicRecord` id: `t` + 6 lowercase base36 chars — same shape as `newNoteId`,
 * `t`-prefixed so a topic-entry handle can never be mistaken for a note or a question. */
export function newTopicId(): string {
  let out = 't';
  for (let i = 0; i < 6; i++) out += Math.floor(Math.random() * 36).toString(36);
  return out;
}

/**
 * Mechanism B: something the USER asked CLAUDE (wants context, an explanation, more detail) —
 * the INVERSE direction from `TaskQuestion` (a decision Claude needs FROM the user). Claude
 * answers it immediately or whenever convenient; either way it is never blocking and never gates
 * any task's completion — it is simply accumulated here until the end-of-session report (`guide
 * report`) surfaces every answered-but-unreported one and marks it reported.
 *
 * Deliberately its OWN table, never a task and never a task state: the bug this replaces was the
 * legacy `clarify` task state (renamed `feedback` since), whose `answer` step silently marked the
 * task `done` the moment a clarification was recorded — with no implementation ever happening,
 * because a "note to self"
 * and "the task is finished" got conflated into the same state flip. A `claude_note` can never be
 * mistaken for completed work because it has no `state` to flip and no bearing on any task's
 * done-when.
 */
export interface ClaudeNoteRecord {
  /** `id.id` is the minted handle from `newNoteId` (`n` + 6 base36 chars) — same quoting shape as
   * `TaskQuestion.id`, set at CREATE time via `type::thing('claude_note', $id)`. */
  id: RecordId<'claude_note'>;
  /** What the user asked, verbatim where possible. */
  ask: string;
  /** Claude's answer. Absent = not yet answered (parked, to be addressed later). */
  answer?: string;
  answered_at?: Timestamp;
  /** Absent = not yet surfaced in an end-of-session report. Set the moment `guide report` (or the
   * `note` step page's report surface) lists it — every note is reported AT MOST once. */
  reported_at?: Timestamp;
  /** Absent = the USER has not acknowledged the answer yet, so it still belongs on the board.
   *
   * Set by the USER (never by Claude): "I have read this, take it off my screen." Deliberately a
   * SEPARATE field from `reported_at`, which records that CLAUDE surfaced the note once — the two
   * answer different questions ("has it been told?" vs "is the user done with it?") and collapsing
   * them would make Claude's own report clear the user's board.
   *
   * Acknowledging never DELETES: the row stays, and the acknowledged set is readable on demand
   * (`listAcknowledgedNotes`, and the `note` page's `"acknowledge": true`). The requirement was
   * that an acknowledged item leave the view, not that it stop existing. */
  acknowledged_at?: Timestamp;
  /** Optional task this note was captured alongside, for context only — never gates it. */
  task?: RecordId<'task'>;
  created_at: Timestamp;
}

/**
 * One unmet acceptance criterion, as the VALIDATE lane recorded it — see `TaskRecord.ac_gaps`.
 */
export interface TaskAcGap {
  /** 1-based index into `taskCriteria()` — the criterion this gap is against. */
  ac: number;
  /** What is still missing, in terms a fresh worker can act on without re-deriving the check. */
  gap: string;
  /** When the validator recorded it. */
  at: Timestamp;
}

/**
 * One nomination from overlap detection: another task whose wording is close enough that SOMEONE
 * has to read both and decide — see `TaskRecord.merge_candidates`.
 */
export interface TaskMergeCandidate {
  /** The other task's short id, as every worker-facing page names a task. */
  other: string;
  /** Cosine similarity at the moment of nomination. Evidence for a reader, never a verdict. */
  similarity: number;
  /** When detection nominated the pair. */
  at: Timestamp;
  /** Set once a reader has RULED: `separate` = read both, they are not one job. A merged pair
   *  leaves no entry at all, because one of the two rows no longer exists. */
  settled?: 'separate';
  /** The reader's own words for why they are separate — read by the next reader, and the reason
   *  this pair is never nominated again. */
  note?: string;
}

export interface TaskRecord {
  id: RecordId<'task'>;
  title: string;
  state: TaskState;
  parent?: RecordId<'task'>;
  sort_order: number;
  summary: string;
  tags: string[];
  original?: string;
  verify?: string;
  /**
   * The acceptance criteria this task exists to satisfy — the AC texts from the triage board of
   * every message it was extracted for or linked to. `verify` is this task's own done-when; `acs`
   * is what the USER's message demanded, which is what a cold worker (a fresh subagent with zero
   * prior conversation) needs in order to know what to build. Appended, never replaced: a task
   * linked to a second message accumulates that message's AC too — as does one given ACs
   * directly via the `revise` page, the write path for a task with no message behind it. Removal
   * is possible but never implicit: only `revise`'s `acDrops` (1-based indices, behind a confirm
   * gate that quotes what it would drop) takes a criterion off a task, because a scope merged onto
   * the wrong task was otherwise unrecoverable by any supported call.
   */
  acs?: string[];
  /**
   * Wordings of criteria this task ALREADY carries, collected from repeated re-asks — never shown
   * as criteria and never counted by the completion gate.
   *
   * The triage board is retyped by hand on every pass (the AC list is not persisted on the
   * message), so the same demand arrives in different words each time a user re-asks. A
   * `"triage":"link"` of such a re-ask recognises the restatement (see `acsRestate`) and does NOT
   * append it to `acs` — otherwise one outcome accumulates N near-identical criteria and the
   * completion gate demands N separate acChecks answers for it (task hjgbyv256knbd2d0l4cg). The
   * wording it declined to append is kept HERE instead, for one reason: coverage is read back off
   * the task by the sync, model-free `coveredAcs`, so without the alias the board would report
   * that AC uncovered on the very next render and `"triage":"done"` would refuse it as a bare
   * claim.
   */
  ac_aliases?: string[];
  /**
   * UNMET criteria the VALIDATE lane found, one entry per distinct gap, appended in the order they
   * were found — the record that lets a validator SEND A TASK BACK instead of asking the user
   * whether it should stay open.
   *
   * USER RULING, 2026-09-17: a validator that finds a criterion unmet must record what is missing
   * ON THE TASK and reopen it, so the next worker fixes what is left; a question is only for a
   * decision the USER genuinely has to make. Before this field the only place a gap could go was
   * `questions[]`, which stops the task dead waiting on a human for something no human needs to
   * answer.
   *
   * Keyed by `ac`, the 1-based index into `taskCriteria()` — the SAME numbering `complete` takes
   * an `acChecks` entry per — so a gap renders under its own criterion in the dispatch brief
   * rather than as loose prose the worker has to re-associate. Several gaps may share one `ac`.
   *
   * Cleared when the task is completed: a gap that outlived the work it named would send the next
   * reader looking for a hole that is no longer there. ABSENT on every row written before the
   * field existed (`DEFINE FIELD` does not backfill) and on every task no validator sent back, so
   * every read is `?? []`-guarded.
   */
  ac_gaps?: TaskAcGap[];
  /**
   * PAIRS OVERLAP DETECTION NOMINATED, for a READER to settle — not a question for the user.
   *
   * MEASURED 2026-09-21 22:24-22:28: six tasks were parked with a "merge candidate?" question in
   * three minutes (`uppmbipx`, `gf5hiy5w`, `df7orkyk`, `7js4smjr`, `coiceoh2`, `rxuvvl7j`), and
   * every one of them stopped dead waiting on a human. The flag was written into `questions[]`,
   * and an unanswered question makes a task non-actionable by derivation (`hasOpenQuestion`) — so
   * the mechanism guaranteed the USER was the only possible reader, while the prompt it carried
   * said the opposite ("the user is asked only when a reader of both genuinely cannot tell"). The
   * 2026-09-15 ruling — "you better check yourself the both tickets and decide" — had been written
   * into the prose and never into the code path.
   *
   * MEASURED 2026-09-22 against this tracker's own 3553 rows: similarity CANNOT settle these.
   * Cosine over `embeddingText` on a random 8000 pairs is median 0.237, p99 0.618, and 0.062% sit
   * at or above the 0.75 flagging floor — which over 3552 candidate rows is ~2 tasks per check
   * that clear the bar by chance alone. And no floor separates them: the worst pairing of the six,
   * "task search has no embedder registered" against "task view: surface originating message",
   * scores 0.888. Detection can NOMINATE; only a reader of both tickets can decide.
   *
   * Hence this field rather than a question, on the exact precedent of `ac_gaps` (user ruling,
   * 2026-09-17): what a reader must act on is recorded ON THE TASK and leaves it actionable, and
   * `questions[]` is kept for decisions a human genuinely owns. The worker that next picks the
   * task up gets the pair in its brief and settles it — `{"page":"merge"}` to fold them, or
   * `{"page":"merge","separate":true}` to record them as separate work — and parks a real question
   * only on its own escalation, which is the one path the 2026-09-15 ruling left open.
   *
   * Settled entries are KEPT, so a pair ruled separate is never nominated a second time. ABSENT on
   * every row written before the field existed, so every read is `?? []`-guarded.
   */
  merge_candidates?: TaskMergeCandidate[];
  why?: string;
  files: string[];
  /**
   * Freeform CONTEXT accumulated via the `enrich` step page — background, nuance, prior findings.
   * The deliberate INVERSE of `acs`: acs is what the task is verified against at completion;
   * dx_notes never is. Adding to dx_notes never appends an AC and never rewrites `title`/
   * `summary`/`tags` — see `TaskRecord.acs` and the `revise` page for why a widened `acs` also
   * does not rewrite them automatically.
   */
  dx_notes?: string;
  /**
   * The tree as it stood when the BUILDER stamped this task complete — `<digest>/<file count>`,
   * see tracker/footprint.ts. Read by the validator, which takes its own and prints the two side
   * by side, so a verdict on a tree that moved in between is visible as one. ABSENT on every row
   * completed before the field existed and on every tree with no VCS file list; both are
   * reported as "not established", never as "unchanged".
   */
  footprint?: string;
  /** The validator's "request": what was asked, and what it saw the delivery do for it. Shown first in the verdict. */
  verdict_request?: string;
  /**
   * When a worker last confirmed the task's premise (epoch ms) — see tracker/premise.ts. ABSENT
   * until the first confirmation: the premise then dates from triage, `created_at`.
   */
  premise_at?: number;
  /**
   * When a worker judged the task's prior work polished at the start gate (epoch ms). Set, the
   * gate is not asked again: a re-run starts on its first `start` call.
   */
  reviewed_at?: number;
  answer?: string; // resolved [<] feedback answer only — questions live in `questions[]`
  template?: string; // JSON array of {title, verify, summary}
  targets?: string[]; // discovered target names
  legacy_id?: string;
  archive_counter?: number;
  /**
   * Precedence mark (page `prioritize`): an ascending rank — lower is served first, and any
   * marked task outranks every unmarked one. Absent = not prioritized. The mark is NEVER copied
   * onto children: selection derives a task's precedence from its ancestry (the strongest mark on
   * it or anywhere in its subtree), so a prioritized task's whole subtree keeps the lane across
   * split, extend and move.
   *
   * FRACTIONAL, not integral: `prioritize` with "before"/"after" inserts a task at the MIDPOINT
   * between its two new neighbours (6 and 7 → 6.5), so putting one task in front of another never
   * renumbers a single other row. That is also why no agent ever types a rank — the API takes a
   * neighbouring TASK and derives the number, which is what makes the order impossible to corrupt
   * by hand.
   */
  priority?: number;
  /**
   * A FINDING: filed with `extend` `"finding": true` while its parent was being worked. USER
   * RULING (msg h2enhrpjtm2m3ijqyd5z): findings are child tasks, marked as such, and served before
   * the parent's other children — `sortSiblings` puts a finding ahead of every unmarked sibling
   * (a `prioritize` mark still wins). While the parent is unfinished, the finding's whole ancestry
   * also outranks unmarked work (`servingRanks`): finding, then parent, then everything else.
   * Absent = not a finding.
   */
  finding?: boolean;
  /**
   * WHY this rank was given (page `prioritize` with `"why"`) — the argument for the placement,
   * rendered next to the rank on the `order` page. `TaskRecord.why` is the reason the TASK exists;
   * this is the reason it outranks its neighbours, which is a different claim and belongs to the
   * mark rather than to the task. Absent = the rank was never justified, which is exactly what a
   * reader needs to know before re-ranking over it: `order` then shows a bare float, so an argued
   * placement is distinguishable from an accident.
   *
   * Never written without a rank: `prioritizeTask` sets it on the same write, and `clearPriority`
   * drops it with the mark — a rationale must not outlive the ranking it argued for.
   */
  priority_why?: string;
  blocked_by?: RecordId<'task'>[];
  related_to?: RecordId<'task'>[];
  context_refs?: RecordId<'context'>[];
  messages?: RecordId<'message'>[];
  /** Files the user attached WITH a context note from the board (`attachToTask` in
   * `db/attachments.ts`). ABSENT on every task that carries none. */
  attachments?: RecordId<'attachment'>[];
  questions?: TaskQuestion[];
  /**
   * The 384-d semantic vector (`task_embedding`, HNSW). ALWAYS stored — the index's `DIMENSION
   * 384` refuses a row without one — but OPTIONAL on this interface because the whole-table reads
   * in `db/tasks.ts` deliberately `OMIT` it: only `searchTasks` ever looks at the vector, while
   * `nextLeaf`, `counts`, `selectionView` and the rest need every ROW and none of its 384 floats.
   * Shipping it on those scans put ~3 KB per task on the wire for a value no caller read. A reader
   * that genuinely wants the vector must name it in its own SELECT.
   */
  embedding?: number[];
  created_at: Timestamp;
  updated_at: Timestamp;
  /**
   * The project root path that owns this task — the creator identity. Sessions are ephemeral
   * (a new id per conversation in both Claude and OpenCode), so tasks are scoped by the STABLE
   * project they belong to, never by session: any new session in the same project continues the
   * same task pool. Each tracker serves exactly one project (the daemon restarts on mismatch),
   * so creator is set at insert and is uniform within a tracker.
   */
  creator?: string;
  /**
   * When the CURRENT in-progress run started (set entering `in_progress`, cleared on leaving).
   * Liveness AX: a resuming session sees how long the active task has sat untouched and can judge
   * whether a dead predecessor (tokens exhausted, session crashed) left it, in which case it
   * simply continues it — the project identity makes handoff automatic.
   */
  started_at?: Timestamp;
  /**
   * When this BRANCH was first entered: stamped on the task and every ancestor the first time any
   * of them goes `in_progress` (event `task_entered_at`), never cleared. USER RULING (msg
   * 1f2tex1ym5tq65yc7psq): a branch once entered is finished before any other starts, so the
   * router ranks an unfinished entered subtree ahead of siblings never entered (`servingRanks`).
   */
  entered_at?: Timestamp;
  /**
   * DEFERRED: the task waits, `open` but never served, until this time passes. Set by the `defer`
   * page when the work needs something that comes back at a known time (an MCP account out of
   * tokens until its reset). The worker returns instead of sleeping; the host wakes the lanes then.
   */
  deferred_until?: Timestamp;
  /**
   * DEFERRED ON A CONDITION with no known time, e.g. `mcp:jira` while every account that has it
   * needs the user to sign in. The host clears it once the condition holds.
   */
  deferred_on?: string;
  /** Why it is deferred, as the worker said it. */
  deferred_reason?: string;
  /**
   * When the task last ENTERED `done` — stamped by the `task_completed_at` event, kept through
   * `archived`, cleared when the task goes back to a live state. NONE on rows finished before the
   * field existed: readers fall back to `updated_at` for those (see `completionOf`).
   */
  completed_at?: Timestamp;
  /**
   * Last-resort parallel-work notice: set when triage changes a task that is already being
   * executed, cleared by the first step page that shows it, so it fires exactly ONCE. This is the
   * FALLBACK behind a real push to the running agent (the runtime's own event channel) — it only
   * reaches the agent when it next reads or writes the task, which may be minutes of wasted work
   * later. Never make it the primary channel.
   */
  change_notice?: string;
  /**
   * Sticky "this needs reconciliation before it can finish" flag — the durable counterpart to the
   * one-shot `change_notice`. Set alongside it (same trigger: `notifyRunningAgent`, i.e. new
   * ACs/context landing on a task that is already `in_progress`), but unlike `change_notice` it is
   * NOT cleared by merely being displayed — it survives every `work`/`start` read so a worker that
   * skips straight to `complete` still hits it there. `complete` refuses to move the task to `done`
   * while this is true; the worker clears it by re-sending `complete` with `"acknowledgeReview":
   * true` once it has actually reconciled. Root-cause fix for task 0hd9evcp6frxk16wrro5's
   * full-audit AC (added 07:30) never being worked before the task reached done at 09:22 — the
   * one-shot notice alone was not a hard gate.
   */
  pending_review?: boolean;
  /**
   * The handoff/work-done log (page `progress`): timestamped entries of what was ACTUALLY
   * accomplished so far, appended DURING work — never at completion only. The gap this closes: a
   * task left `in_progress` (session died, or a fresh worker resumes it) used to hand the next
   * agent nothing but the original brief, so it either re-did finished work or fabricated a
   * "what's done" story for a report. `dx_notes` is CONTEXT (background, findings, constraints)
   * and the final `complete` stamp; `work_log` is the distinct, append-only progress record shown
   * on `start` (resuming) and on `complete`'s evidence prompt, so neither has to be reconstructed
   * or invented. Each entry: `"[<ISO timestamp>] <what was done>"`.
   */
  work_log?: string[];
  /**
   * Durable per-AC verification, recorded DURING work (page `ac`, one entry per currently-satisfied
   * criterion: `ac` is its 1-based index in `acs`/`taskCriteria`, `checked` what was actually run/
   * read, `result` what that showed). The gap this closes: `complete`'s per-AC gate used to be the
   * ONLY place a criterion could be verified, all-or-nothing at the end, so a worker that satisfied
   * AC 1+2 and was then interrupted left nothing behind but work_log prose — the resume re-verified
   * everything from scratch. Persisted checks SEED the `complete` gate (a criterion recorded as
   * verified stays verified without being re-stated in the final call) and render on the work page,
   * so a resumed worker sees exactly which ACs still need work. VOIDABLE, one criterion at a time,
   * when something overturns the claim (rework, a false positive the validator caught): `{"page":
   * "ac","task":"<id>","acChecks":[{"ac":N,"unverify":true}]}`. A deliberate reopen of a done task
   * CLEARS the whole array — reopening says the prior done verdict was wrong, so its per-AC claims
   * must not survive it. Entries are written already validated (`acCheckProblem` in step.ts); the
   * `complete` gate re-runs the same check as its belt.
   */
  ac_checks?: PersistedAcCheck[];
  /**
   * Research records this task spawned via the `research` page: questions answered beside the
   * task, with only the context and skills the task handed over. Stored on the parent, never as
   * child rows, so the router, pending-children count and `complete` gate never see them. Running
   * ones turn `abandoned` when the task leaves in-progress (see `setTaskState`).
   */
  research?: ResearchRecord[];
  /**
   * The VALIDATOR's own per-AC records, written by the `ac` page while the task is `validating`
   * (USER, 2026-10-14: a validator restarted, say on another model, must not start over). Kept
   * apart from `ac_checks`, which hold the builder's claims and never seed a verdict. Seed the
   * validator's `complete`, where each entry still passes the validator's proof gate. Cleared by
   * the `task_validated_acs_clear` event whenever the task returns to a worker (reject, reopen):
   * rework may break what was checked.
   */
  validated_acs?: PersistedAcCheck[];
}

export type ResearchState = 'running' | 'answered' | 'failed' | 'timed-out' | 'abandoned';

/** One research record on a task (`TaskRecord.research`). `id` is short, unique within the task. */
export interface ResearchRecord {
  id: string;
  question: string;
  context: string;
  skills: string[];
  state: ResearchState;
  /** The answer, or why it failed / timed out. */
  answer?: string;
  /** The parent read the finished record back; `complete` warns about answered ones still unread. */
  read: boolean;
  /** ISO time of the spawn; counts it against the parent's current run. */
  created_at: string;
}

/**
 * One durable per-AC verification on a task (`TaskRecord.ac_checks`): criterion `ac` was CHECKED —
 * `checked` names what was run/read, `result` what it showed — and the claim currently stands. The
 * same shape `complete`'s transient `acChecks` uses, persisted so it survives an interrupted run.
 */
export interface PersistedAcCheck {
  ac: number;
  checked: string;
  result: string;
  /** Set by `complete` when no executable proof ran for this criterion: why it rests on judgement. */
  judgement?: string;
  /** Set by `complete` on a branch task: this criterion is taken from that subtask's own
   * verification instead of checked here. `checked`/`result` then say whose and what it showed. */
  subtask?: string;
  /** The proof exception this entry named instead of a run (1, 2, 4 or 5 — see `READ_EXCEPTIONS`). */
  exception?: number /** Where the running product reaches the code this criterion is about (`complete`'s wiring gate). */;
  reachedFrom?: string;
  /** Instead of `reachedFrom`: why the criterion is not about what the product does. */
  noEntryPoint?: string;
  /** Validator only: what it exercised from the user's seat and what it saw. */
  accepted?: string;
  /** Validator only: run | spec | looked | user (`AcceptedBy` in step.ts). */
  acceptedBy?: 'run' | 'spec' | 'looked' | 'user';
  /** Validator only, when not `run`: why a run was not possible. */
  acceptedWhyNot?: string;
}

/**
 * One read-only MET citation on a message (`MessageRecord.ac_met`): AC `ac` of the triage board
 * was delivered by `task`, which was ALREADY done/archived when the verdict was given. A citation
 * is a RECORD OF A FACT, never an assignment — nothing is appended to the cited task's own ACs and
 * its state is untouched (`db/messages.ts` `recordMessageAcMet`). `at` is when the verdict said so.
 */
export interface MessageAcMet {
  ac: number;
  task: RecordId<'task'>;
  at: Timestamp;
}

/** One piece of shared context that arrived WITH a message (spec `message` table, "Shared
 * context"): IDE selections today, images forward-compatibly. For selections the selected TEXT is
 * the durable anchor — `file`/`lines` are at-capture hints only (line numbers drift the moment
 * the file is edited). */
export interface MessageContextEntry {
  /** 'selection' (IDE selection captured with the prompt) | 'image' (attachment under
   * `.guide/attachments/` — forward-compatible, no flow writes it yet). Extensible. */
  kind: string;
  /** Selection: source file path at capture time. */
  file?: string;
  /** Selection: `"<start>-<end>"` line range at capture time — a HINT, not an anchor. */
  lines?: string;
  /** Selection: the selected text itself, snapshotted verbatim — the durable anchor. */
  text?: string;
  /** Image: path relative to `<root>/.guide/` (e.g. `attachments/<message-id>-1.png`). */
  path?: string;
}

/** Whose words a message holds: the user's, Claude's own transcript statement (an AX note, never
 * work), or a finding a worker agent PARKED for triage (a Claude message that becomes work once
 * approved). */
export type MessageAuthor = 'agent' | 'claude' | 'user';

export interface MessageRecord {
  id: RecordId<'message'>;
  text: string;
  prev?: RecordId<'message'>;
  /** Provenance (spec message table, "Provenance"): whose words these are. Absent (rows created
   * before the field existed) counts as 'user'. Every lifecycle gate filters to user-authored —
   * Claude notes are AX annotations, never asks. */
  author?: MessageAuthor;
  /** `author = 'agent'` only: when the user approved this parked finding for triage (or when it
   * was parked with autoaccept on). ABSENT = still parked, held out of the triage queue. */
  approved_at?: Timestamp;
  /** `author = 'agent'` only: the user put this finding ON HOLD from the Findings tab — neither
   * waiting for a decision, nor queued for triage (it has no `approved_at`), nor dismissed. Cleared
   * when the user releases, approves or dismisses it. ABSENT = not held. */
  finding_held_at?: Timestamp;
  /** `author = 'agent'` only: what the finding reports — one of `FINDING_KINDS`. */
  finding_kind?: string;
  /** `author = 'agent'` only: context the USER added to the finding from the Findings tab, kept
   * apart from the worker's words in `text` and shown to triage beside them. ABSENT = none. */
  finding_note?: string;
  /** The user wrote this on the Harness Guidance tab as standing guidance for agents: triage
   * splits it into topic-index entries itself (tag, title, rule) rather than into tasks. ABSENT =
   * an ordinary message. */
  guidance?: boolean;
  /** `guidance` only: the scope tags the user picked on the Guidance tab (`all-work`, `question`,
   * `lane/*`); triage adds them to every entry it splits from this message. ABSENT = no scope, the
   * entries reach whatever their subject tags reach. */
  guidance_scope?: string[];
  /** `guidance` only: the user left where its entries apply to the agent, so the triage page
   * explains every placement. ABSENT = the user picked the scope, or none. */
  guidance_agent_places?: boolean;
  /** The EARLIER message this one repeats verbatim — written by capture-time dedupe
   * (db/messages.ts `captureMessage`) or by the triage page's `covered_by` recording exit. Always
   * accompanied by `processed_at`: the row survives so the re-ask is auditable, but it is not a
   * second item of triage work. ABSENT on every row written before the field existed. */
  duplicate_of?: RecordId<'message'>;
  /** NONE/absent = not yet triaged into TODOs; set (once, first triage wins) when the message is
   * linked to a task or explicitly marked no-work — see db/messages.ts `markMessageProcessed`. */
  processed_at?: Timestamp;
  /** NONE/absent = no triage run has this message open; set (and RE-stamped, as a heartbeat) every
   * time the triage page is rendered for it — the TRIAGE lane's in-progress record, since that
   * lane holds a message and never a task. Only meaningful while `processed_at` is NONE — see
   * db/messages.ts `markMessageTriageStarted` / `countTriagingMessages`. */
  triage_started_at?: Timestamp;
  /** WHICH lane holds the checkout — the token in db/messages.ts `triageLaneToken`. Written in
   * the same conditional UPDATE as `triage_started_at`, so the two together are an exclusive
   * claim rather than a heartbeat anyone may overwrite. ABSENT = unheld. */
  triage_lane?: string;
  /** The USER took this message over from triage to edit it (the Tasks view's "Take over"). Set,
   * it holds the row OUT of the triage queue (db/messages.ts `TRIAGE_QUEUE_WHERE`) and no lane can
   * claim it; cleared when the user sends it back. ABSENT = triage may have it. */
  user_hold_at?: Timestamp;
  /** NONE/absent = fulfillment not yet confirmed; set ONLY by the explicit "request fulfilled in
   * full?" check (the `complete` page, or a `state` page toggle to done) or the `fulfillment`
   * page's no-work verdict — see db/messages.ts `markMessageAddressed` and the spec's
   * message-lifecycle section. */
  addressed_at?: Timestamp;
  /** The triage AC board: every independently verifiable outcome this message demands, in board
   * order (index N of the array is AC N+1). Written the first time a triage call states `acs`,
   * so later calls need not retype it. ABSENT = the board was never stated — which is exactly
   * how every row written before this field existed reads back, and the gate that makes blind
   * verdicts impossible depends on absence meaning "never stated", never "already stated". */
  acs?: string[];
  /** Read-only MET citations, one per AC a `fulfilled: false` verdict declared already delivered
   * by a task that was DONE/archived at the time — see `MessageAcMet`. The ONLY per-AC verdict
   * this table persists: it is what lets the board tell judged-and-met apart from never-judged,
   * which is otherwise recomputed from the current call's claims alone. ABSENT on every row
   * written before the field existed (`DEFINE FIELD` does not backfill), so every read is
   * `?? []`-guarded and no count assumes the array exists. */
  ac_met?: MessageAcMet[];
  /** WHY the fulfillment verdict was reached, in the judging agent's own words — the `reason` of
   * the `fulfillment` page's verdict, on either the true or the false side (db/messages.ts
   * `recordMessageVerdictReason`). Optional: a verdict that rests on nothing but the recorded
   * per-AC checks needs no prose. It exists so a green given on SUBSTANCE over an AC's literal
   * wording is auditable instead of indistinguishable from a clean pass. ABSENT on every row
   * written before the field existed (`DEFINE FIELD` does not backfill) and on every verdict that
   * stated none, so every read guards for it. */
  verdict_reason?: string;
  /** WHICH LANE gave the verdict this row carries — the `role` of the call that dispositioned the
   * message (`"triage"` / `"task"`, or `"unstated"` when the call named none), written by
   * db/messages.ts `recordMessageVerdictBy`. MEASURED 2026-09-09 (task 2lbdtfvslfwx6cmsge1u): a
   * zero-work verdict wrote nothing but `processed_at` + `addressed_at`, so a message legitimately
   * dispositioned was byte-identical to one consumed by any other means, and two genuine user
   * messages could not be told apart from destroyed ones. ABSENT is therefore MEANINGFUL: the row
   * left the queue WITHOUT a verdict (or predates the field — `DEFINE FIELD` does not backfill).
   */
  verdict_by?: string;
  /** Criteria that left with a task moved to another folder (db/folder-move.ts): AC `ac` (1-based)
   * now lives on message `copy` in the tracker at `folder`. A link only — progress is not
   * mirrored. ABSENT = nothing transferred. */
  transferred?: { ac: number; folder: string; copy: string }[];
  /** Every criterion was transferred: the message is done HERE without being fulfilled here, so
   * it counts neither as unfulfilled nor as fulfilled. ABSENT = not transferred whole. */
  transferred_at?: Timestamp;
  /** WHY the tracker sent this message back to triage (db/messages.ts `requeueUntaskedMessages`);
   * the triage page prints it. ABSENT = never requeued. */
  requeue_reason?: string;
  /** Shared context captured with the message (IDE selections, images) — see
   * `MessageContextEntry`. */
  context?: MessageContextEntry[];
  /** Files that arrived WITH this message (a pasted screenshot above all) — see
   * `AttachmentRecord` and `db/attachments.ts`. ABSENT on every message captured before
   * attachments existed and on every message that carries none. */
  attachments?: RecordId<'attachment'>[];
  /** Task active when this message was captured — lets agent traverse back for context. */
  task_context?: RecordId<'task'>;
  created_at: Timestamp;
}

/**
 * One stored file — today always an image pasted into a capture box. The BYTES ARE IN THE DB
 * (user ruling `q9ia45k`), base64 in `data`; `description` is the describe-once record of what an
 * agent got out of it, so later readers need not re-open it. See `db/attachments.ts`.
 */
export interface AttachmentRecord {
  id: RecordId<'attachment'>;
  /** Display name — `clipboard.png` when the clipboard carried no name. */
  name: string;
  /** MIME type as the source reported it. */
  mime: string;
  /** The file itself, base64, WITHOUT a `data:` prefix. */
  data: string;
  /** Decoded byte length, derived at write time — never trusted from the caller. */
  size: number;
  /** What an agent that opened this file reported seeing. ABSENT = nobody has looked yet. */
  description?: string;
  described_at?: Timestamp;
  created_at: Timestamp;
}

export interface ContextRecord {
  id: RecordId<'context'>;
  text: string;
  tags: string[];
  supersedes?: RecordId<'context'>;
  corrects?: RecordId<'context'>[];
  counter?: number;
  /** `user` when the user wrote it — never orphan-expired. */
  author?: 'user';
  /**
   * The 384-d semantic vector (`context_embedding`, HNSW). ALWAYS stored, but OPTIONAL here for
   * the same reason as `TaskRecord.embedding`: every context reader except
   * `findNearDuplicateContextPairs` `OMIT`s it, since none of them look at the floats.
   */
  embedding?: number[];
  created_at: Timestamp;
  updated_at: Timestamp;
}

/**
 * ONE entry in the per-tag topic index — a reusable rule, pattern, preference or standing answer,
 * filed under the SUBJECT it is about rather than under any task. The thing the user asked for so
 * that "we strive for the best UI/UX/DX/AX ever possible" is said ONCE and read by every worker
 * whose task touches `ui`, instead of being restated on each one.
 *
 * Not a `ContextRecord`, and the difference is lifetime, not shape: a context row is born owned by
 * the tasks that cite it and counts down to deletion the moment none do, which is exactly wrong
 * for a standing rule — the rule has to survive the last task that needed it, so that the NEXT
 * task can be briefed from it. See the `topic` DDL block.
 *
 * One row per ENTRY, not per tag. A tag accumulates entries over time and the page that writes
 * them only ever appends, so recording a second rule about the UI can never overwrite the first
 * — the same never-silently-overwrite rule `answerNote`/`answerTask` enforce.
 */
export interface TopicRecord {
  /** `id.id` is the minted handle from `newTopicId` (`t` + 6 base36 chars) — how one entry is
   * addressed for removal, since positions in a tag's list drift as entries are added. */
  id: RecordId<'topic'>;
  /**
   * The subjects this entry is filed under, e.g. `['test', 'ui']` — at least one,
   * each once. One rule can belong to several subjects at once (user note dx4c83e7), and a task
   * carrying ANY of them is briefed with it. Stored VERBATIM (trimmed only): each is matched
   * against `TaskRecord.tags`, which `retag`/`capture`/`triage` also write verbatim, so
   * lower-casing or re-punctuating here would key the index on a string no task carries and the
   * downstream injection would silently find nothing.
   */
  tags: string[];
  /** The context itself, exactly as authored — what a reader of this tag is told. */
  text: string;
  /** The ONE line the task brief prints under the title — the rule itself, stated by whoever filed
   *  the entry. Absent only on entries filed before it existed; the brief then prints the title alone. */
  rule?: string;
  /** The guidance message triage split this entry from (user note dx25c50c). Every entry from one
   *  message carries the same one, which is what lets the Guidance tab show them together and
   *  regenerate them all from an adjusted message. Absent on entries filed any other way. */
  source?: RecordId<'message'>;
  created_at: Timestamp;
  updated_at: Timestamp;
}

/**
 * DDL copied verbatim from docs/superpowers/specs/2026-07-01-interactive-progress-cli-design.md
 * § "DB Schema" (record REFERENCE clauses verified by spike/references.ts and spike/ddl.surql
 * on the native daemon — v3.0.0 originally, re-verified on the v3.2.4 it is now pinned to — and on
 * @surrealdb/wasm 3.0.3 mem:// — no capability flags, no fallback needed). Only `IF NOT EXISTS`/`OVERWRITE` idempotency modifiers were added.
 */
/**
 * `root` (optional) is the resolved project root of the tracker being connected — the folder
 * identity that binds every task to the project it belongs to. It is only known at connect time
 * (connectDb), never inside a mem:// test DB, so it is threaded through the schema application.
 */
export async function applySchema(
  db: Surreal,
  root?: string,
  serializeRepairs: <T>(run: () => Promise<T>) => Promise<T> = run => run(),
): Promise<void> {
  // The DDL half runs only when the store's recorded `SCHEMA_DDL_HASH` differs from this build's
  // (task 86xpjhrbaup2xw4wu2bo). The key is a hash of the DDL text, not a hand-bumped number: any edit to
  // `SCHEMA_DDL` re-applies it on the next connect, so a store defined by an older build still
  // gets the tightened `state` ASSERT and re-DEFINEd events (task 4g2oqoz24wng44nwrlax rejected a
  // marker for exactly that risk), while a current store skips all 150-odd statements.
  if (!(await schemaDdlCurrent(db))) await applySchemaDdl(db);
  // The REPAIR half is a write over the whole `task` table, so it runs ONLY when a read-only
  // probe says some row still needs it. See `schemaRepairsPending`.
  if (!(await schemaRepairsPending(db, root))) return;
  await serializeRepairs(async () => {
    await db.query(SCHEMA_REPAIRS);
    if (root) await db.query(CREATOR_BACKFILL, { root });
    // Imported here, not at the top: tasks.ts imports this module.
    await (await import('./tasks.ts')).rehomeRootFindings(db);
  });
}

async function applySchemaDdl(db: Surreal): Promise<void> {
  // ONE TRANSACTION, not 154. Sent bare, every statement is its own transaction with its own
  // commit, and each costs 5-25ms even as an `IF NOT EXISTS` no-op: measured 683-907ms per
  // connect on the live daemon (2026-09-26). Wrapped, the same statements measure 54-68ms. The
  // hash lands in the same transaction, so it is never recorded for a DDL that did not commit.
  // Connects racing each other (a lane herd) make that one transaction collide, and the engine
  // then reports only "The query was not executed due to a failed transaction" — not the
  // retryable conflict `retryOnConflict` knows. So a failed batch falls back to the statements
  // one at a time, which is exactly the old path and its old cost.
  try {
    await db.query(`BEGIN TRANSACTION;\n${SCHEMA_DDL}\n${RECORD_DDL_HASH}\nCOMMIT TRANSACTION;`, {
      hash: SCHEMA_DDL_HASH,
    });
  } catch {
    await db.query(SCHEMA_DDL);
    await db.query(RECORD_DDL_HASH, { hash: SCHEMA_DDL_HASH });
  }
}

const SCHEMA_DDL_HASH_ID = 'schema_version:current';
const RECORD_DDL_HASH = `DEFINE TABLE IF NOT EXISTS schema_version SCHEMALESS;
  UPSERT ${SCHEMA_DDL_HASH_ID} SET hash = $hash;`;

/** READ-ONLY. Was this store last defined by exactly this build's `SCHEMA_DDL`? A store that
 * predates the marker has no `schema_version` table, and selecting from it throws "does not
 * exist" on this strict database, so that reads as "not current". */
async function schemaDdlCurrent(db: Surreal): Promise<boolean> {
  try {
    const [stored] = await db.query<[string | undefined]>(
      `SELECT VALUE hash FROM ONLY ${SCHEMA_DDL_HASH_ID};`,
    );
    return stored === SCHEMA_DDL_HASH;
  } catch {
    return false;
  }
}

/**
 * READ-ONLY. Does any row still need one of the repair/migration passes in `SCHEMA_REPAIRS`?
 *
 * WHY THIS EXISTS (task 4g2oqoz24wng44nwrlax): the repair passes are idempotent, but idempotent
 * is not free and each one is a WRITE. They used to run on every connect, so EVERY guide-cli
 * invocation — every hook `counts`, every read-only `{"help":"ops"}`, every `search` — opened a
 * write transaction over the entire `task` table before its page ran. Measured on the live
 * tracker: one batch cost 330-900ms (roughly half the latency of a warm read-only invocation),
 * and the herd of write conflicts it created is what `withSchemaLock` had to serialise, leaving
 * the tail racer of 20 waiting 13.6s for a help page. The dominant write was the TaskQuestion.id
 * backfill, whose `WHERE array::len(questions ?? []) > 0` kept matching every question-carrying
 * task forever, long after the ids were filled.
 *
 * This probe asks the SAME conditions the passes' own WHERE clauses do, in one SELECT with
 * `LIMIT 1`, and only SELECTs — so a converged tracker connects without opening a write
 * transaction over `task` at all. Measured: 34-66ms against 3181 tasks, versus 330-900ms.
 *
 * It is a probe and not a migration marker on purpose: a marker records that a pass RAN, which is
 * not the same as "no row needs it" (three of these passes are repair sweeps for rows that drift,
 * not one-time migrations), and a marker cannot be verified against the data it claims to describe.
 *
 * Any failure answers TRUE: the pre-fix behaviour (apply, retried and serialised underneath) is
 * always safe, so a probe that cannot run must never be the reason a tracker stays unmigrated.
 */
export async function schemaRepairsPending(db: Surreal, root?: string): Promise<boolean> {
  try {
    const [taskRepairs, linkedBackfill, creatorBackfill] = await db.query<
      [boolean, boolean, boolean]
    >(
      `-- One scan, eight conditions: the legacy 'question' state, the legacy 'flagged' state, the
       -- legacy 'clarify' state (renamed 'feedback'), the started_at invariant, a tag still held
       -- as a name, a slashed tag, a
       -- question missing its id, and the task_questions_state sweep. Each disjunct is the WHERE of the pass that
       -- would fix it, so "matches nothing" means "nothing to write" by construction rather than
       -- by a claim kept in a second place.
       RETURN array::len((SELECT VALUE id FROM task
         WHERE state = 'question'
            OR state = 'flagged'
            OR state = 'clarify'
            OR (state != 'in_progress' AND started_at != NONE)
            OR array::any(tags ?? [], |$t| type::is_string($t))
            OR array::any(tags ?? [], |$t| string::contains($t.name, '/') AND !string::starts_with($t.name, 'lane/') AND !string::starts_with($t.name, 'moment/'))
            OR array::len((questions ?? []).filter(|$q| $q.id = NONE OR $q.id = '')) > 0
            OR (state != 'questions' AND state != 'done' AND state != 'archived'
                AND array::len((questions ?? []).filter(|$q| !$q.answer AND !$q.settled)) > 0)
         LIMIT 1)) > 0
         OR array::len((SELECT VALUE id FROM task
           WHERE state IN ['open', 'in_progress', 'feedback', 'questions', 'validating'] AND parent.state = 'done'
           LIMIT 1)) > 0
         -- No LIMIT here: with it this WHERE (a filter over linked messages) intermittently
         -- matched nothing on @surrealdb/wasm while the unlimited SELECT found the row.
         OR array::len((SELECT VALUE id FROM task WHERE ${ROOT_FINDING_WHERE})) > 0;
       -- The two marker-guarded backfills: pending exactly when their own guard would let them run.
       RETURN !(array::len((SELECT VALUE id FROM migration:linked_processed_backfill)) > 0
         OR array::len((SELECT VALUE id FROM message WHERE processed_at != NONE LIMIT 1)) > 0);
       RETURN !(array::len((SELECT VALUE id FROM migration:creator_backfill)) > 0
         OR array::len((SELECT VALUE id FROM task WHERE creator != NONE LIMIT 1)) > 0);`,
    );
    // `root` absent (mem:// test DBs) = no project folder to bind to, so that backfill never runs
    // and its pending flag is not a reason to open a write transaction.
    return taskRepairs || linkedBackfill || (root !== undefined && creatorBackfill);
  } catch {
    return true;
  }
}

/**
 * A root task born from a parked finding whose origin task still exists — what
 * `rehomeRootFindings` (db/tasks.ts) moves under the user ticket it was found during. Triage filed
 * these top-level before the finding was always nested (USER RULING, msg mf3yopx5oky7o3yb0rif).
 */
export const ROOT_FINDING_WHERE =
  'parent = NONE AND messages[WHERE finding_kind != NONE][0].task_context.id != NONE';

/**
 * DDL only — no task row is written here. Split out of the old single batch so the write half
 * below can be skipped; the statements and their comments are unchanged.
 */
const SCHEMA_DDL = `
  -- Every tag in the tracker, one row per name (db/tags.ts), so a tag says what it means beside
  -- its name and a tagger cannot read "ui" as two subjects (msg pab9et8nduedkmteg2y0). Generated
  -- id, not tag:<name>: task, context, topic and skill rows hold record<tag> links, so a rename
  -- touches this one row. description NONE = nobody described it yet. Defined FIRST: the tables
  -- below link to it, and their migrations create rows in it.
  DEFINE TABLE IF NOT EXISTS tag SCHEMAFULL;
  DEFINE FIELD IF NOT EXISTS name        ON tag TYPE string ASSERT string::len($value) > 0;
  DEFINE FIELD IF NOT EXISTS description ON tag TYPE option<string>;
  DEFINE FIELD IF NOT EXISTS aliases     ON tag TYPE array<string> DEFAULT [];
  DEFINE INDEX IF NOT EXISTS tag_name    ON tag FIELDS name UNIQUE;
  -- Names → tag ids, creating the row for a name that has none; an id passes through. Every write
  -- of a tags field goes through it: the field's TYPE is checked before any VALUE clause runs, so
  -- the field itself cannot take a name.
  DEFINE FUNCTION OVERWRITE fn::tag_refs($tags: option<array>) -> array<record<tag>> {
    RETURN array::distinct(($tags ?? []).map(|$t| IF type::is_record($t) { $t } ELSE {
      (SELECT VALUE id FROM tag WHERE name = $t)[0] ?? (CREATE ONLY tag SET name = $t RETURN VALUE id) }));
  };
  -- skill_tag:<tag> held skill tags' meanings; they move to tag.description and the table goes.
  -- Defined first so a store that never had it reads empty instead of failing; idempotent, since
  -- the table is gone after the first run. Runs before any fn::tag_refs below, which would
  -- otherwise create a row under one of its names first. INSERT, not FOR: the wasm engine refuses
  -- 'FOR $x IN (SELECT ...)' ("Cannot execute statement using value: NONE").
  DEFINE TABLE IF NOT EXISTS skill_tag SCHEMAFULL;
  DEFINE FIELD IF NOT EXISTS meaning ON skill_tag TYPE string;
  INSERT INTO tag (SELECT record::id(id) AS name, meaning AS description FROM skill_tag);
  REMOVE TABLE IF EXISTS skill_tag;

  -- =====================================================================
  -- task table
  -- =====================================================================

  DEFINE TABLE IF NOT EXISTS task SCHEMAFULL;

  DEFINE FIELD IF NOT EXISTS title       ON task TYPE string;
  DEFINE FIELD OVERWRITE     state       ON task TYPE string
    ASSERT $value IN ['open','in_progress','done','feedback','archived','questions','validating'];
    -- 'clarify' was RENAMED to 'feedback' (the old word read as an instruction — "go clarify
    -- this" — so agents filed user-facing decisions into it). It is GONE from this list on
    -- purpose: a row left behind in the old state would fail its next write instead of silently
    -- persisting a value the code no longer knows. The repair that moves those rows across is at
    -- the bottom of this file, with the other unguarded idempotent repairs.
    -- OVERWRITE, not IF NOT EXISTS: every OTHER field here only ever GAINED values, so skipping
    -- the re-definition on a DB that already has it is harmless. This one TIGHTENED — 'question'
    -- was removed — and IF NOT EXISTS skips exactly the databases that need it, so every
    -- tracker created while 'question' was a state kept accepting it forever (measured: the old
    -- ASSERT survives verbatim in INFO FOR TABLE task). Safe because the redefinition happens
    -- BEFORE the legacy-question migration at the bottom of this same query batch: re-defining
    -- while violating rows exist succeeds and leaves them readable (only a write to such a row
    -- would be rejected, and the migration's own write sets state='open', which conforms), so an
    -- old tracker is never made unopenable and no row is lost.
    -- NOTE: no 'blocked' state. Blockedness is DERIVED: array::len(blocked_by) > 0.
    -- One source of truth — state and blocker list can never disagree (the old CLI's
    -- [-|ids] marker occasionally drifted from its (needs:) hint; this kills that class of bug).
    -- 'questions' (plural) IS a state — unlike the removed singular legacy 'question' — but it
    -- is set ONLY by the task_questions_state EVENT below, never directly by application code:
    -- questions are still EMBEDDED on the task they're about, in its questions[] array, and the
    -- event derives this field purely from that array's unanswered count so the two can never
    -- disagree. See TaskState in this file for the full rationale.
  DEFINE FIELD IF NOT EXISTS parent      ON task TYPE option<record<task>>
    REFERENCE ON DELETE UNSET;   -- safety net; in practice children are deleted recursively by the db.ts helper first
  DEFINE FIELD IF NOT EXISTS sort_order  ON task TYPE int DEFAULT 0;          -- tasks.ts assigns creation time in ms on insert
  DEFINE FIELD IF NOT EXISTS summary     ON task TYPE string;                 -- ~10 words; display + embedding
  DEFINE FIELD OVERWRITE     tags        ON task TYPE array<record<tag>> DEFAULT [];  -- names → fn::tag_refs; rows still holding names convert in SCHEMA_REPAIRS
  DEFINE FIELD IF NOT EXISTS original    ON task TYPE option<string>;         -- verbatim user message
  DEFINE FIELD IF NOT EXISTS verify      ON task TYPE option<string>;
  DEFINE FIELD IF NOT EXISTS acs         ON task TYPE option<array<string>>;  -- AC texts this task was extracted for / linked to (see TaskRecord.acs)
  DEFINE FIELD IF NOT EXISTS ac_aliases  ON task TYPE option<array<string>>;  -- re-ask wordings of ACs already carried; NOT criteria (see TaskRecord.ac_aliases)
  DEFINE FIELD IF NOT EXISTS ac_gaps        ON task TYPE option<array<object>>;  -- unmet criteria the validate lane sent back (see TaskRecord.ac_gaps)
  DEFINE FIELD IF NOT EXISTS ac_gaps[*].ac  ON task TYPE int;
  DEFINE FIELD IF NOT EXISTS ac_gaps[*].gap ON task TYPE string;
  DEFINE FIELD IF NOT EXISTS ac_gaps[*].at  ON task TYPE datetime;
  DEFINE FIELD IF NOT EXISTS merge_candidates                ON task TYPE option<array<object>>;  -- pairs a reader must settle (see TaskRecord.merge_candidates)
  DEFINE FIELD IF NOT EXISTS merge_candidates[*].other       ON task TYPE string;
  DEFINE FIELD IF NOT EXISTS merge_candidates[*].similarity  ON task TYPE float;
  DEFINE FIELD IF NOT EXISTS merge_candidates[*].at          ON task TYPE datetime;
  DEFINE FIELD IF NOT EXISTS merge_candidates[*].settled     ON task TYPE option<string>;
  DEFINE FIELD IF NOT EXISTS merge_candidates[*].note        ON task TYPE option<string>;
  DEFINE FIELD IF NOT EXISTS why         ON task TYPE option<string>;
  DEFINE FIELD IF NOT EXISTS files       ON task TYPE array<string> DEFAULT [];
  DEFINE FIELD IF NOT EXISTS dx_notes    ON task TYPE option<string>;
  DEFINE FIELD IF NOT EXISTS footprint   ON task TYPE option<string>;
  DEFINE FIELD IF NOT EXISTS verdict_request ON task TYPE option<string>;  -- validator's request statement (see TaskRecord.verdict_request)  -- tree digest at the builder's completion (see TaskRecord.footprint)
  DEFINE FIELD IF NOT EXISTS premise_at  ON task TYPE option<number>;  -- when a worker last confirmed the task's premise (see TaskRecord.premise_at)
  DEFINE FIELD IF NOT EXISTS reviewed_at ON task TYPE option<number>;  -- when the start gate was answered polished (see TaskRecord.reviewed_at)
  DEFINE FIELD IF NOT EXISTS answer      ON task TYPE option<string>;         -- resolved [<] feedback answer only
  DEFINE FIELD IF NOT EXISTS priority_why ON task TYPE option<string>;  -- why this rank was given (see TaskRecord.priority_why); NONE on every row marked before the field existed — DEFINE FIELD does not backfill
  DEFINE FIELD OVERWRITE     priority    ON task TYPE option<float>;          -- precedence rank, lowest first; NONE = unprioritized (see TaskRecord.priority)
  DEFINE FIELD IF NOT EXISTS finding     ON task TYPE option<bool>;           -- filed as a finding; served before unmarked siblings (see TaskRecord.finding)
    -- OVERWRITE, not IF NOT EXISTS: this field was TYPE option<int>, and IF NOT EXISTS skips
    -- exactly the trackers that already have the int definition — the ones that would then
    -- reject the fractional rank that "insert between two neighbours" produces. Widening only:
    -- every stored int is a valid float, so existing marks keep their order untouched.

  -- Embedded questions (see TaskQuestion). A task with an unanswered embedded question is
  -- non-actionable: nextLeaf/counts skip it and the stop gate asks the USER (not the model),
  -- then answering reopens it — the decision can never be lost or detached from the task.
  DEFINE FIELD IF NOT EXISTS questions       ON task TYPE option<array<object>> DEFAULT [];
  DEFINE FIELD IF NOT EXISTS questions[*].id         ON task TYPE option<string>;
    -- option<string>, not string: rows written before ids existed carry none until the backfill
    -- at the bottom of this batch stamps them, and a required type would reject every write to
    -- such a row in between. Every code path that CREATES a question sets it (newQuestionId).
  DEFINE FIELD IF NOT EXISTS questions[*].ask        ON task TYPE string;
  DEFINE FIELD IF NOT EXISTS questions[*].verify     ON task TYPE option<string>;
  DEFINE FIELD IF NOT EXISTS questions[*].summary    ON task TYPE option<string>;
  DEFINE FIELD IF NOT EXISTS questions[*].answer     ON task TYPE option<string>;
  DEFINE FIELD IF NOT EXISTS questions[*].answered_at ON task TYPE option<datetime>;
    -- Settlement (see TaskQuestion.settled): the resolution recorded EVIDENCE already determines,
    -- written by a worker and kept OUT of the answer field so it can never be replayed as the user's
    -- words. settled counts as resolved in the event below; settled_by names what determined
    -- it and is mandatory at the write path (db/tasks.ts settleQuestion).
  DEFINE FIELD IF NOT EXISTS questions[*].settled    ON task TYPE option<string>;
  DEFINE FIELD IF NOT EXISTS questions[*].settled_by ON task TYPE option<string>;
  DEFINE FIELD IF NOT EXISTS questions[*].settled_at ON task TYPE option<datetime>;
    -- Retraction of a WRONG recorded answer (see TaskQuestion.answer_retracted_to): the answer
    -- itself is the user's words and is NEVER rewritten, so these sit beside it and are what make
    -- the stale wording unreadable as current. answer_retracted_to names the replacement and
    -- answer_retracted_by the evidence; both are mandatory at the write path (retractAnswer).
    -- A retraction does NOT re-park the question: the replacement carries the open decision.
  DEFINE FIELD IF NOT EXISTS questions[*].answer_retracted_to ON task TYPE option<string>;
  DEFINE FIELD IF NOT EXISTS questions[*].answer_retracted_by ON task TYPE option<string>;
  DEFINE FIELD IF NOT EXISTS questions[*].answer_retracted_at ON task TYPE option<datetime>;
    -- The USER has read the resolution and asked for it to leave the board (see
    -- TaskQuestion.acknowledged_at). Never a delete, and never part of the resolved predicate the
    -- event below evaluates: acknowledging must not change whether a question holds its task.
  DEFINE FIELD IF NOT EXISTS questions[*].acknowledged_at ON task TYPE option<datetime>;
    -- Criteria a validator asks the user to confirm by eye (see TaskQuestion.confirm_acs).
  DEFINE FIELD IF NOT EXISTS questions[*].confirm_acs    ON task TYPE option<array<int>>;
    -- Files attached WITH the answer (see TaskQuestion.attachments); attachmentsForTask lists them.
  DEFINE FIELD IF NOT EXISTS questions[*].attachments    ON task TYPE option<array<record<attachment>>>;
  DEFINE FIELD IF NOT EXISTS questions[*].attachments[*] ON task TYPE record<attachment>;
    -- Superseded wordings, oldest first (see TaskQuestion.revisions) — a corrected ask never
    -- destroys the one it replaced.
  DEFINE FIELD IF NOT EXISTS questions[*].revisions  ON task TYPE option<array<object>>;
  DEFINE FIELD IF NOT EXISTS questions[*].revisions[*].ask        ON task TYPE string;
  DEFINE FIELD IF NOT EXISTS questions[*].revisions[*].verify     ON task TYPE option<string>;
  DEFINE FIELD IF NOT EXISTS questions[*].revisions[*].summary    ON task TYPE option<string>;
  DEFINE FIELD IF NOT EXISTS questions[*].revisions[*].revised_at ON task TYPE datetime;
  DEFINE FIELD IF NOT EXISTS template    ON task TYPE option<string>;         -- JSON array of PartDraft for batch
  DEFINE FIELD IF NOT EXISTS targets     ON task TYPE option<array<string>>;  -- batch target names
  DEFINE FIELD IF NOT EXISTS legacy_id   ON task TYPE option<string>;         -- old PROGRESS.md id (migration) — keeps text mentions of old ids resolvable
  DEFINE FIELD OVERWRITE     archive_counter ON task TYPE option<int>         -- expiry countdown; NONE = active
    VALUE IF $value != NONE AND $value < 0 { 0 } ELSE { $value };
    -- FLOOR AT ZERO IN THE SCHEMA, so a negative countdown is UNREPRESENTABLE rather than
    -- repaired afterwards (task vnjzl3hphwm0kuxruz5f). The completion decrement in db/tasks.ts
    -- already skips rows at or below zero, but it was un-floored until 2026-08-30 and drove 163
    -- live rows down to -11, which display.ts stateMarker then rendered as "[archived|-11]".
    -- This VALUE clause is the second line of defence for EVERY writer of the field, not just
    -- that loop. MEASURED on a throwaway db: "SET archive_counter = -5" stores 0, "= NONE" still
    -- unsets, and a write that does not mention the field keeps its value untouched.
    -- OVERWRITE, not IF NOT EXISTS: every tracker on disk already HAS this field, and IF NOT
    -- EXISTS would skip exactly those — i.e. all of them — leaving the floor defined nowhere.
    -- Re-stating it on each start is a no-op; it does NOT backfill, so rows already negative
    -- need a one-time UPDATE (done once against the live tracker for the 163).

  -- Relationships: REFERENCE arrays — deleting a referenced record auto-removes it here
  -- (verified: spike/references.ts test 1). Unblock-on-DONE is still app-layer (done ≠ delete).
  DEFINE FIELD IF NOT EXISTS blocked_by   ON task TYPE option<array<record<task>>>
    REFERENCE ON DELETE THEN { UPDATE $this SET blocked_by -= $reference; };
  DEFINE FIELD IF NOT EXISTS related_to   ON task TYPE option<array<record<task>>>
    REFERENCE ON DELETE THEN { UPDATE $this SET related_to -= $reference; };
  DEFINE FIELD IF NOT EXISTS context_refs ON task TYPE option<array<record<context>>>
    REFERENCE ON DELETE THEN { UPDATE $this SET context_refs -= $reference; };
  DEFINE FIELD IF NOT EXISTS messages     ON task TYPE option<array<record<message>>>
    REFERENCE ON DELETE THEN { UPDATE $this SET messages -= $reference; };
    -- one user message can be linked from N tasks (one ask → several TODOs) and one task can
    -- accumulate N messages over time (later corrections/refinements) — see the message table below.
    -- Files attached WITH a context note (see TaskRecord.attachments); attachmentsForTask lists them.
  DEFINE FIELD IF NOT EXISTS attachments    ON task TYPE option<array<record<attachment>>>;
  DEFINE FIELD IF NOT EXISTS attachments[*] ON task TYPE record<attachment>;

  DEFINE FIELD IF NOT EXISTS embedding   ON task TYPE array<float>;           -- title+summary+tags vector
  DEFINE FIELD OVERWRITE     created_at  ON task TYPE datetime VALUE $before OR $value OR time::now();
    -- On every table: $before keeps the stamp on update, $value lets a create carry one. A row
    -- moved to another folder is created there with its original stamp (db/folder-move.ts);
    -- without $value, a move re-stamped every row with the moment of the move.
    -- OVERWRITE, not IF NOT EXISTS: every tracker on disk already has the $value-less clause.
  DEFINE FIELD IF NOT EXISTS updated_at  ON task TYPE datetime VALUE time::now();
  DEFINE FIELD IF NOT EXISTS creator     ON task TYPE option<string>;         -- project root path owning this task (see TaskRecord.creator)
  DEFINE FIELD IF NOT EXISTS started_at  ON task TYPE option<datetime>;       -- start of the current in-progress run (liveness AX)
  DEFINE FIELD IF NOT EXISTS entered_at  ON task TYPE option<datetime>;       -- branch first entered (see TaskRecord.entered_at)
  DEFINE FIELD IF NOT EXISTS deferred_until ON task TYPE option<datetime>;    -- not served before this time (see TaskRecord.deferred_until)
  DEFINE FIELD IF NOT EXISTS deferred_on    ON task TYPE option<string>;      -- not served until the host clears this condition
  DEFINE FIELD IF NOT EXISTS deferred_reason ON task TYPE option<string>;
  DEFINE FIELD IF NOT EXISTS completed_at ON task TYPE option<datetime>;      -- when it last entered done (see TaskRecord.completed_at)
  DEFINE FIELD IF NOT EXISTS change_notice ON task TYPE option<string>;       -- one-shot "changed while you worked it" notice (see TaskRecord.change_notice)
  DEFINE FIELD IF NOT EXISTS pending_review ON task TYPE option<bool>;        -- sticky reconcile-before-done flag (see TaskRecord.pending_review)
  DEFINE FIELD IF NOT EXISTS work_log      ON task TYPE option<array<string>>; -- handoff/progress log, append-only (see TaskRecord.work_log)
  DEFINE FIELD IF NOT EXISTS ac_checks     ON task TYPE option<array<object>>; -- durable per-AC verification, record/void via the ac page (see TaskRecord.ac_checks)
  DEFINE FIELD IF NOT EXISTS ac_checks[*].ac       ON task TYPE number;
  DEFINE FIELD IF NOT EXISTS ac_checks[*].checked  ON task TYPE string;
  DEFINE FIELD IF NOT EXISTS ac_checks[*].result   ON task TYPE string;
  DEFINE FIELD IF NOT EXISTS ac_checks[*].judgement ON task TYPE option<string>;
  DEFINE FIELD IF NOT EXISTS ac_checks[*].subtask  ON task TYPE option<string>;
  DEFINE FIELD IF NOT EXISTS ac_checks[*].exception ON task TYPE option<number>;
  DEFINE FIELD IF NOT EXISTS ac_checks[*].reachedFrom ON task TYPE option<string>;
  DEFINE FIELD IF NOT EXISTS ac_checks[*].noEntryPoint ON task TYPE option<string>;
  DEFINE FIELD IF NOT EXISTS ac_checks[*].accepted ON task TYPE option<string>;
  DEFINE FIELD IF NOT EXISTS ac_checks[*].acceptedBy ON task TYPE option<string>;
  DEFINE FIELD IF NOT EXISTS ac_checks[*].acceptedWhyNot ON task TYPE option<string>;
  DEFINE FIELD IF NOT EXISTS research      ON task TYPE option<array<object>>; -- research records the task spawned (see TaskRecord.research)
  DEFINE FIELD IF NOT EXISTS research[*].id       ON task TYPE string;
  DEFINE FIELD IF NOT EXISTS research[*].question ON task TYPE string;
  DEFINE FIELD IF NOT EXISTS research[*].context  ON task TYPE string;
  DEFINE FIELD IF NOT EXISTS research[*].skills   ON task TYPE array<string>;
  DEFINE FIELD IF NOT EXISTS research[*].state    ON task TYPE string;
  DEFINE FIELD IF NOT EXISTS research[*].answer   ON task TYPE option<string>;
  DEFINE FIELD IF NOT EXISTS research[*].read     ON task TYPE bool;
  DEFINE FIELD IF NOT EXISTS research[*].created_at ON task TYPE string;
  DEFINE FIELD IF NOT EXISTS validated_acs ON task TYPE option<array<object>>; -- the validator's own per-AC records (see TaskRecord.validated_acs)
  DEFINE FIELD IF NOT EXISTS validated_acs[*].ac      ON task TYPE number;
  DEFINE FIELD IF NOT EXISTS validated_acs[*].checked ON task TYPE string;
  DEFINE FIELD IF NOT EXISTS validated_acs[*].result  ON task TYPE string;
  DEFINE FIELD IF NOT EXISTS validated_acs[*].exception ON task TYPE option<number>;
  DEFINE FIELD IF NOT EXISTS validated_acs[*].reachedFrom ON task TYPE option<string>;
  DEFINE FIELD IF NOT EXISTS validated_acs[*].noEntryPoint ON task TYPE option<string>;
  DEFINE FIELD IF NOT EXISTS validated_acs[*].accepted ON task TYPE option<string>;
  DEFINE FIELD IF NOT EXISTS validated_acs[*].acceptedBy ON task TYPE option<string>;
  DEFINE FIELD IF NOT EXISTS validated_acs[*].acceptedWhyNot ON task TYPE option<string>;

  DEFINE INDEX IF NOT EXISTS task_state     ON task FIELDS state;
  DEFINE INDEX IF NOT EXISTS task_parent    ON task FIELDS parent;
  -- No index on tags: an element index (FIELDS tags[*]) never matches a record<tag> value, in the
  -- server (3.2.4) and the wasm engine alike, so the planner's IndexScan for 'tags CONTAINS
  -- tag:x' returned no row for any tag. A table scan returns the right rows. Same for context
  -- and topic below.
  REMOVE INDEX IF EXISTS task_tags ON task;
  DEFINE INDEX IF NOT EXISTS task_legacy    ON task FIELDS legacy_id;
  DEFINE INDEX IF NOT EXISTS task_creator   ON task FIELDS creator;
  -- Priority marks are RARE (21 of 3,503 rows) and read on every router pick: selectionForest
  -- (db/tasks.ts) seeds itself with them so a marked subtree keeps its lane, and without this
  -- index that seed is a full table scan for twenty-odd rows.
  DEFINE INDEX IF NOT EXISTS task_priority  ON task FIELDS priority;
  -- Findings are rare too, and seed selectionForest the same way (see servingRanks).
  DEFINE INDEX IF NOT EXISTS task_finding   ON task FIELDS finding;
  -- The deletion-countdown pools (listExpiringTasks / listCountingDownTasks) filter on this.
  DEFINE INDEX IF NOT EXISTS task_archive_counter ON task FIELDS archive_counter;
  DEFINE INDEX IF NOT EXISTS task_embedding ON task FIELDS embedding HNSW DIMENSION 384 DIST COSINE;

  -- Guard: a task can never block itself
  DEFINE EVENT IF NOT EXISTS task_no_self_block ON task WHEN $after != NONE THEN {
    IF $after.blocked_by CONTAINS $after.id THEN
      THROW 'task cannot block itself'
    END;
  };

  -- The ONLY code path that ever sets state to 'open' or 'questions' off the questions[] array,
  -- and it re-derives on the LEVEL of the unanswered count, on EVERY write — never on the
  -- before/after transition. The transition version shipped the bug the user reported ("How
  -- come it has open question and is open and not in questions state? Did the event not work?"):
  -- it fired once when the question was parked, and then ANY later state write stuck. The
  -- dominant path was the question page itself, which parks the question (event: -> 'questions')
  -- and then pauses the in-progress task with state='open' — so EVERY question parked on the
  -- task its worker was actually working landed back on 'open' with the question unanswered, and
  -- because questions[] never transitioned again nothing ever restored it. Measured on the live
  -- tracker before this change: 3 non-terminal tasks carried an unanswered question, all 3 read
  -- 'open', and NOT ONE row in 2802 read 'questions'.
  --
  -- Level-based, it is a self-healing invariant instead of a one-shot: any write that clobbers
  -- the state (unarchive, reopen-on-merge, a manual state page) is corrected by this same event
  -- in the same transaction, so the five call sites that write state='open' need not know about
  -- questions at all. Terminating: the nested UPDATE re-fires the event, which then finds the
  -- state already correct and stops (that is what the state guards on each branch are for, not
  -- just an optimization). Runs on CREATE too, so a task inserted with an unanswered question
  -- embedded up front lands on 'questions' even though the insert itself requested 'open'.
  --
  -- done/archived are excluded deliberately: a closed task is closed whatever it still carries,
  -- and flipping an archived row back to 'questions' would resurrect it into the live pool.
  -- !$q.answer AND !$q.settled (absent OR empty string, either side) is THE definition of
  -- UNRESOLVED; its TypeScript twin is isUnresolved() above, which must stay
  -- character-for-character equivalent — when the two drifted, stored state and every TS tally
  -- disagreed by construction. settled is a worker's evidence-backed resolution, never the
  -- user's words (those only ever land in answer), but it clears the park just the same.
  --
  -- OVERWRITE, not IF NOT EXISTS: every tracker already on disk carries the transition-only
  -- body, and IF NOT EXISTS would leave that stale event in place forever — the fix would ship
  -- to new databases only.
  --
  -- started_at = NONE on BOTH branches: this event is the highest-traffic writer of state that
  -- never routes through setTaskState (parking a question on the task being worked is exactly
  -- in_progress -> questions), and started_at means "start of the CURRENT in-progress run"
  -- (see the field definition above) — neither branch lands on in_progress, so neither may
  -- leave a stamp behind. It does NOT widen the recursion: termination rests on the STATE
  -- guards above, which the extra clause does not touch, so the nested UPDATE still re-fires
  -- once, finds the state already correct, and stops.
  DEFINE EVENT OVERWRITE task_questions_state ON task WHEN $after != NONE THEN {
    -- Resolved = the USER answered it, or a worker SETTLED it on recorded evidence. Both clear
    -- the park; only one of them may ever be read as the user's words. Mirrors isUnresolved().
    LET $unanswered = ($after.questions ?? []).filter(|$q| !$q.answer AND !$q.settled).len();
    -- A validator's confirm question (confirm_acs) just answered: the verdict is still owed, so
    -- the task goes back to the validator, not to a builder.
    LET $confirm = ($before.questions ?? []).filter(|$q| !$q.answer AND !$q.settled AND $q.confirm_acs).len();
    IF $unanswered > 0
      AND $after.state != 'questions'
      AND $after.state != 'done'
      AND $after.state != 'archived' THEN
      UPDATE $after.id SET state = 'questions', started_at = NONE
    ELSE IF $unanswered = 0 AND $after.state = 'questions' THEN
      UPDATE $after.id SET state = IF $confirm > 0 THEN 'validating' ELSE 'open' END, started_at = NONE
    END;
  };

  -- Stamps completed_at on the TRANSITION into done, because the moment it finished is the whole
  -- value: a level-based stamp would write time::now() onto every row finished before this field
  -- existed the first time anything touched it. Only when unset, so a row CREATEd already done
  -- (a folder move copies rows) keeps the stamp it carried. Cleared on any live state, level-based,
  -- so a reopened task stops claiming a completion. Archived keeps it. Terminating: the nested
  -- UPDATE does not change state, so the transition branch cannot fire again, and the clear branch
  -- finds completed_at already NONE.
  -- The validator's own per-AC records (TaskRecord.validated_acs) hold only while the work they
  -- judged stands. Any state a worker edits from (open, in_progress, feedback) clears them, so a
  -- reject or a reopen sends the next validator back to every criterion. Kept through questions
  -- (a confirm question returns to validating) and done. Terminating: the nested UPDATE leaves
  -- state alone and finds validated_acs already NONE.
  DEFINE EVENT OVERWRITE task_validated_acs_clear ON task WHEN $after != NONE THEN {
    IF $after.state IN ['open', 'in_progress', 'feedback'] AND $after.validated_acs != NONE THEN
      UPDATE $after.id SET validated_acs = NONE
    END;
  };

  DEFINE EVENT OVERWRITE task_completed_at ON task WHEN $after != NONE THEN {
    IF $after.state = 'done' AND $before.state != 'done' AND $after.completed_at = NONE THEN
      UPDATE $after.id SET completed_at = time::now()
    ELSE IF $after.state != 'done' AND $after.state != 'archived' AND $after.completed_at != NONE THEN
      UPDATE $after.id SET completed_at = NONE
    END;
  };

  -- A BRANCH ONCE ENTERED IS FINISHED FIRST (TaskRecord.entered_at). On the transition into
  -- in_progress, stamps the task and its whole parent chain, each only when unset. Terminating:
  -- the nested UPDATE writes entered_at alone, so no row it touches makes the transition.
  DEFINE EVENT OVERWRITE task_entered_at ON task WHEN $after != NONE THEN {
    IF $after.state = 'in_progress' AND $before.state != 'in_progress' THEN
      UPDATE array::concat([$after.id], $after.{..+collect}.parent ?? []).filter(|$p| $p != NONE) SET entered_at = time::now() WHERE entered_at = NONE
    END;
  };

  -- A TASK WITH AN UNFINISHED CHILD IS NEVER DONE. USER RULING, 2026-10-05: "Have open children?
  -- You are open." insertTask reopened done ancestors on create, but a child reopened, reparented
  -- or moved under a done parent left that parent done, and the Tasks tab then lost the level it
  -- stood for. Level-based on every write, from both ends: a live child reopens its done parent,
  -- and a row written done while a live child sits under it goes back to open. The nested UPDATE
  -- re-fires this event on the parent, so the reopen climbs the whole chain. Terminating: each
  -- branch writes 'open', which matches neither branch's guard on the row it writes.
  DEFINE EVENT OVERWRITE task_done_parent_reopens ON task WHEN $after != NONE THEN {
    IF $after.state NOT IN ['done', 'archived'] AND $after.parent.state = 'done' THEN
      UPDATE $after.parent SET state = 'open'
    ELSE IF $after.state = 'done'
      AND array::len((SELECT VALUE id FROM task
        WHERE parent = $after.id AND state IN ['open', 'in_progress', 'feedback', 'questions', 'validating']
        LIMIT 1)) > 0 THEN
      UPDATE $after.id SET state = 'open'
    END;
  };

  -- A FINDING NEVER SITS AT ROOT. USER RULING (msg mf3yopx5oky7o3yb0rif): every finding belongs to
  -- a user ticket at some depth. The backstop under every writer (extract, move, extend, delete):
  -- a write that MAKES a row a root finding is refused. Only the transition — a legacy root
  -- finding with no home left (db/tasks.ts rehomeRootFindings) stays writable.
  DEFINE EVENT OVERWRITE task_finding_never_root ON task WHEN $after != NONE THEN {
    IF $after.finding = true AND $after.parent = NONE
      AND ($before = NONE OR $before.finding != true OR $before.parent != NONE) THEN
      THROW 'a finding never sits at root: file it under the user ticket it was found during'
    END;
  };

  -- =====================================================================
  -- context table
  -- =====================================================================

  DEFINE TABLE IF NOT EXISTS context SCHEMAFULL;

  DEFINE FIELD IF NOT EXISTS text        ON context TYPE string;
  DEFINE FIELD OVERWRITE     tags        ON context TYPE array<record<tag>> DEFAULT [];
  DEFINE FIELD IF NOT EXISTS supersedes  ON context TYPE option<record<context>>
    REFERENCE ON DELETE UNSET;  -- superseded entry deleted → field auto-unsets (verified)

  -- Rows this one PARTLY corrects: stale on one point, right everywhere else, so they are
  -- annotated and NOT retired (that is what supersedes does). An ARRAY because one correction
  -- commonly overturns the same sentence in several rows. Pre-existing rows read NONE.
  DEFINE FIELD IF NOT EXISTS corrects    ON context TYPE option<array<record<context>>>
    REFERENCE ON DELETE THEN { UPDATE $this SET corrects -= $reference; };

  DEFINE FIELD IF NOT EXISTS author      ON context TYPE option<string>;  -- 'user' = exempt from orphan expiry
  DEFINE FIELD IF NOT EXISTS counter     ON context TYPE option<int> DEFAULT NONE;
    -- NONE  = still referenced by ≥1 task
    -- 1000→1 = counting down (no tasks reference it)
    -- 0     = marked expiring for last-chance review → delete there

  DEFINE FIELD IF NOT EXISTS embedding   ON context TYPE array<float>;        -- text+tags vector
  DEFINE FIELD OVERWRITE     created_at  ON context TYPE datetime VALUE $before OR $value OR time::now();
  DEFINE FIELD IF NOT EXISTS updated_at  ON context TYPE datetime VALUE time::now();

  REMOVE INDEX IF EXISTS context_tags ON context;
  -- The "expiring" review pool reads counter on every pass (db/context.ts
  -- listCountingDownContexts); 63 of 126 rows carry one.
  DEFINE INDEX IF NOT EXISTS context_counter   ON context FIELDS counter;
  DEFINE INDEX IF NOT EXISTS context_embedding ON context FIELDS embedding HNSW DIMENSION 384 DIST COSINE;

  -- =====================================================================
  -- topic table (see TopicRecord) — the per-tag INDEX of reusable context
  -- =====================================================================
  -- One row = one entry filed under one or more tags. Deliberately NOT the context table: a context row is
  -- owned by the tasks that cite it and is deleted once none do (see the counter field above),
  -- while a topic entry is the standing rule for a SUBJECT (ui) and outlives every
  -- task that ever read it.

  DEFINE TABLE IF NOT EXISTS topic SCHEMAFULL;

  DEFINE FIELD OVERWRITE     tags       ON topic TYPE array<record<tag>> ASSERT array::len($value) > 0;
  DEFINE FIELD IF NOT EXISTS text       ON topic TYPE string ASSERT string::len($value) > 0;
  DEFINE FIELD IF NOT EXISTS source     ON topic TYPE option<record<message>>;
  DEFINE FIELD IF NOT EXISTS rule       ON topic TYPE option<string>;
  DEFINE FIELD OVERWRITE     created_at ON topic TYPE datetime VALUE $before OR $value OR time::now();
  DEFINE FIELD IF NOT EXISTS updated_at ON topic TYPE datetime VALUE time::now();

  REMOVE INDEX IF EXISTS topic_tags ON topic;

  -- Migration of the single-tag shape (one string field 'tag'): each such row becomes the same
  -- entry under a one-element 'tags' list, then the old field and its index go. Relaxed to an
  -- option first so the row can drop it. Idempotent: once no row holds 'tag', the UPDATE matches
  -- nothing, and this block re-runs only when SCHEMA_DDL's hash changes.
  DEFINE FIELD OVERWRITE tag ON topic TYPE option<string>;
  -- The wasm engine evaluates SET on rows the WHERE rejects too: '[tag]' would be '[NONE]' there,
  -- and fn::tag_refs would create a nameless tag row.
  UPDATE topic SET tags = fn::tag_refs([tag].filter(|$n| $n != NONE)), tag = NONE WHERE tag != NONE;
  REMOVE INDEX IF EXISTS topic_tag ON topic;
  REMOVE FIELD IF EXISTS tag ON topic;
  -- Tags are FLAT (user message up7ub4paip4c2bgs3akv): an old '<area>/<subject>' tag becomes its
  -- parts, so 'mobile-app/ui' is filed under 'mobile-app' and 'ui' and no rule is lost.
  -- Tasks carrying the old tag get the same parts in SCHEMA_REPAIRS. Lane and moment tags
  -- ('lane/task', 'moment/start') are code's scope tags and stay. Idempotent: once no other tag
  -- holds '/', the UPDATE matches nothing.
  -- Reads names: it runs before the record<tag> conversion below, and only rows still holding
  -- names can carry a slashed one. An id passes through: the wasm engine evaluates SET on rows the
  -- WHERE rejects too, and those may already hold ids.
  UPDATE topic SET tags = fn::tag_refs(array::distinct(array::flatten(tags.map(|$t|
      IF type::is_record($t) OR string::starts_with($t, 'lane/') OR string::starts_with($t, 'moment/') { [$t] } ELSE { string::split($t, '/').filter(|$p| $p != '') }))))
    WHERE array::any(tags.filter(|$t| type::is_string($t)), |$t| string::contains($t, '/') AND !string::starts_with($t, 'lane/') AND !string::starts_with($t, 'moment/'));

  -- =====================================================================
  -- claude_note table (see ClaudeNoteRecord) — Mechanism B: something the USER asked CLAUDE,
  -- accumulated and answered whenever convenient, surfaced ONCE in an end-of-session report.
  -- Never a task, never a task state: it cannot gate a task's completion or be mistaken for
  -- completed work, which is exactly how the old 'clarify' (now 'feedback') task state's answer
  -- path went wrong.
  -- =====================================================================

  DEFINE TABLE IF NOT EXISTS claude_note SCHEMAFULL;

  DEFINE FIELD IF NOT EXISTS ask         ON claude_note TYPE string;
  DEFINE FIELD IF NOT EXISTS answer      ON claude_note TYPE option<string>;
  DEFINE FIELD IF NOT EXISTS answered_at ON claude_note TYPE option<datetime>;
  DEFINE FIELD IF NOT EXISTS reported_at ON claude_note TYPE option<datetime>;
  DEFINE FIELD IF NOT EXISTS acknowledged_at ON claude_note TYPE option<datetime>;  -- USER read it; absent = still on the board (see ClaudeNoteRecord.acknowledged_at)
  DEFINE FIELD IF NOT EXISTS task        ON claude_note TYPE option<record<task>>
    REFERENCE ON DELETE UNSET;
  DEFINE FIELD OVERWRITE     created_at  ON claude_note TYPE datetime VALUE $before OR $value OR time::now();

  DEFINE INDEX IF NOT EXISTS claude_note_reported ON claude_note FIELDS reported_at;

  -- =====================================================================
  -- message table
  -- =====================================================================
  -- Every user message logged via action 'a', kept verbatim and separate from any one task's
  -- 'original' field. 'prev' chains messages into a single GLOBAL chronological linked list
  -- (not per-task) — one ask can produce N tasks (all linking the SAME message, via
  -- task.messages) and one task can accumulate N messages over time (later corrections/
  -- refinements land as new message rows appended to the same task's 'messages' array).

  DEFINE TABLE IF NOT EXISTS message SCHEMAFULL;

  DEFINE FIELD IF NOT EXISTS text         ON message TYPE string;
  DEFINE FIELD IF NOT EXISTS prev         ON message TYPE option<record<message>>
    REFERENCE ON DELETE UNSET;   -- safety net; messages are never deleted by any current flow
  DEFINE FIELD IF NOT EXISTS duplicate_of ON message TYPE option<record<message>>
    REFERENCE ON DELETE UNSET;
    -- The EARLIER message this one repeats verbatim: set by ONE writer, the triage page's
    -- covered_by recording exit. Capture-time dedupe used to write it too; the 2026-09-20 ruling
    -- (every message is real work) retired that, so a repeat now arrives as its own queue item
    -- and this link only ever records a triage run's own decision. The row is kept, so a
    -- re-ask stays visible; what it loses is its place in the TRIAGE QUEUE, since processed_at is
    -- stamped alongside. NONE on every row written before the field existed (DEFINE FIELD does
    -- not backfill) and on every message that repeats nothing.
    -- NO BACKTICKS in this comment, on purpose: the whole DDL is one template literal, so a
    -- backtick here ends it and the file dies at parse time (Expected ";" ...).
  DEFINE FIELD IF NOT EXISTS processed_at ON message TYPE option<datetime>;
    -- NONE = not yet triaged into TODOs (spec: message lifecycle). Set once (first triage wins)
    -- by db/messages.ts when a task links the message or Claude marks it no-work.
  DEFINE FIELD IF NOT EXISTS triage_started_at ON message TYPE option<datetime>;
    -- The TRIAGE lane's in-progress record — twin of task.started_at, on the message, because
    -- the triage lane holds a MESSAGE and never a task (db/messages.ts markMessageTriageStarted).
    -- Re-stamped on every triage render (a heartbeat), and only meaningful while processed_at
    -- is NONE: a processed message is a finished run.
  DEFINE FIELD IF NOT EXISTS triage_lane ON message TYPE option<string>;
    -- WHICH lane holds the checkout above (db/messages.ts claimMessageForTriage). Written with
    -- triage_started_at in ONE conditional UPDATE, so the pair is the claim: a lane may take a
    -- message nobody holds, one it already holds, or one whose heartbeat has gone stale, and a
    -- second lane asking inside that window is REFUSED instead of being handed the same row.
    -- NONE on every row written before the field existed, and NONE is "unheld" — the only safe
    -- reading, since no pre-existing row is held by a run that still exists.
  DEFINE FIELD IF NOT EXISTS user_hold_at ON message TYPE option<datetime>;
    -- The USER took the message over from triage to edit it (db/messages.ts takeOverMessage).
    -- Set, the row is out of the triage queue and no lane may claim it; NONE = triage may have it.
  DEFINE FIELD IF NOT EXISTS addressed_at ON message TYPE option<datetime>;
    -- NONE = fulfillment not yet confirmed. Set ONLY by the explicit fulfillment check
    -- ("request fulfilled in full?" at completion) or the no-work verdict (f→t op p) — the
    -- verdict is Claude's judgment, deliberately stored, not derived (spec: message lifecycle);
    -- only the check's TRIGGER (all linked tasks done/archived) is derived.
  DEFINE FIELD OVERWRITE author ON message TYPE option<string>
    ASSERT $value = NONE OR $value IN ['user','claude','agent'];
    -- Provenance (spec: message table, "Provenance"): user words vs Claude AX notes vs 'agent',
    -- a finding a worker PARKED for triage (db/messages.ts parkFinding) — a Claude message that is
    -- real triage work once approved (approved_at below). OVERWRITE, not IF NOT EXISTS: this
    -- ASSERT GAINED 'agent', and IF NOT EXISTS skips every tracker that already has the field.
    -- option<string> (NOT string DEFAULT): rows created before this field existed carry NONE,
    -- and a required field would make any later UPDATE on them (e.g. processed_at marking)
    -- fail coercion. NONE counts as 'user'; insertMessage always writes the field explicitly.
    -- Every lifecycle gate (unprocessed/no-start/unaddressed/fulfillment) filters to
    -- user-authored.

  DEFINE FIELD IF NOT EXISTS approved_at ON message TYPE option<datetime>;
    -- Only read on author = 'agent' rows: NONE = parked, waiting for the user to approve it, and
    -- held OUT of the triage queue (db/messages.ts TRIAGE_QUEUE_WHERE), so an unapproved finding
    -- neither spawns triage nor gates task work. Set by the user's approval, or at park time when
    -- the global autoaccept setting is on.
  DEFINE FIELD IF NOT EXISTS finding_held_at ON message TYPE option<datetime>;
    -- Only read on author = 'agent' rows: the user put the finding on hold (db/messages.ts
    -- holdFinding). Out of the waiting list and, having no approved_at, out of the triage queue,
    -- yet not dismissed. NONE = not held.
  DEFINE FIELD IF NOT EXISTS finding_kind ON message TYPE option<string>;
    -- What an 'agent' row reports (db/messages.ts FINDING_KINDS): bug, failing-test, leftover,
    -- improvement, other — what the user's capture policy is written against.
  DEFINE FIELD IF NOT EXISTS finding_note ON message TYPE option<string>;
  DEFINE FIELD IF NOT EXISTS guidance ON message TYPE option<bool>;
  DEFINE FIELD IF NOT EXISTS guidance_scope ON message TYPE option<array<string>>;
  DEFINE FIELD IF NOT EXISTS guidance_agent_places ON message TYPE option<bool>;
    -- Set by db/messages.ts captureGuidance: the user filed these words from the Guidance tab,
    -- and the triage page prompts the worker to split them into topic-index entries. NONE = not.
    -- Only read on author = 'agent' rows: context the user added to the finding (db/messages.ts
    -- editFinding), shown to triage beside the worker's text. NONE = none added.

  DEFINE FIELD IF NOT EXISTS acs    ON message TYPE option<array<string>>;
  DEFINE FIELD IF NOT EXISTS acs[*] ON message TYPE string;
    -- The triage AC board, in board order (index N = AC N+1). Persisted so a triage run states
    -- the board ONCE instead of retyping it on every call — the retyping is what let resolution
    -- be recomputed per call and silently lose earlier ticks (db/messages.ts saveMessageAcs).
    -- option<...> (NOT array DEFAULT []): rows written before this field existed must read back
    -- ABSENT, not empty. The gate that makes blind verdicts impossible reads absence as "ACs
    -- were never stated" and refuses; a DEFAULT would make every pre-existing message look like
    -- a board had been stated (an empty one), which is the zero-work shape — so a default would
    -- turn the safety property off for the entire existing table. No backfill for the same
    -- reason: an untriaged message SHOULD have no board.

  DEFINE FIELD IF NOT EXISTS ac_met         ON message TYPE option<array<object>>;
  DEFINE FIELD IF NOT EXISTS ac_met[*].ac   ON message TYPE int;
  DEFINE FIELD IF NOT EXISTS ac_met[*].task ON message TYPE record<task>;
  DEFINE FIELD IF NOT EXISTS ac_met[*].at   ON message TYPE datetime;
    -- Read-only MET citations (db/messages.ts recordMessageAcMet): AC N was delivered by a task
    -- that was already done/archived when the verdict was given. Nothing is owed and nothing was
    -- created -- the cited task's own 'acs' are untouched, which is what separates a citation from
    -- the link half of the same verdict (task.messages + appendAcToTask).
    -- option<...> (NOT array DEFAULT []) for the same reason as 'acs' above: rows written before
    -- this field existed must read back ABSENT, and every reader treats NONE as "no citations".

  DEFINE FIELD IF NOT EXISTS verdict_reason ON message TYPE option<string>;
    -- WHY the fulfillment verdict was reached (db/messages.ts recordMessageVerdictReason), on
    -- either the true or the false side. option<...> with NO DEFAULT: a verdict that states no
    -- rationale, and every row written before this field existed, must read back ABSENT rather
    -- than as an empty rationale. No backfill is needed or possible -- DEFINE FIELD does not
    -- backfill, and a verdict already given cannot have its reasoning reconstructed.

  DEFINE FIELD IF NOT EXISTS requeue_reason ON message TYPE option<string>;
  DEFINE FIELD IF NOT EXISTS transferred          ON message TYPE option<array<object>>;
  DEFINE FIELD IF NOT EXISTS transferred[*].ac     ON message TYPE int;
  DEFINE FIELD IF NOT EXISTS transferred[*].folder ON message TYPE string;
  DEFINE FIELD IF NOT EXISTS transferred[*].copy   ON message TYPE string;
  DEFINE FIELD IF NOT EXISTS transferred_at        ON message TYPE option<datetime>;
    -- db/folder-move.ts: criteria moved with a task to another folder, linked to the copy there.
    -- transferred_at = every criterion moved; the row then counts as neither unfulfilled nor
    -- fulfilled. NONE = nothing / not everything transferred.
    -- WHY the tracker put a processed message back in the triage queue (db/messages.ts
    -- requeueUntaskedMessages). Printed on the triage page. NONE = never requeued.

  DEFINE FIELD IF NOT EXISTS verdict_by ON message TYPE option<string>;
    -- WHICH lane gave the verdict (db/messages.ts recordMessageVerdictBy): the 'role' of the
    -- dispositioning call. option<...> with NO DEFAULT because ABSENCE IS THE SIGNAL -- a row
    -- that left the queue with no verdict at all must read back ABSENT, which is the only field
    -- separating it from a legitimate zero-work verdict (task 2lbdtfvslfwx6cmsge1u).

  -- Shared context that arrived WITH the message (spec: message table, "Shared context").
  -- Selections snapshot the selected TEXT as the durable anchor; file+lines are at-capture
  -- hints only (line numbers drift). Images (forward-compatible) hold a path relative to
  -- <root>/.guide/ — blobs stay on the filesystem, never in the DB.
  DEFINE FIELD IF NOT EXISTS context          ON message TYPE option<array<object>>;
  DEFINE FIELD IF NOT EXISTS context[*].kind  ON message TYPE string;
  DEFINE FIELD IF NOT EXISTS context[*].file  ON message TYPE option<string>;
  DEFINE FIELD IF NOT EXISTS context[*].lines ON message TYPE option<string>;
  DEFINE FIELD IF NOT EXISTS context[*].text  ON message TYPE option<string>;
  DEFINE FIELD IF NOT EXISTS context[*].path  ON message TYPE option<string>;

  -- Files that arrived WITH this message — a pasted screenshot above all (see the attachment
  -- table below). Record links, so the bytes are never re-read by the message reads that only
  -- want the words. option<...> with no DEFAULT: every row written before this field existed
  -- must read back ABSENT, and every reader guards with ?? [].
  DEFINE FIELD IF NOT EXISTS attachments    ON message TYPE option<array<record<attachment>>>;
  DEFINE FIELD IF NOT EXISTS attachments[*] ON message TYPE record<attachment>;

  DEFINE FIELD IF NOT EXISTS task_context ON message TYPE option<record<task>>;
    -- Task active when message was captured — agent travels messages back for context.

  DEFINE FIELD OVERWRITE     created_at   ON message TYPE datetime VALUE $before OR $value OR time::now();

  -- The message table had NO index at all, so every lifecycle read — the unprocessed queue, the
  -- triage-in-progress tally, the unaddressed pool, the chain successor — was a full scan of all
  -- 2,245 rows to find the handful that are still open. These cover the four columns those reads
  -- actually filter on. NOTE that only a POSITIVE predicate can use them (= NONE can; != NONE
  -- and NOT IN fall back to a table scan — see LIVE_STATES in db/tasks.ts), which is why the
  -- queue reads are spelled "processed_at = NONE".
  DEFINE INDEX IF NOT EXISTS message_processed ON message FIELDS processed_at;
  DEFINE INDEX IF NOT EXISTS message_addressed ON message FIELDS addressed_at;
  DEFINE INDEX IF NOT EXISTS message_author    ON message FIELDS author;
  DEFINE INDEX IF NOT EXISTS message_prev      ON message FIELDS prev;

  -- =====================================================================
  -- session_state table
  -- =====================================================================
  -- The machinery counters the hooks keep between their own invocations (see db/session-state.ts
  -- for what each one is): the Stop gate's continue budget, its ask-mode flag and last-counts
  -- blob, the per-worker twins of those, the one-shot worker-returned marker, the PreToolUse
  -- scan cursor, and the transcript sweep's dedupe set. All of it used to be one tiny file per
  -- session per counter in '.guide/', sitting right next to this database and asking why.
  --
  -- The record id IS the key -- session_state:[<scope>, <key>] -- so a row can never disagree
  -- with the pair it is filed under. The scope is the session id, except for the sweep dedupe
  -- set, whose scope is the transcript basename (guide-cli is handed a transcript path, never a
  -- session id). The value is a string for every key: it is exactly what the files held, and the
  -- callers that want a number parse it the same way they parsed the file.
  --
  -- Read and written from TWO doors on purpose. guide-cli uses the client it already holds; the
  -- plugin's hooks are bash and speak to this same daemon over HTTP with one curl, because
  -- spawning guide-cli to read one integer costs ~1.6s in a hook whose entire budget is a few
  -- milliseconds. Both write the shape defined here, and hooks/state.sh says so.

  DEFINE TABLE IF NOT EXISTS session_state SCHEMAFULL;

  DEFINE FIELD IF NOT EXISTS value      ON session_state TYPE string;
  DEFINE FIELD IF NOT EXISTS updated_at ON session_state TYPE datetime DEFAULT time::now();
    -- The freshness eviction reads: a scope nothing has touched for the TTL is a session that is
    -- gone (db/session-state.ts evictStaleSessionState). DEFAULT and not VALUE, so every writer
    -- stamps it EXPLICITLY -- a VALUE time::now() clause would be tidier but it also OVERRIDES an
    -- assignment, which leaves no way to write a row that is genuinely old and therefore no way
    -- to test that eviction discriminates at all. The hazard the explicit stamp introduces (a
    -- writer that updates the value and forgets, freezing the row at its creation time until
    -- eviction takes a live session) is guarded directly in db/session-state.test.ts.

  -- =====================================================================
  -- attachment table
  -- =====================================================================
  -- Binary context that arrived WITH an ask: the screenshot a user pastes into a capture box.
  -- USER RULING (question q9ia45k on task pq48wvnxk2it1h64f4v0): the bytes live IN THE DATABASE,
  -- not as loose files under .guide/ and not as a data URI inside the task text. Stored base64 in
  -- a string field, because every door onto this store (JS SDK, the hooks curl to /sql, this
  -- CLI's JSON argument) carries JSON and base64 is what all three round-trip unchanged.
  -- Linked FROM message.attachments below; a task reaches them through its messages.
  DEFINE TABLE IF NOT EXISTS attachment SCHEMAFULL;

  DEFINE FIELD IF NOT EXISTS name        ON attachment TYPE string;
  DEFINE FIELD IF NOT EXISTS mime        ON attachment TYPE string;
  DEFINE FIELD IF NOT EXISTS data        ON attachment TYPE string;   -- base64, no data: prefix
  DEFINE FIELD IF NOT EXISTS size        ON attachment TYPE int;      -- DECODED bytes
  DEFINE FIELD IF NOT EXISTS description ON attachment TYPE option<string>;
    -- DESCRIBE-ONCE (same ruling): what an agent that opened this file got out of it, stored next
    -- to the bytes so the next reader spends no tokens re-opening it. option<...> with no DEFAULT:
    -- ABSENCE IS THE SIGNAL that nobody has looked yet, and that is what the listing prompts on.
  DEFINE FIELD IF NOT EXISTS described_at ON attachment TYPE option<datetime>;
  DEFINE FIELD OVERWRITE     created_at  ON attachment TYPE datetime VALUE $before OR $value OR time::now();

  -- Tracker-wide settings the USER sets (db/settings.ts), one row per key: setting:<key>. Not
  -- session_state, which evicts a scope nobody touched for 7 days — a setting must outlive that.
  DEFINE TABLE IF NOT EXISTS setting SCHEMAFULL;
  DEFINE FIELD IF NOT EXISTS value      ON setting TYPE string;
  DEFINE FIELD IF NOT EXISTS updated_at ON setting TYPE datetime VALUE time::now();

  -- A call only the user can make that came out of the lanes (db/lane-questions.ts): linked to 0..N
  -- tasks by record reference, zero valid. While unanswered it holds the landing of exactly the
  -- linked tasks; the answer releases them.
  DEFINE TABLE IF NOT EXISTS lane_question SCHEMAFULL;
  DEFINE FIELD IF NOT EXISTS ask         ON lane_question TYPE string;
  DEFINE FIELD IF NOT EXISTS tasks       ON lane_question TYPE array<record<task>> DEFAULT [];
  DEFINE FIELD IF NOT EXISTS answer      ON lane_question TYPE option<string>;
  DEFINE FIELD IF NOT EXISTS qid         ON lane_question TYPE option<string>;
  DEFINE FIELD IF NOT EXISTS answered_at ON lane_question TYPE option<datetime>;
  DEFINE FIELD OVERWRITE     created_at  ON lane_question TYPE datetime VALUE $before OR $value OR time::now();

  -- Skills agents are offered, tagged once per content hash (db/skills.ts), one row per skill:
  -- skill:<name>. tags NONE = not tagged for this hash yet; the host's next sync tags it.
  DEFINE TABLE IF NOT EXISTS skill SCHEMAFULL;
  DEFINE FIELD IF NOT EXISTS hash        ON skill TYPE string;
  DEFINE FIELD IF NOT EXISTS description ON skill TYPE string;
  DEFINE FIELD IF NOT EXISTS location    ON skill TYPE option<string>;
  DEFINE FIELD OVERWRITE     tags        ON skill TYPE option<array<record<tag>>>;

  -- Rows from before tags were record<tag> links still hold names: each becomes the tag's id,
  -- creating the tag row a name lacks. updated_at is held for the pass — a format change is not
  -- an edit. Task rows convert in SCHEMA_REPAIRS (this half writes no task row). Idempotent: the
  -- WHERE matches only rows still holding a name.
  DEFINE FIELD OVERWRITE updated_at ON context TYPE datetime VALUE $value;
  UPDATE context SET tags = fn::tag_refs(tags) WHERE array::any(tags ?? [], |$t| type::is_string($t));
  DEFINE FIELD OVERWRITE updated_at ON context TYPE datetime VALUE time::now();
  DEFINE FIELD OVERWRITE updated_at ON topic TYPE datetime VALUE $value;
  UPDATE topic SET tags = fn::tag_refs(tags) WHERE array::any(tags ?? [], |$t| type::is_string($t));
  -- The flat-tag pass above once split moment tags too, so 'moment/start' sat as 'moment' +
  -- 'start' (t5wbd431r6i9cfp1k9co): fold them back. Guarded inside SET as well, since the wasm
  -- engine evaluates it on rows the WHERE rejects and fn::tag_refs would create the moment tag
  -- for a row that only carries 'start'. An entry with 'moment' and no moment word is left alone:
  -- it would end with no tag. Idempotent: once no entry holds 'moment', nothing matches.
  UPDATE topic SET tags = IF array::any(tags, |$t| $t.name = 'moment')
      AND array::any(tags, |$t| $t.name IN ['start', 'progress', 'end']) {
      fn::tag_refs(array::distinct(array::flatten(tags.map(|$t|
        IF $t.name = 'moment' { [] } ELSE IF $t.name IN ['start', 'progress', 'end'] { ['moment/' + $t.name] } ELSE { [$t] }))))
    } ELSE { tags }
    WHERE array::any(tags, |$t| $t.name = 'moment') AND array::any(tags, |$t| $t.name IN ['start', 'progress', 'end']);
  DEFINE FIELD OVERWRITE updated_at ON topic TYPE datetime VALUE time::now();
  UPDATE skill SET tags = fn::tag_refs(tags) WHERE array::any(tags ?? [], |$t| type::is_string($t));

  -- Where one-time migrations record that they ran. Without this the backfill below cannot tell
  -- a pre-lifecycle row from one a human deliberately sent back for re-processing.
  DEFINE TABLE IF NOT EXISTS migration SCHEMAFULL;
  DEFINE FIELD IF NOT EXISTS ran_at ON migration TYPE datetime VALUE $before OR time::now();
    -- $before wins, so the stamp records the FIRST run (same idiom as message.created_at).

  -- Tasks tagged while the split moment rows sat in the topic index carry the words as subjects
  -- ('start', 'end'), which name none: strip them ONCE, so a subject someone names later stays.
  -- updated_at held, as in the task tag pass of SCHEMA_REPAIRS. Rows still holding names convert
  -- there.
  IF array::len((SELECT VALUE id FROM migration:moment_word_tags)) = 0 {
    DEFINE FIELD OVERWRITE updated_at ON task TYPE datetime VALUE $value;
    UPDATE task SET tags = tags.filter(|$t| $t.name NOT IN ['moment', 'start', 'progress', 'end'])
      WHERE array::all(tags ?? [], |$t| type::is_record($t))
        AND array::any(tags ?? [], |$t| $t.name IN ['moment', 'start', 'progress', 'end']);
    DEFINE FIELD OVERWRITE updated_at ON task TYPE datetime VALUE time::now();
    UPSERT migration:moment_word_tags SET ran_at = time::now();
  };
  -- The moment fold leaves the word tags' rows behind with nothing pointing at them, and
  -- tag-alias still answers for them (msg t2m71whzvv5lzd9iee79). Delete those no task, context,
  -- topic or skill row references. Only these words: an unreferenced tag elsewhere may be one the
  -- user described or aliased on purpose (the seeded 'ui', 'vcs', 'test').
  LET $tag_refs = array::flatten([
    (SELECT VALUE tags FROM task), (SELECT VALUE tags FROM context),
    (SELECT VALUE tags FROM topic), (SELECT VALUE tags ?? [] FROM skill)]);
  DELETE tag WHERE name IN ['moment', 'start', 'progress', 'end'] AND id NOTINSIDE array::flatten($tag_refs);

  -- The tag aliases topics.ts once hardcoded, seeded ONCE as data: after that the
  -- tag-alias page owns them, and an alias the user removed must stay removed on the next apply.
  IF array::len((SELECT VALUE id FROM migration:tag_alias_seed)) = 0 {
    UPSERT tag SET name = 'ui', aliases = array::union(aliases ?? [], ['ux']) WHERE name = 'ui';
    UPSERT tag SET name = 'vcs', aliases = array::union(aliases ?? [], ['${SEED.vcs.name}', 'version-control']) WHERE name = 'vcs';
    UPSERT tag SET name = 'test', aliases = array::union(aliases ?? [], ['tdd']) WHERE name = 'test';
    UPSERT migration:tag_alias_seed SET ran_at = time::now();
  };
`;

const SCHEMA_DDL_HASH = createHash('sha256').update(SCHEMA_DDL).digest('hex');

/**
 * The WRITE half: two marker-guarded one-time backfills and five table-wide repair passes over
 * `task`. Run ONLY when `schemaRepairsPending` says a row still needs one of them — the passes
 * themselves are unchanged, and each is still idempotent on its own, which is what makes running
 * them again (after a probe that cannot be perfectly certain) safe.
 */
const SCHEMA_REPAIRS = `
  -- Task rows from before tags were record<tag> links still hold names: each becomes the tag's id
  -- (fn::tag_refs, in SCHEMA_DDL), the twin of the context/topic/skill pass there. updated_at is
  -- held for the pass — a format change is not an edit, and validation and finished-task order
  -- read it. FIRST among the task passes: until a row converts, any write to it fails the
  -- record<tag> type. Idempotent: the WHERE matches only rows still holding a name.
  DEFINE FIELD OVERWRITE updated_at ON task TYPE datetime VALUE $value;
  UPDATE task SET tags = fn::tag_refs(tags) WHERE array::any(tags ?? [], |$t| type::is_string($t));
  DEFINE FIELD OVERWRITE updated_at ON task TYPE datetime VALUE time::now();

  -- One-time backfill for rows created before the lifecycle fields existed: any message a task
  -- already links was, by definition, triaged when it was linked. Runs at most ONCE, guarded by
  -- the marker below — this file is re-applied on EVERY process start, and re-running it undid
  -- every retriage: the retriage page keeps a message's task links on purpose, so "linked" stops
  -- being proof of "triaged" the moment a human reopens one. Also skipped when any message already
  -- carries processed_at, which means the DB post-dates the lifecycle and has nothing to
  -- backfill (that is what marks pre-existing DBs, where this ran unguarded, as done).
  -- addressed_at is deliberately NOT backfilled — fulfillment is an explicit judgment, never
  -- inferred (spec: message lifecycle, gate 2).
  LET $backfill_done =
    array::len((SELECT VALUE id FROM migration:linked_processed_backfill)) > 0
    OR array::len((SELECT VALUE id FROM message WHERE processed_at != NONE LIMIT 1)) > 0;
  LET $linked_messages = IF $backfill_done { [] } ELSE {
    array::distinct(array::flatten((SELECT VALUE messages FROM task WHERE messages != NONE)))
  };
  UPDATE message SET processed_at = time::now()
    WHERE processed_at = NONE AND id IN $linked_messages;
  UPSERT migration:linked_processed_backfill SET ran_at = time::now();

  -- One-time migration of the LEGACY question path: 'question'-state tasks (both the parked
  -- work task and the separate 'capture type:question' rows) become open tasks carrying the
  -- decision as an embedded question ON THEMSELVES. Nothing is lost — ask/verify/summary/answer
  -- all survive; a recorded answer stays recorded (task opens, decision is context). Idempotent:
  -- the WHERE filters to rows still in the legacy state. No legacy path remains — 'question' is
  -- gone from the state ASSERT above, so any row still holding it is migrated here on every
  -- startup until none exist. APPENDS (never assigns): a legacy row that already carries an
  -- embedded question keeps it — replacing the array would drop a decision that was already
  -- parked on the task, which is the exact loss this whole migration exists to prevent.
  UPDATE task SET
    questions = array::concat($this.questions ?? [], [
      { ask: $this.title, verify: $this.verify, summary: $this.summary, answer: $this.answer }
    ]),
    answer = NONE,
    state = 'open'
  WHERE state = 'question';

  -- Backfill of TaskQuestion.id: every question written before ids existed (including the one
  -- the legacy migration directly above may have just appended, which is why this runs AFTER
  -- it) gets a stable handle. Runs on every startup, unguarded, because it is IDEMPOTENT by
  -- construction rather than by a migration marker: the |$q| body rewrites ONLY questions whose
  -- id is missing or empty and returns every other one untouched, so an id the user has already
  -- been shown is never regenerated. Same format as newQuestionId() in this file.
  UPDATE task SET questions = array::map(questions ?? [], |$q| {
    IF $q.id = NONE OR $q.id = '' {
      object::from_entries(array::concat(object::entries($q), [
        ['id', string::concat('q', string::lowercase(rand::string(6)))]
      ]))
    } ELSE {
      $q
    }
  }) WHERE array::len(questions ?? []) > 0;
    -- (questions ?? []) on BOTH sides, never a questions != NONE filter: rows written before
    -- the field existed carry NONE, the live tracker is full of them, and array::map(NONE) is a
    -- hard error that aborts the WHOLE schema batch — i.e. every CLI invocation — instead of
    -- skipping the row. Measured against the live DB (1844 tasks, most carrying no questions).

  -- One-time migration of the LEGACY 'flagged' state: never a value in TaskState or the ASSERT
  -- above, it was written into the live tracker before the enum was enforced (same predates-the-
  -- ASSERT situation the legacy 'question' migration above handles). There is no structure to
  -- carry forward — unlike a question, a flagged row holds no separate decision to preserve — so
  -- it lands on the terminal state closest to "no further work needed": archived. Idempotent:
  -- the WHERE filters to rows still in the legacy state, so re-running never re-touches an
  -- already-migrated row.
  UPDATE task SET state = 'archived', started_at = NONE WHERE state = 'flagged';

  -- Flat tags on tasks, the twin of the topic migration in SCHEMA_DDL: a task still carrying
  -- 'mobile-app/ui' gets 'mobile-app' and 'ui', the tags its guidance now sits under.
  -- Lane and moment tags stay. Idempotent: the WHERE matches only tasks still holding a slashed tag.
  UPDATE task SET tags = fn::tag_refs(array::distinct(array::flatten((tags ?? []).map(|$t|
      IF string::starts_with($t.name, 'lane/') OR string::starts_with($t.name, 'moment/') { [$t.name] } ELSE { string::split($t.name, '/').filter(|$p| $p != '') }))))
    WHERE array::any(tags ?? [], |$t| string::contains($t.name, '/') AND !string::starts_with($t.name, 'lane/') AND !string::starts_with($t.name, 'moment/'));

  -- Repair pass for task_questions_state (defined above), for rows the event cannot reach on its
  -- own: it re-derives on every WRITE, but a task nobody writes to keeps whatever wrong state a
  -- pre-fix clobber left on it. This sweeps those.
  --
  -- UNGUARDED, unlike every other migration here, and no marker: it is idempotent BY
  -- CONSTRUCTION (same idiom as the TaskQuestion.id backfill above) because its WHERE matches
  -- only rows that are already wrong, so a second run is a no-op. It used to be marker-guarded
  -- so that a human could deliberately hold such a task on 'open' — that "deliberate override"
  -- IS the bug the user reported, and the level-based event overwrites it on the next write
  -- anyway, so the guard only made the two paths disagree about which rows they would fix.
  -- Same three state exclusions as the event, for the same reason: a done/archived row stays
  -- closed whatever it still carries.
  UPDATE task SET state = 'questions', started_at = NONE
    WHERE state != 'questions'
    AND state != 'done'
    AND state != 'archived'
    AND array::len((questions ?? []).filter(|$q| !$q.answer AND !$q.settled)) > 0;
  -- !$q.answer AND !$q.settled, character-for-character the event's predicate and
  -- isUnresolved()'s, and NOT !$q.answer alone: a settled question is resolved (see
  -- TaskQuestion.settled). While this sweep tested the answer alone it matched every task
  -- carrying a settled question, on every connect, and since it also clears started_at the row
  -- went in_progress -> 'questions', whereupon the event found 0 unresolved and carried it on to
  -- 'open'. Measured on the live tracker 2026-09-07 (ox0qmep4nmr088fzif02): start printed
  -- '[in-progress]' and the next invocation's show printed '[open]', so the Edit/Write
  -- edit-guard saw '0 in-progress' and no worker could edit a file for the task at all.
  -- The mirror direction (a 'questions' row whose questions are all answered) needs no sweep:
  -- answering one is itself a write to questions[], so the event has already fired on it. Same
  -- for settling: settleQuestion writes the whole questions array back (db/tasks.ts).

  -- Repair pass for started_at, declared above as "start of the CURRENT in-progress run": a row
  -- that is not in_progress must not carry one. setTaskState has always cleared it on the way
  -- out, but SIX writers moved a row out of in_progress by writing state alone -- the event and
  -- the sweep just above, answerTask's feedback branch, unarchive, archiveAllDone and the
  -- flagged migration. All six now clear it; every tracker already on disk still holds the rows
  -- they stamped, and no live path would ever revisit them.
  --
  -- UNGUARDED and markerless, exactly like the questions sweep above and for the same reason:
  -- idempotent BY CONSTRUCTION, because the WHERE selects only rows that already violate the
  -- invariant, so a second run matches nothing. Cheap for the same reason -- state is indexed,
  -- and this is strictly less work than the per-row questions filter above.
  UPDATE task SET started_at = NONE WHERE state != 'in_progress' AND started_at != NONE;

  -- Backfill for entered_at, on rows stamped before the event existed: a live task that is running
  -- or has logged progress was entered. Its own row only; idempotent, the WHERE skips stamped rows.
  UPDATE task SET entered_at = updated_at
    WHERE entered_at = NONE AND state IN ['open', 'in_progress', 'feedback', 'questions', 'validating']
      AND (state = 'in_progress' OR array::len(work_log ?? []) > 0);

  -- Rename repair for the state formerly called 'clarify', now 'feedback' (see the state field
  -- ASSERT above for why the old word was dropped rather than kept as an accepted alias). The
  -- ASSERT no longer admits 'clarify', so a row left in it would fail its NEXT write rather than
  -- silently persisting -- and, worse, would be invisible to every listing that enumerates the
  -- known states. This moves them across.
  --
  -- UNGUARDED and markerless for the same reason as the two sweeps above: idempotent BY
  -- CONSTRUCTION, because after the first run no row matches state = 'clarify' ever again --
  -- nothing in the code can write that value back.
  UPDATE task SET state = 'feedback' WHERE state = 'clarify';

  -- Repair pass for task_done_parent_reopens (defined above): rows done before the event existed
  -- while a child stayed live. Reopening each such parent re-fires the event on it, which reopens
  -- its own done parent in turn. Idempotent by construction like the sweeps above: the WHERE
  -- matches only live rows whose parent is done, and none remain after one run.
  UPDATE (SELECT VALUE parent FROM task
    WHERE state IN ['open', 'in_progress', 'feedback', 'questions', 'validating'] AND parent.state = 'done')
    SET state = 'open';
`;

/**
 * One-time backfill of the folder identity: every task written before the `creator` field existed
 * carries NONE (the whole monorepo tracker predates it). Stamp them with the tracker's own project
 * root ONCE — the same guarded idiom as the lifecycle backfills above — so existing tasks map to
 * the folder that owns them and become eligible for the same routing as new ones. Binds $root,
 * which is why it is a separate query; it is skipped entirely when the caller has no root (mem://
 * test DBs, where there is no project folder to bind to).
 */
const CREATOR_BACKFILL = `LET $backfill_done =
    array::len((SELECT VALUE id FROM migration:creator_backfill)) > 0
    OR array::len((SELECT VALUE id FROM task WHERE creator != NONE LIMIT 1)) > 0;
  IF $backfill_done {
    UPSERT migration:creator_backfill SET ran_at = time::now();
  } ELSE {
    UPDATE task SET creator = $root WHERE creator = NONE;
    UPSERT migration:creator_backfill SET ran_at = time::now();
  }`;
