import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DateTime, RecordId, type Surreal } from 'surrealdb';
import type {
  ClaudeNoteRecord,
  ContextRecord,
  MessageRecord,
  TaskQuestion,
  TaskRecord,
  TaskState,
} from './db/schema.ts';
import type { WatchResult } from './watch.ts';
import {
  ArgvKind,
  echoReceived,
  emptyStdinPrompt,
  resolveArgvRequests,
  shellDamagePrompt,
} from './argv.ts';
import { onEditGuard } from '../engine/engine.ts';
import { CLI, ExitSignal } from './cli-env.ts';
import {
  attachmentBySid,
  type AttachmentInput,
  attachmentListing,
  attachmentsForMessage,
  attachmentsForTask,
  captureAttachments,
  describeAttachment,
  humanSize,
} from './db/attachments.ts';
import { isRetryableConflict } from './db/conflict.ts';
import { insertContext, linkContext, supersedeContext } from './db/context.ts';
import { connectDb, findProjectRoot } from './db/daemon.ts';
import { createMemDb } from './db/engine.ts';
import {
  clearChangeBell,
  clearStopRequest,
  hasGuideDir,
  requestStop,
  stopRequested,
} from './db/guide-dir.ts';
import {
  appendMessageToTask,
  captureUserWords,
  claimMessageForTriage,
  countTriagingMessages,
  countUnprocessedMessages,
  insertMessage,
  latestMessage,
  markMessageAddressed,
  markMessageTriageStarted,
  saveMessageAcs,
} from './db/messages.ts';
import { insertNote, listUnreportedAnsweredNotes, markNotesReported } from './db/notes.ts';
import { dateOf, newQuestionId } from './db/schema.ts';
import { printChildTakeovers, stampPresence } from './db/takeover.ts';
import {
  activeRunAgeSeconds,
  activeTask,
  appendWorkLog,
  counts,
  findTaskByShortId,
  insertTask,
  listOpenQuestions,
  OPTIONAL_KEYS,
  takeChangeNotice,
  taskCreateSet,
} from './db/tasks.ts';
import {
  captureSweptPrompts,
  planSweep,
  type SweepPlan,
  transcriptPrompts,
} from './db/transcript.ts';
import { orphansSince, readProcessTable, stopLeftovers } from '../extension/run-descendants.ts';
import { countsStatusLine, orchestrationState, progressSince, shortId } from './display.ts';
import { readLiveLane } from './live-lane.ts';
import { askSocket, type BrokerReply, type BrokerRequest, MCP_SOCKET_ENV } from './mcp-broker.ts';
import { withStepLog } from './step-log.ts';
import { printObstaclePrompt, routedAllClear, runStep } from './step.ts';
import { watchFailure, watchLane, WatchOutcome, WatchRole } from './watch.ts';

interface SeedTask {
  title: string;
  summary?: string;
  state?: TaskState;
  fixedId?: string;
  /** Messages with PINNED ids, so a spec can name one in a request it fixes before the run.
   *  `processed: true` additionally stamps the lifecycle pair, which is the one message state no
   *  other directive can pin: a message ALREADY out of the queue while its id stays quotable.
   *  `finding: true` writes it as a PARKED finding (`author = 'agent'`, not yet approved). */
  fixedMessages?: {
    id: string;
    text: string;
    processed?: boolean;
    finding?: boolean;
    /** Checked out to a live triage lane (`seed-lane`), the state the Tasks view shows disabled. */
    triaging?: boolean;
    /** Linked to this task, as `messageTexts` are — a linked message whose id a request can name. */
    linked?: boolean;
    /** With `finding`: parked WHILE WORKING ON this task, as `park` with "task" records it. */
    foundDuring?: boolean;
    /** The message's AC board. */
    acs?: string[];
  }[];
  answer?: string;
  tags?: string[];
  files?: string[];
  why?: string;
  verify?: string;
  original?: string;
  acs?: string[];
  /** ISO timestamp for the `started_at` liveness stamp (`option<datetime>`). Pinned here because
   * NO live write path can produce a task that carries a stamp while its state is not
   * `in_progress`: `setTaskState` clears the stamp on every exit from in-progress, so the stale
   * combinations that reach the real board only via the `task_questions_state` DB event (which
   * moves state without touching `started_at`) are otherwise unreachable from a fresh fixture. */
  startedAt?: string;
  contextTexts?: string[];
  /** Context rows created with a PINNED short id and linked to this task — the context twin of
   * `fixedId`/`fixedMessages`. A test that names a context row in a step request needs its id
   * BEFORE the spawn that creates it, which the random ids `contextTexts` mints cannot give.
   * `unlinked` seeds the row WITHOUT attaching it to this task — the only way to fixture a
   * shared-context row that no task references yet (mirrors `unlinkedMessageTexts`), which is what
   * a supersede REPLACEMENT looks like before it inherits the retired row's references. */
  fixedContexts?: { id: string; text: string; unlinked?: boolean; counter?: number }[];
  messageTexts?: string[];
  unlinkedMessageTexts?: string[];
  /** Unlinked messages already checked out to a triage run (`triage_started_at` stamped). */
  triagingMessageTexts?: string[];
  claudeNoteTexts?: string[];
  unlinkedClaudeNoteTexts?: string[];
  /** `claude_note` ROWS (Mechanism B) whose `task` points at this task — distinct from
   * `claudeNoteTexts`, which seeds claude-authored MESSAGES. `claude_note.task` is REFERENCE ON
   * DELETE UNSET, so it is one of the two links a plain task delete silently blanks. */
  noteAsks?: string[];
  /** Messages carrying `task_context` = this task, and NOT appended to its `messages` array —
   * the other link a plain delete leaves dangling (`message.task_context` has no REFERENCE
   * clause at all). */
  taskContextMessageTexts?: string[];
  orphanContexts?: { text: string; counter: number }[];
  supersededContexts?: { oldText: string; newText: string };
  duplicateContexts?: { aText: string; bText: string };
  /** Context rows whose `embedding` is NONE — what a row written BEFORE the column existed looks
   * like, since `DEFINE FIELD` does not backfill in SurrealDB (its computed VALUE runs only on
   * write). No other seed path can produce one: every context directive passes a 384-float
   * vector, and the DDL is `TYPE array<float>` (not `option`), so both `UPDATE $id UNSET
   * embedding` and `UPDATE $id SET embedding = NONE` die with "Couldn't coerce value for field
   * `embedding`: Expected `array` but found `NONE`" (measured). This directive therefore does what
   * `src/db/context.test.ts` does by hand: `DEFINE FIELD OVERWRITE embedding ON context TYPE
   * option<array<float>>`, then a plain CREATE.
   *
   * It RELAXES that column for the whole fixture database — accepted because `GUIDE_SEED` is read
   * only inside `connectForCli`'s `GUIDE_ENGINE=mem` branch, so the relaxed db is a fresh
   * `mem://` one that dies with this spawn and no other run can see it. The live HNSW index on
   * `context.embedding` tolerates the missing value (measured: the OVERWRITE and the CREATE both
   * succeed with the index in place). */
  legacyContexts?: string[];
  staleBlockedById?: string;
  parentIndex?: number;
  blockedByIndexes?: number[];
  relatedToIndexes?: number[];
  template?: string;
  targets?: string[];
  /** `id` is optional here so a seed can pin a question's handle for assertions; any question
   * seeded without one is stamped with a fresh `newQuestionId()`, exactly as the live paths do. */
  questions?: { id?: string; ask: string; verify?: string; summary?: string; answer?: string }[];
  change_notice?: string;
  /** Task columns the loader passes straight through, declared here so the seed shape is the same
   * contract at compile time that `SEED_KEYS` enforces at run time. */
  dx_notes?: string;
  work_log?: string[];
  archive_counter?: number;
  legacy_id?: string;
  priority?: number;
  embedding?: number[];
}

/**
 * Seed keys that DIRECT the loader — they build rows around the task, or feed a field that needs
 * conversion (`startedAt` → a `Date`) — rather than naming a task column written as-is.
 */
const SEED_DIRECTIVE_KEYS = [
  'fixedId',
  'fixedMessages',
  'fixedContexts',
  'parentIndex',
  'blockedByIndexes',
  'relatedToIndexes',
  'contextTexts',
  'messageTexts',
  'unlinkedMessageTexts',
  'triagingMessageTexts',
  'claudeNoteTexts',
  'unlinkedClaudeNoteTexts',
  'noteAsks',
  'taskContextMessageTexts',
  'orphanContexts',
  'supersededContexts',
  'duplicateContexts',
  'legacyContexts',
  'staleBlockedById',
  'startedAt',
  'embedding',
] as const satisfies readonly (keyof SeedTask)[];

/** The task columns a seed may set directly. The OPTIONAL ones are not repeated here: they come
 * from `OPTIONAL_KEYS`, the very list the CREATE is built from, so a key can never be accepted
 * by this validation and then dropped by the write. */
const SEED_COLUMN_KEYS = [
  'title',
  'summary',
  'state',
  'tags',
  'files',
] as const satisfies readonly (keyof TaskRecord)[];

/**
 * Task columns `OPTIONAL_KEYS` accepts but the LOADER owns, mapped to the directive key that sets
 * each one.
 *
 * A seed cannot name these columns literally: they hold RECORD LINKS to rows this very seed file
 * creates, whose ids do not exist until the create loop mints them, so the loader resolves them
 * from an INDEX into the file instead. Deriving `SEED_KEYS` from `OPTIONAL_KEYS` was supposed to
 * make "accepted by the validation, dropped by the write" impossible — and for `parent` it did
 * exactly that: `taskFields` spreads `parent` from `parentIndex` AFTER the seed's own fields, so a
 * literal `parent` was accepted and then overwritten with `undefined`, and a seed of two children
 * under `parent: 'root01'` produced three ROOT tasks while its test still read green. Subtracted
 * from `SEED_KEYS` and refused by name here, which is what `assertKnownSeedKeys` is for.
 *
 * `parent` is the ONLY entry, and the four other columns with a directive twin — `blocked_by`
 * (`blockedByIndexes`), `related_to` (`relatedToIndexes`), `context_refs`
 * (`contextTexts`/`fixedContexts`) and `started_at` (`startedAt`) — stay ACCEPTED on purpose
 * (task 92ncv14q4n0qptjqvlqk). What made `parent` a defect was not that it is loader-owned, it is
 * that its literal was SILENTLY discarded: the spread overwrote it with `undefined` and the run
 * finished green. The other four cannot do that, measured on both create paths (pinned `fixedId`
 * and generated): JSON can only produce a string, every one of those columns is typed
 * (`option<array<record<task>>>`, `option<array<record<context>>>`, `option<datetime>`), and the
 * schema REFUSES the coercion — the process dies with e.g. "Couldn't coerce value for field
 * `blocked_by` of `task:lit0000001`: Expected `none | array<record<task>>` but found
 * `['task:root000001']`", exit 1, no row written and no dump. That is already the one-line answer
 * this validation exists to give, so a fifth-through-eighth entry here would only restate a guard
 * the database already enforces (and `context_refs` could name just one of its two twins anyway).
 * Pinned by a spec in `step.test.ts` — "a literal record-link or datetime column ABORTS the seed
 * instead of landing a string" — because that guard lives in `schema.ts`: widen one of those
 * types and the literal lands, which is what the spec goes red on.
 */
const SEED_LOADER_OWNED_KEYS = {
  parent: 'parentIndex',
} as const satisfies Readonly<Partial<Record<(typeof OPTIONAL_KEYS)[number], keyof SeedTask>>>;

const SEED_KEYS: ReadonlySet<string> = new Set<string>([
  ...SEED_DIRECTIVE_KEYS,
  ...SEED_COLUMN_KEYS,
  ...OPTIONAL_KEYS.filter(key => !(key in SEED_LOADER_OWNED_KEYS)),
]);

/**
 * REFUSE a seed key nothing will write, naming the key and the file.
 *
 * A seed key the loader does not understand used to be read by nothing and written nowhere — no
 * throw, no warning, no log line — so a test seeded a world that was never built and then passed
 * describing it. A typo'd or unsupported key is now a one-line answer instead of a confusing green.
 * A key the loader writes ITSELF (`SEED_LOADER_OWNED_KEYS`) is refused the same way, naming the
 * directive key that does work.
 */
function assertKnownSeedKeys(seedTasks: SeedTask[], path: string): void {
  for (const [index, seed] of seedTasks.entries()) {
    for (const key of Object.keys(seed)) {
      if (SEED_KEYS.has(key)) continue;
      const directive = SEED_LOADER_OWNED_KEYS[key as keyof typeof SEED_LOADER_OWNED_KEYS];
      if (directive) {
        throw new Error(
          `seedFromFile: seed key "${key}" on task ${index} ("${seed.title ?? ''}") in ${path} is ` +
            'written by loader itself and literal one would be DROPPED — row it links ' +
            'to has no id until seed is created. Name that row by its position in this file ' +
            `instead: "${directive}".`,
        );
      }
      throw new Error(
        `seedFromFile: unknown seed key "${key}" on task ${index} ("${seed.title ?? ''}") in ` +
          `${path} — nothing would write it. Fix key, or add it to SEED_DIRECTIVE_KEYS ` +
          '(index.ts) / OPTIONAL_KEYS (db/tasks.ts) if loader should carry it.',
      );
    }
  }
}

async function seedFromFile(db: Surreal, path: string): Promise<void> {
  const seedTasks = JSON.parse(readFileSync(path, 'utf8')) as SeedTask[];
  assertKnownSeedKeys(seedTasks, path);
  const zeroEmbedding = new Array<number>(384).fill(0);
  const ids: RecordId<'task'>[] = [];
  const unlinkedMessageIds: RecordId<'message'>[] = [];
  for (const seed of seedTasks) {
    const {
      fixedId,
      fixedMessages,
      parentIndex,
      blockedByIndexes,
      relatedToIndexes,
      contextTexts,
      fixedContexts,
      messageTexts,
      unlinkedMessageTexts,
      triagingMessageTexts,
      claudeNoteTexts,
      unlinkedClaudeNoteTexts,
      noteAsks,
      taskContextMessageTexts,
      embedding,
      startedAt,
      orphanContexts,
      supersededContexts,
      duplicateContexts,
      legacyContexts,
      staleBlockedById,
      ...fields
    } = seed;
    const parent = parentIndex !== undefined ? ids[parentIndex] : undefined;
    // Stamp any seeded question that did not pin its own id, so seeds go through the same
    // "every question has an id" invariant the live paths hold.
    const questions: TaskQuestion[] | undefined = fields.questions?.map(q => ({
      ...q,
      id: q.id ?? newQuestionId(),
    }));
    fields.questions = questions;
    // ONE field set for both branches. `startedAt` is the single conversion the seed shape needs
    // (an ISO string for an `option<datetime>` column); everything else is written as-is.
    const taskFields = {
      ...fields,
      questions,
      summary: fields.summary ?? fields.title,
      parent,
      ...(startedAt !== undefined ? { started_at: new DateTime(startedAt) } : {}),
    };
    let created: TaskRecord;
    if (fixedId) {
      // Same SET clauses `insertTask` builds — only the CREATE target differs. Pinning an id must
      // not change which fields survive, which a second hand-maintained allowlist here could not
      // guarantee: it had drifted from `OPTIONAL_KEYS` in BOTH directions, so a seed that named
      // its row silently lost `archive_counter` while one that let the id be generated kept it.
      const { setClauses, params } = taskCreateSet(taskFields, {
        sortOrder: ids.length,
        embedding: embedding ?? zeroEmbedding,
        creator: process.env.GUIDE_PROJECT_ROOT,
      });
      const [rows] = await db.query<[TaskRecord[]]>(
        `CREATE type::record($fid) SET ${setClauses.join(', ')}`,
        { ...params, fid: `task:${fixedId}` },
      );
      const row = rows?.[0];
      if (!row) throw new Error(`seedFromFile: fixedId CREATE returned no row for ${fixedId}`);
      created = row;
    } else {
      created = await insertTask(db, taskFields, { embedding: embedding ?? zeroEmbedding });
    }
    ids.push(created.id);
    for (const text of contextTexts ?? []) {
      const ctx = await insertContext(db, { text }, { embedding: zeroEmbedding });
      await linkContext(db, created.id, ctx.id);
    }
    for (const fc of fixedContexts ?? []) {
      const [ctxRows] = await db.query<[ContextRecord[]]>(
        'CREATE type::record($cid) SET text = $text, tags = [], embedding = $embedding',
        { cid: `context:${fc.id}`, text: fc.text, embedding: zeroEmbedding },
      );
      const ctx = ctxRows?.[0];
      if (!ctx) throw new Error(`seedFromFile: fixedContexts CREATE returned no row for ${fc.id}`);
      if (fc.unlinked !== true) await linkContext(db, created.id, ctx.id);
      // After the link, never before: `linkContext` clears `counter`, so a seed that wants a row
      // ALREADY ticking toward deletion (what every unreferenced row on the live table looks like)
      // has to stamp it last.
      if (fc.counter !== undefined)
        await db.query('UPDATE $id SET counter = $counter', { id: ctx.id, counter: fc.counter });
    }
    for (const text of messageTexts ?? []) {
      const message = await insertMessage(db, text);
      await appendMessageToTask(db, created.id, message.id);
    }
    for (const text of unlinkedMessageTexts ?? []) {
      const message = await insertMessage(db, text);
      unlinkedMessageIds.push(message.id);
    }
    // Unprocessed AND checked out to a triage run — the state a live triage lane is in, which no
    // task state can express (triage never holds a task).
    for (const text of triagingMessageTexts ?? []) {
      const message = await insertMessage(db, text);
      unlinkedMessageIds.push(message.id);
      await markMessageTriageStarted(db, message.id);
    }
    for (const fm of fixedMessages ?? []) {
      // An id an earlier seed task already created is the SAME message, shared: link it only.
      const [[existing]] = await db.query<[unknown[]]>('SELECT id FROM type::record($mid)', {
        mid: `message:${fm.id}`,
      });
      if (existing) {
        if (fm.linked === true)
          await appendMessageToTask(db, created.id, new RecordId('message', fm.id));
        continue;
      }
      const prev = await latestMessage(db);
      await db.query(
        `CREATE type::record($mid) SET text = $text, ${fm.finding === true ? "author = 'agent', finding_kind = 'bug'" : "author = 'user'"}${prev ? ', prev = $prev' : ''}${fm.foundDuring === true ? ', task_context = $task_context' : ''}`,
        {
          mid: `message:${fm.id}`,
          text: fm.text,
          ...(prev ? { prev: prev.id } : {}),
          ...(fm.foundDuring === true ? { task_context: created.id } : {}),
        },
      );
      if (fm.acs) await saveMessageAcs(db, new RecordId('message', fm.id), fm.acs);
      if (fm.processed === true) {
        await markMessageAddressed(db, new RecordId('message', fm.id));
      }
      if (fm.triaging === true) {
        await claimMessageForTriage(db, new RecordId('message', fm.id), 'seed-lane');
      }
      if (fm.linked === true) {
        await appendMessageToTask(db, created.id, new RecordId('message', fm.id));
      }
    }
    for (const text of claudeNoteTexts ?? []) {
      const message = await insertMessage(db, text, undefined, 'claude');
      await appendMessageToTask(db, created.id, message.id);
    }
    for (const text of unlinkedClaudeNoteTexts ?? []) {
      await insertMessage(db, text, undefined, 'claude');
    }
    for (const ask of noteAsks ?? []) {
      await insertNote(db, { ask, task: created.id });
    }
    for (const text of taskContextMessageTexts ?? []) {
      await insertMessage(db, text, undefined, 'user', created.id);
    }
    for (const oc of orphanContexts ?? []) {
      const ctx = await insertContext(db, { text: oc.text }, { embedding: zeroEmbedding });
      await db.query('UPDATE $id SET counter = $counter', { id: ctx.id, counter: oc.counter });
    }
    if (supersededContexts) {
      const oldCtx = await insertContext(
        db,
        { text: supersededContexts.oldText },
        { embedding: zeroEmbedding },
      );
      const newCtx = await insertContext(
        db,
        { text: supersededContexts.newText },
        { embedding: zeroEmbedding },
      );
      await supersedeContext(db, oldCtx.id, newCtx.id);
    }
    if (duplicateContexts) {
      const dupEmbedding = Array(384).fill(0);
      dupEmbedding[0] = 1;
      await insertContext(db, { text: duplicateContexts.aText }, { embedding: dupEmbedding });
      const ctxB = await insertContext(
        db,
        { text: duplicateContexts.bText },
        { embedding: dupEmbedding },
      );
      await linkContext(db, created.id, ctxB.id);
    }
    // Last of the context directives, and the relaxation is ONE-WAY for the rest of this db's
    // life — every write after it may omit `embedding`. Nothing later in the loader does: each
    // remaining context path passes a vector explicitly, so a multi-task seed that mixes this
    // directive with the others still gets embedded rows from them.
    for (const text of legacyContexts ?? []) {
      await db.query('DEFINE FIELD OVERWRITE embedding ON context TYPE option<array<float>>');
      const [ctxRows] = await db.query<[ContextRecord[]]>(
        'CREATE context SET text = $text, tags = []',
        { text },
      );
      const ctx = ctxRows?.[0];
      if (!ctx)
        throw new Error(`seedFromFile: legacyContexts CREATE returned no row for "${text}"`);
      await linkContext(db, created.id, ctx.id);
    }
  }
  for (const [index, seed] of seedTasks.entries()) {
    if (seed.blockedByIndexes) {
      const blocked_by = seed.blockedByIndexes.map(i => ids[i]);
      await db.query('UPDATE $id SET blocked_by = $blocked_by', { id: ids[index], blocked_by });
    }
    if (seed.relatedToIndexes) {
      const related_to = seed.relatedToIndexes.map(i => ids[i]);
      await db.query('UPDATE $id SET related_to = $related_to', { id: ids[index], related_to });
    }
    if (seed.staleBlockedById) {
      await db.query('UPDATE $id SET blocked_by = [type::record($fake)]', {
        id: ids[index],
        fake: seed.staleBlockedById,
      });
    }
  }
  if (process.env.GUIDE_SEED_REVEAL_IDS) {
    const shortIds = ids.map(id => (typeof id.id === 'string' ? id.id : JSON.stringify(id.id)));
    console.log(`SEEDED_IDS:${JSON.stringify(shortIds)}`);
    const msgShortIds = unlinkedMessageIds.map(id =>
      typeof id.id === 'string' ? id.id : JSON.stringify(id.id),
    );
    console.log(`SEEDED_MSG_IDS:${JSON.stringify(msgShortIds)}`);
  }
}

/**
 * TEST AFFORDANCE, mem engine only — `@@LAST_TASK@@` in a request is replaced with the short id
 * of the task the PREVIOUS request in the same chain created.
 *
 * Every request of a chain is fixed before the process starts, so without this the only ids a
 * later request could name were the ones a `GUIDE_SEED` fixed — a merge onto a task the CLI had
 * just minted was untestable. Re-invoking instead does not work: the mem db dies with the process
 * (measured — a second `bun src/index.ts step` on the same GUIDE_PROJECT_ROOT dumps `TASKS_JSON:[]`),
 * so the chain has to stay one process and the substitution has to happen here.
 *
 * Deliberately NOT a production feature: multi-request is already refused off the mem engine
 * (see the `requests.length > 1` guard in `main`). The token is `@@`-fenced because dozens of
 * specs substring-match whole stdout, and no other string in this package contains `@@`.
 */
const LAST_TASK_TOKEN = '@@LAST_TASK@@';

/**
 * TEST AFFORDANCE, mem engine only — an argv request that STARTS with `@@AS_USER@@` runs as the `user`
 * caller (cli-env.ts `Caller`). The user's own pages (Finish, findings, inbox) are otherwise
 * unreachable from a spawned CLI, which is always `agent` — that is the point of the caller. It is
 * no hole: the mem engine's db lives and dies with this process, so nothing written through it can
 * reach a real tracker.
 */
const AS_USER_TOKEN = '@@AS_USER@@';

/** Short ids of every task that exists right now — diffed around a request to find what it created. */
async function taskShortIds(db: Surreal): Promise<Set<string>> {
  const [rows] = await db.query<[{ id: RecordId }[]]>('SELECT id FROM task');
  return new Set((rows ?? []).map(row => shortId(row.id)));
}

async function dumpTasks(db: Surreal): Promise<void> {
  const [rows] = await db.query<[TaskRecord[]]>(
    'SELECT * FROM task ORDER BY created_at ASC, id ASC',
  );
  const dump = (rows ?? []).map(({ embedding: _embedding, ...rest }) => ({
    ...rest,
    id: rest.id.toString(),
    parent: rest.parent?.toString(),
    blocked_by: rest.blocked_by?.map(String),
    related_to: rest.related_to?.map(String),
    context_refs: rest.context_refs?.map(String),
    messages: rest.messages?.map(String),
  }));
  console.log(`TASKS_JSON:${JSON.stringify(dump)}`);
}

async function dumpContexts(db: Surreal): Promise<void> {
  const [rows] = await db.query<[ContextRecord[]]>(
    'SELECT * FROM context ORDER BY created_at ASC, id ASC',
  );
  const dump = (rows ?? []).map(({ embedding: _embedding, ...rest }) => ({
    ...rest,
    id: rest.id.toString(),
    supersedes: rest.supersedes?.toString(),
    corrects: rest.corrects?.map(String),
  }));
  console.log(`CONTEXT_JSON:${JSON.stringify(dump)}`);
}

async function dumpMessages(db: Surreal): Promise<void> {
  const [rows] = await db.query<[MessageRecord[]]>(
    'SELECT * FROM message ORDER BY created_at ASC, id ASC',
  );
  const dump = (rows ?? []).map(m => ({
    id: m.id.toString(),
    text: m.text,
    prev: m.prev?.toString(),
    author: m.author,
    duplicate_of: m.duplicate_of?.toString(),
    processed_at: m.processed_at ? dateOf(m.processed_at).toISOString() : undefined,
    triage_started_at: m.triage_started_at ? dateOf(m.triage_started_at).toISOString() : undefined,
    triage_lane: m.triage_lane,
    user_hold_at: m.user_hold_at ? dateOf(m.user_hold_at).toISOString() : undefined,
    addressed_at: m.addressed_at ? dateOf(m.addressed_at).toISOString() : undefined,
    approved_at: m.approved_at ? dateOf(m.approved_at).toISOString() : undefined,
    finding_held_at: m.finding_held_at ? dateOf(m.finding_held_at).toISOString() : undefined,
    acs: m.acs,
    transferred: m.transferred,
    transferred_at: m.transferred_at ? dateOf(m.transferred_at).toISOString() : undefined,
    // `?? undefined` keeps a pre-field row (NONE — `DEFINE FIELD` does not backfill) dumping as
    // absent rather than as an empty list, which is the distinction the board reads.
    ac_met: m.ac_met?.map(c => ({
      ac: c.ac,
      task: c.task.toString(),
      at: dateOf(c.at).toISOString(),
    })),
    verdict_reason: m.verdict_reason,
    verdict_by: m.verdict_by,
    context: m.context,
    task_context: m.task_context?.toString(),
  }));
  console.log(`MESSAGES_JSON:${JSON.stringify(dump)}`);
}

async function dumpNotes(db: Surreal): Promise<void> {
  const [rows] = await db.query<[ClaudeNoteRecord[]]>('SELECT * FROM claude_note');
  const dump = (rows ?? []).map(n => ({
    id: n.id.toString(),
    ask: n.ask,
    answer: n.answer,
    task: n.task?.toString(),
  }));
  console.log(`NOTES_JSON:${JSON.stringify(dump)}`);
}

/**
 * The throwaway project root a `GUIDE_ENGINE=mem` run resolves to when the caller named none.
 *
 * `mem` swaps the DATABASE, but root resolution is a second, independent lookup: every
 * `process.env.GUIDE_PROJECT_ROOT ?? findProjectRoot()` below re-resolved the LIVE repo on its own, so a one-line mem probe run from this package read
 * the developer's real `.guide`, swept their remembered transcript into the throwaway db and
 * printed the unprocessed-message banner plus a `MESSAGES_JSON` of real user messages — thousands
 * of tokens of unrelated content, injected into a worker that is forbidden to triage them.
 * Defaulting the root here joins the two lookups: `mem` means fully isolated.
 *
 * ONE stable path, not `mkdtempSync` — a fresh temp dir per process would pile up in `$TMPDIR`,
 * and nothing here needs uniqueness: the db is already per-process, and the only things that ever
 * touch the folder are the presence/bell files, which are meaningless for a mem run either way.
 * The directory is not created; it appears only if something writes (`ensureGuideDir`).
 */
function memProjectRoot(): string {
  return join(tmpdir(), 'guide-cli-mem-root');
}

/** Clip a work-log field to one line of at most `max` characters. */
function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** `[mcp via work] <ask> → <answer>` on the task the request was made for. */
async function logMcpAnswer(task: string, req: BrokerRequest, reply: BrokerReply): Promise<void> {
  const db = await connectForCli();
  try {
    const row = await findTaskByShortId(db, task);
    if (!row) return;
    const via = reply.via ? ` via ${reply.via}` : '';
    await appendWorkLog(
      db,
      row.id,
      `[${new Date().toISOString()}] [mcp${via}${req.write ? ' write' : ''}] ${clip(req.ask ?? '', 160)} → ${clip(reply.text, 400)}`,
    );
  } finally {
    await db.close();
  }
}

/** Pages that only read. Pointed at a folder with no tracker they have nothing to read, so they
 *  must not reach `connectForCli`, which creates `.guide` and starts a daemon there. */
const READ_ONLY_PAGES = new Set([
  'show',
  'questions',
  'expiring',
  'order',
  'next',
  'search',
  'context',
  'chain',
  'thoughts',
  'session-status',
]);

/** A read-only page aimed at a folder without `.guide` says so and exits 1, writing nothing. */
function refuseReadOnlyWithoutTracker(request: string | undefined): void {
  if (process.env.GUIDE_ENGINE === 'mem' || request === undefined) return;
  let page: unknown;
  try {
    page = (JSON.parse(request) as { page?: unknown }).page;
  } catch {
    return;
  }
  if (typeof page !== 'string' || !READ_ONLY_PAGES.has(page)) return;
  const root = process.env.GUIDE_DB_DIR ?? findProjectRoot();
  if (hasGuideDir(root)) return;
  console.log(
    `No tracker exists at ${root} (no .guide folder), so "${page}" has nothing to read. ` +
      'Task in another folder: run with GUIDE_DB_DIR=<that folder>.',
  );
  throw new ExitSignal(1);
}

async function connectForCli(): Promise<Surreal> {
  if (process.env.GUIDE_ENGINE === 'mem') {
    // Only when unset: the suites pass their own isolated root and must keep winning.
    process.env.GUIDE_PROJECT_ROOT ??= memProjectRoot();
    const { db } = await createMemDb();
    if (process.env.GUIDE_SEED) await seedFromFile(db, process.env.GUIDE_SEED);
    return db;
  }
  const root = process.env.GUIDE_DB_DIR ?? findProjectRoot();
  // The project identity (creator) — stable across sessions so new sessions continue the same
  // task pool. Set once the tracker's project is resolved; insertTask stamps it on every task.
  process.env.GUIDE_PROJECT_ROOT = root;
  // Presence heartbeat for this folder — the takeover router reads whether an agent is sitting
  // here (or in a child folder) without opening that folder's tracker.
  stampPresence(root);
  return connectDb(root);
}

/** Short ids of the USER messages a sweep captured, in file order — the agent's own swept
 * statements are stored but never announced (see db/transcript.ts captureSweptPrompts). */
async function sweptUserIds(
  db: Surreal,
  transcriptPath: string,
  plan: SweepPlan,
): Promise<string[]> {
  const captured = await captureSweptPrompts(db, transcriptPath, plan);
  return captured.map(message => shortId(message.id));
}

/** The value following a `--flag` on the command line, or undefined when it is absent. */
function argValue(flag: string): string | undefined {
  const idx = CLI.argv.indexOf(flag);
  return idx >= 0 ? CLI.argv[idx + 1] : undefined;
}

/** The whole of stdin, for `step -`. Trimmed so a trailing heredoc newline is not part of the JSON. */
/** Nearest ancestor of `filePath` holding a `.guide` folder, or undefined. */
function trackerRootOf(filePath: string): string | undefined {
  let dir = dirname(resolve(filePath));
  for (;;) {
    if (existsSync(join(dir, '.guide'))) return dir;
    const up = dirname(dir);
    if (up === dir) return undefined;
    dir = up;
  }
}

/**
 * `guide edit-guard` — PreToolUse hook for file-modifying tools. Reads the hook payload on stdin
 * and asks the tracker of the EDITED FILE's project (each project has its own `.guide` store and
 * daemon port, see AGENTS.md "One tracker per project"), never the session's. A file under no
 * `.guide` is not policed. Fails open: any error allows the edit. Always exits 0; a block is the
 * `permissionDecision: deny` JSON on stdout.
 */
async function editGuardHook(): Promise<never> {
  try {
    const payload = JSON.parse(await readStdin()) as {
      tool_name?: string;
      tool_input?: { file_path?: string; notebook_path?: string };
    };
    const filePath = payload.tool_input?.file_path ?? payload.tool_input?.notebook_path;
    const root = filePath ? trackerRootOf(filePath) : undefined;
    if (filePath && root) {
      process.env.GUIDE_DB_DIR = root;
      process.env.GUIDE_PROJECT_ROOT = root;
      const db = await connectForCli();
      const c = await counts(db);
      const unprocessed = await countUnprocessedMessages(db);
      await db.close();
      const result = onEditGuard({
        counts: { ...c, unprocessed },
        tool: payload.tool_name ?? 'Edit',
        channel: { guideCmd: 'guide', askTool: 'AskUserQuestion' },
        trackerRoot: root,
        filePath,
      });
      if (result.action === 'block') {
        console.log(
          JSON.stringify({
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny',
              permissionDecisionReason: result.message,
            },
          }),
        );
      }
    }
  } catch {
    // fail open
  }
  throw new ExitSignal(0);
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of CLI.stdin as AsyncIterable<Buffer | string>)
    chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8').trim();
}

const STOP_REQUESTED_LINE =
  '[STOP REQUESTED] graceful stop pending — in-flight work finishes, no new lane worker is ' +
  'spawned. Clear it with `guide resume`.';

async function main(): Promise<void> {
  const cmd = CLI.argv[2];

  // EXTERNAL SERVICES through the host's MCP hub (extension/mcp-hub.ts). The request and its answer
  // go to the run's step log as page `mcp`, and to the task's work log, so the answer outlives the
  // run that asked. The tracker is written after the answer and only best-effort: a wedged tracker
  // must not take the connectors down with it.
  if (cmd === 'mcp') {
    const payload =
      CLI.argv[3] === '-' || CLI.argv[3] === undefined ? await readStdin() : CLI.argv[3];
    let req: BrokerRequest;
    try {
      req = JSON.parse(payload) as BrokerRequest;
    } catch {
      console.log(`mcp takes ONE JSON object: guide mcp '{"ask":"<what you need>"}' — got ${echoReceived(payload)}`);
      throw new ExitSignal(1);
    }
    const sock = process.env[MCP_SOCKET_ENV];
    const code = await withStepLog(JSON.stringify({ page: 'mcp', ...req }), async () => {
      if (!sock) {
        console.log(`No MCP hub here: only harness workers reach one (${MCP_SOCKET_ENV} unset).`);
        return 1;
      }
      let reply: BrokerReply;
      // The hub writes the task into the `defer` call it hands back.
      req.task ??= process.env.GUIDE_TASK_ID;
      try {
        reply = await askSocket(sock, req);
      } catch (err) {
        reply = { ok: false, text: `FAILED: ${err instanceof Error ? err.message : String(err)}` };
      }
      console.log(reply.text || '(empty answer)');
      const task = req.task;
      if (req.ask && task) await logMcpAnswer(task, req, reply).catch(() => undefined);
      return reply.ok ? 0 : 1;
    });
    throw new ExitSignal(code);
  }

  // THE GRACEFUL STOP (db/guide-dir.ts). Both lanes quiesce at their next safe boundary: nothing
  // running is interrupted, nothing new is spawned. No database is touched on purpose — the switch
  // has to work when the daemon is the thing that is wedged.
  if (cmd === 'pause' || cmd === 'resume') {
    const root = process.env.GUIDE_PROJECT_ROOT ?? findProjectRoot();
    if (cmd === 'pause') {
      requestStop(root);
      console.log(
        'graceful stop REQUESTED — in-flight triage message and task finish normally, then ' +
          'no further lane worker is spawned and session is allowed to end idle. Clear it ' +
          'with `guide resume`.',
      );
    } else {
      clearStopRequest(root);
      console.log('graceful stop CLEARED — lanes are spawned as normal again.');
    }
    throw new ExitSignal(0);
  }

  // LEFTOVER PROCESSES (`extension/run-descendants.ts`). A worker's `nohup yes &` re-parents before
  // the host ever samples it, so the validator lists what nobody owns since the worker began and
  // stops what that worker left. Same table reader on every OS; the signal is Node's own.
  if (cmd === 'procs') {
    const kill = CLI.argv[3] === 'kill';
    const flag = CLI.argv.indexOf('--since');
    const since = flag === -1 ? Date.now() - 24 * 3_600_000 : Date.parse(CLI.argv[flag + 1] ?? '');
    const rows = await readProcessTable();
    if (!rows) {
      console.log('procs: the process table could not be read.');
      throw new ExitSignal(1);
    }
    if (Number.isNaN(since)) {
      console.log('procs: --since takes a time, e.g. --since 2026-10-01T18:12Z.');
      throw new ExitSignal(1);
    }
    if (kill) {
      const asked = CLI.argv.slice(4).map(Number).filter(Number.isInteger);
      // Only an orphan can be stopped here: this is not a way to kill a live worker or the host.
      const orphans = orphansSince(rows, 0);
      const targets = orphans.filter(row => asked.includes(row.pid));
      const stopped = stopLeftovers(targets);
      const refused = asked.filter(pid => !targets.some(row => row.pid === pid));
      console.log(
        `procs: stopped ${stopped.length ? stopped.join(', ') : 'nothing'}` +
          (refused.length ? `; not an orphan, left alone: ${refused.join(', ')}` : '') +
          '.',
      );
      throw new ExitSignal(0);
    }
    const orphans = orphansSince(rows, since);
    console.log(
      orphans.length === 0
        ? 'procs: no orphaned process started in that window.'
        : [
            'procs: orphaned processes (parent gone) started in that window — stop the ones the worker left with `guide procs kill <pid>...`; leave the user\'s own apps:',
            ...orphans.map(row => `  ${row.pid}  ${row.started}  ${row.command.slice(0, 200)}`),
          ].join('\n'),
    );
    throw new ExitSignal(0);
  }

  if (cmd === 'counts') {
    const db = await connectForCli();
    const c = await counts(db);
    const unprocessed = await countUnprocessedMessages(db);
    // The TRIAGE lane's occupancy. `active` only ever counts TASKS, so a running triage lane
    // reported `active: 0` for its whole run — indistinguishable from a tracker nobody is working.
    // `triaging` is that lane's own in-progress record (db/messages.ts).
    const triaging = await countTriagingMessages(db);
    // How long ago the in-progress run was STARTED, so the dispatch engine can tell a lane whose
    // worker has not written its liveness sentinel yet from one whose worker is gone (db/tasks.ts
    // `activeRunAgeSeconds`). `null` when nothing is in progress.
    const activeAge = await activeRunAgeSeconds(db);
    // The OBSERVED lane, read straight off the liveness sentinels — independent of the message/
    // task checkouts above, so a live triage agent doing lane work that never checks one out
    // (verifying a fulfillment page) still reports as running instead of IDLE. See
    // `OrchestrationCounts.liveLane`'s doc comment in display.ts.
    const liveLane = readLiveLane(process.env.GUIDE_PROJECT_ROOT ?? findProjectRoot());
    const stopped = stopRequested(process.env.GUIDE_PROJECT_ROOT ?? findProjectRoot());
    const blocked = c.open > 0 || c.active > 0 || unprocessed > 0 || c.questions > 0;
    const jsonFlag = CLI.argv.includes('--json');
    if (jsonFlag) {
      console.log(
        JSON.stringify({
          ...c,
          triaging,
          active_started_seconds_ago: activeAge,
          unprocessed_messages: unprocessed,
          summary_blocked: blocked,
          live_lane: liveLane,
          // The graceful stop, read for the decision engine and the webview's stop button. It says
          // nothing about the board — a stopped tracker still reports every open task it has.
          stop_requested: stopped,
          // The project these counts were read from. Each project now gets its own isolated
          // daemon/namespace (`resolveProjectDaemon` in db/daemon.ts), but a
          // caller may still be running from a different cwd than the one this connection
          // resolved to — the edit-guard hook echoes this back in its block message so a
          // cross-project block names its source instead of reading as an unexplained refusal.
          root: process.env.GUIDE_PROJECT_ROOT,
        }),
      );
    } else {
      // Named orchestration state, not a bare `active: 0` — the same zero is reported by a healthy
      // triage run and by the main thread between dispatches (display.ts `orchestrationState`).
      console.log(countsStatusLine({ ...c, triaging, unprocessed, liveLane }));
      if (stopped) console.log(STOP_REQUESTED_LINE);
    }
    await db.close();
    throw new ExitSignal(0);
  }

  // Structural capture, second channel (see db/transcript.ts): sweep the session transcript for
  // user messages `UserPromptSubmit` never saw — the ones typed while an agent or subagent was
  // already running. Idempotent by transcript entry uuid, so the gates may call it every time.
  if (cmd === 'sweep-transcript') {
    // `--json` is what the hooks read: they need "did this capture anything?" as a value, not a
    // sentence to grep, so a gate can reset its continue budget on a fresh interjection.
    const jsonOut = CLI.argv.includes('--json');
    const report = (payload: { captured: number; ids: string[] }): never => {
      if (jsonOut) console.log(JSON.stringify(payload));
      else if (payload.captured === 0) console.log('sweep-transcript: nothing new.');
      else {
        console.log(
          `sweep-transcript: captured ${payload.captured} message(s) prompt hook missed — ${payload.ids
            .map(id => `msg:${id}`)
            .join(', ')}. Triage via step '{}'.`,
        );
      }
      throw new ExitSignal(0);
    };
    const transcriptPath = CLI.argv[3];
    if (!transcriptPath || transcriptPath.startsWith('--')) {
      if (!jsonOut) {
        console.log(
          'sweep-transcript: no transcript path given (usage: guide sweep-transcript <path>)',
        );
      } else console.log(JSON.stringify({ captured: 0, ids: [] }));
      throw new ExitSignal(0);
    }
    // The dedupe set is a row now, so telling "already swept" from "new" needs a connection. A
    // transcript with NO interjections at all still needs none — which is the case the Stop gate
    // hits on every turn of an uninterrupted session, and the reason this check is split out.
    if (transcriptPrompts(transcriptPath).length === 0) report({ captured: 0, ids: [] });
    const db = await connectForCli();
    const plan = await planSweep(db, transcriptPath);
    if (plan.prompts.length === 0) {
      await db.close();
      report({ captured: 0, ids: [] });
    }
    const ids = await sweptUserIds(db, transcriptPath, plan);
    await db.close();
    report({ captured: ids.length, ids });
  }

  // PUSH channel for parallel triage: hand over the pending change notice of the task being
  // executed right now — and clear it in the same call, so the harness that asks on every tool
  // call delivers it exactly once. Empty notice = nothing to say (the common case, since the
  // doorbell file keeps the hook from even getting here).
  //
  // ADDRESSING: `--role <task|triage>` names the LANE asking, the same "task"/"triage" spelling
  // `step` already takes. Only the task lane — the one actually holding whatever is in-progress —
  // may take-and-clear: it is the sole legitimate holder, since the tracker permits exactly one
  // in-progress task at a time and only the task lane ever holds it. A `triage`-role caller is a
  // non-holder and must not consume the notice, or a triage worker's own tool call could swallow a
  // notice meant for the task worker and nobody would ever see it again. Legacy callers (no
  // `--role`, the harness's older shape and the role-less single-worker contract) keep the
  // original unconditional take: there is only one lane to protect against there.
  if (cmd === 'push-notice') {
    const roleIdx = CLI.argv.indexOf('--role');
    const callerRole = roleIdx >= 0 ? CLI.argv[roleIdx + 1] : undefined;
    const db = await connectForCli();
    const active = await activeTask(db);
    const notice = active && callerRole !== 'triage' ? await takeChangeNotice(db, active.id) : '';
    await db.close();
    // The doorbell must survive a decline: clearing it here would silence the task lane's OWN next
    // call (its doorbell check short-circuits before it ever reaches push-notice again), and the
    // notice would never reach anyone. Only clear when nothing was ever pending (no active task —
    // a stale ring, harmless to clear regardless of who asked) or when the notice was actually
    // taken (the task lane, or a legacy caller, either of which just consumed it).
    const clearBell = callerRole === 'triage' ? !active : true;
    if (process.env.GUIDE_PROJECT_ROOT && clearBell)
      clearChangeBell(process.env.GUIDE_PROJECT_ROOT);
    if (CLI.argv.includes('--json')) {
      console.log(
        JSON.stringify({ notice, task: notice !== '' && active ? shortId(active.id) : '' }),
      );
    } else console.log(notice === '' ? 'push-notice: nothing pending.' : notice);
    throw new ExitSignal(0);
  }

  // `attachment` — the files that arrived WITH an ask (a pasted screenshot above all). The bytes
  // live in the DB (user ruling q9ia45k); this is the door that lists them, writes one back out to
  // a path something can actually OPEN, and records what an agent got out of it so the next reader
  // does not pay to look again. Not a step page: it moves bytes, and the step protocol is words.
  if (cmd === 'attachment') {
    const sub = CLI.argv[3] ?? '';
    const arg = CLI.argv[4] ?? '';
    if (sub === '' || arg === '') {
      console.log('attachment: usage —');
      console.log('  guide attachment list <task-or-message-id>');
      console.log('  guide attachment open <attachment-id> --out <path>');
      console.log('  guide attachment describe <attachment-id> "<what you saw>"');
      console.log('  guide attachment add <message-id> <json-file>   # [{name,mime,data}]');
      throw new ExitSignal(0);
    }
    const db = await connectForCli();
    const bare = arg.replace(/^(att|attachment|task|msg|message):/, '');
    if (sub === 'list') {
      const [tasks] = await db.query<[TaskRecord[]]>('SELECT * FROM $id', {
        id: new RecordId('task', bare),
      });
      const [messages] = await db.query<[MessageRecord[]]>('SELECT * FROM $id', {
        id: new RecordId('message', bare),
      });
      const rows = tasks?.[0]
        ? await attachmentsForTask(db, tasks[0])
        : messages?.[0]
          ? await attachmentsForMessage(db, messages[0])
          : null;
      if (rows === null) console.log(`attachment: no task or message ${bare}.`);
      else console.log(rows.length === 0 ? 'No attachments.' : attachmentListing(rows));
      await db.close();
      throw new ExitSignal(0);
    }
    if (sub === 'open') {
      const outFlag = CLI.argv.indexOf('--out');
      const out = outFlag === -1 ? '' : (CLI.argv[outFlag + 1] ?? '');
      const row = await attachmentBySid(db, bare);
      if (!row) console.log(`attachment: no attachment ${bare}.`);
      else if (out === '') console.log('attachment open: --out <path> is required.');
      else {
        writeFileSync(out, Buffer.from(row.data, 'base64'));
        console.log(`attachment: wrote ${row.name} (${humanSize(row.size)}) to ${out}`);
        console.log('  Read that path to see it, then record what you got:');
        console.log(`  guide attachment describe ${bare} "<everything you got from it>"`);
      }
      await db.close();
      throw new ExitSignal(0);
    }
    if (sub === 'describe') {
      const text = CLI.argv[5] ?? '';
      if (text.trim() === '') console.log('attachment describe: no description given.');
      else {
        const row = await describeAttachment(db, bare, text);
        console.log(row ? `attachment: described ${bare}.` : `attachment: no attachment ${bare}.`);
      }
      await db.close();
      throw new ExitSignal(0);
    }
    if (sub === 'add') {
      const file = CLI.argv[5] ?? '';
      // A file, never an argv payload: a screenshot base64 is megabytes and argv is capped at ~1 MB.
      if (file === '') console.log('attachment add: <json-file> is required.');
      else {
        const inputs = JSON.parse(readFileSync(file, 'utf8')) as AttachmentInput[];
        const [messages] = await db.query<[MessageRecord[]]>('SELECT * FROM $id', {
          id: new RecordId('message', bare),
        });
        const message = messages?.[0];
        if (!message) console.log(`attachment: no message ${bare}.`);
        else {
          const rows = await captureAttachments(db, message.id, inputs);
          console.log(`attachment: stored ${rows.length} on msg:${bare}.`);
          console.log(attachmentListing(rows));
        }
      }
      await db.close();
      throw new ExitSignal(0);
    }
    console.log(`attachment: unknown subcommand "${sub}".`);
    await db.close();
    throw new ExitSignal(0);
  }

  if (cmd === 'capture-message') {
    const db = await connectForCli();
    // `-` reads the words from stdin: EDR kills a process whose argv holds 986+ chars.
    const text = CLI.argv[3] === '-' ? await readStdin() : CLI.argv[3];
    if (!text || text.trim() === '') {
      console.log(
        'capture-message: no message text given (usage: guide capture-message "<user words>" | guide capture-message - < words)',
      );
      await db.close();
      throw new ExitSignal(0);
    }
    // The user-words-only boundary the message table depends on. capture.sh feeds this whatever
    // UserPromptSubmit was handed, and a harness notification that OPENS a turn arrives exactly
    // that way — so the transcript sweep's skip-list never gets a look at it. Applying the SAME
    // list here is what stops a `<task-notification>` from costing a triage run (the leak
    // msg:f8pewrkcoald4b2n6m1k came in through this door). The IDE's own chatter is stripped
    // rather than rejected (task jbqnmtjprxld88hzoy0g), and a turn with no words left in it —
    // only punctuation, or a step payload typed into the chat — never becomes a queue item. The
    // rule is shape-based, never length-based — see db/messages.ts isContentFreePrompt.
    const filed = await captureUserWords(db, text);
    if ('skipped' in filed) {
      console.log(
        filed.skipped === 'not-user-words'
          ? `capture-message: skipped — not user words (${text.trimStart().slice(0, 40)}…).`
          : `capture-message: skipped — no user words in it (${text.trim().slice(0, 40).replace(/\s+/g, ' ')}…).`,
      );
      if (process.env.GUIDE_ENGINE === 'mem') await dumpMessages(db);
      await db.close();
      throw new ExitSignal(0);
    }
    const { message, active } = filed;
    const msgSid = shortId(message.id);
    console.log(
      `capture-message: msg:${msgSid} captured (${message.text.length} chars) — triage it via step '{}'.`,
    );
    if (active) {
      console.log(
        `While working on: ${shortId(active.id)} "${active.title}"${progressSince(active)}`,
      );
    }
    console.log('');
    console.log('Contract (task management rules):');
    console.log(
      '  · One task, one subagent, one at a time: started task is executed by FRESH subagent,',
    );
    console.log('    never in main thread — main thread only drives step protocol.');
    console.log(
      '  · Verify must NAME exact target artifact + evidence (story id/URL/file+command)',
    );
    console.log('    — surface USER is looking at.');
    console.log('  · Complete ONLY with fresh evidence produced against that named artifact.');
    console.log(
      '  · BUG is fixed test-first: write test that reproduces it, watch it FAIL, then fix',
    );
    console.log('    — completion evidence names that test.');
    console.log(
      '  · Overlapping ask → merge/extend existing item (via step protocol), not new task.',
    );
    console.log(
      '  · Respawning umbrella → enumerate its old children first so nothing is lost.',
    );
    console.log('');
    console.log('Message extraction:');
    console.log('  · Every isolatable task gets logged — ONE task per Acceptance Criterion.');
    console.log(
      '  · Finer ACs become subtasks; duplicates are deliberate re-asks, re-extract them in full.',
    );
    console.log('  · Per extracted task, link as addressing message — for EVERY task in it.');
    console.log(
      '  · Message stays unlinked ONLY if it implies zero work, and only after reading',
    );
    console.log('    previous message + its linked tasks for context.');
    if (process.env.GUIDE_ENGINE === 'mem') {
      await dumpMessages(db);
    }
    await db.close();
    throw new ExitSignal(0);
  }

  if (cmd === 'next') {
    const db = await connectForCli();
    const c = await counts(db);
    // The branch (and the words either side of it) is the DISPATCHABLE question and does not
    // move — `open` keeps its meaning. But "all clear" was read as "the tracker is empty", so
    // whenever the non-terminal pool is bigger than what is dispatchable, say so on its own line
    // rather than let a reader infer nothing is left.
    if (c.open > 0) {
      console.log('open tasks remaining');
    } else {
      console.log('all clear');
    }
    if (c.remaining > c.open) {
      console.log(
        `${c.remaining} not done (${c.open} open · ${c.active} in-progress · ${c.blocked} blocked · ` +
          `${c.parked} parked · ${c.feedback} feedback)`,
      );
    }
    await db.close();
    throw new ExitSignal(0);
  }

  if (cmd === 'status') {
    const db = await connectForCli();
    const c = await counts(db);
    const unprocessed = await countUnprocessedMessages(db);
    const triaging = await countTriagingMessages(db);
    // OBSERVED lane, same read `counts` takes — see the comment there.
    const liveLane = readLiveLane(process.env.GUIDE_PROJECT_ROOT ?? findProjectRoot());
    const stopped = stopRequested(process.env.GUIDE_PROJECT_ROOT ?? findProjectRoot());
    // The exit code is the non-stop loop's branch, and it is deliberately NARROWER than the
    // `[BLOCKED]` marker `countsStatusLine` prints: questions alone still exit 0. Reporting more
    // must not move it, so it is computed from exactly the three tallies it always was.
    const hasWork = c.open > 0 || c.active > 0 || unprocessed > 0;
    // Same named state as `counts`, from the same function — `status` is the probe the progress
    // skill puts in the loop, and a bare `active: 0` there reads as "nobody is working" in the two
    // states where somebody is (display.ts `orchestrationState`).
    if (CLI.argv.includes('--json')) {
      console.log(
        JSON.stringify({
          ...c,
          state: orchestrationState({ ...c, triaging, unprocessed, liveLane }),
          triaging,
          unprocessed_messages: unprocessed,
          summary_blocked: c.open > 0 || c.active > 0 || unprocessed > 0 || c.questions > 0,
          live_lane: liveLane,
          stop_requested: stopped,
        }),
      );
    } else {
      console.log(countsStatusLine({ ...c, triaging, unprocessed, liveLane }));
      // Reported, never folded into `hasWork`: the exit code answers "is there work left", and a
      // stop does not finish anything.
      if (stopped) console.log(STOP_REQUESTED_LINE);
    }
    await db.close();
    throw new ExitSignal(hasWork ? 1 : 0);
  }

  // A lane worker's FIRST question and, when the answer is empty, its last: "is there an item for
  // me right now?" One SELECT, answered at once. It used to open a bounded `LIVE SELECT` here and
  // block on it, which is the defect task e8psvvpneuj8kpyyx6bx removed — an idle lane must DIE, not
  // wait. The subscription lives in the extension's lane supervisors now, which are the only side
  // that can act on an event by SPAWNING. Always exits 0 except on a dead tracker: `empty` is an
  // ANSWER ("nothing for you — return"), not a failure, and the caller reads the outcome, not the
  // code.
  if (cmd === 'watch') {
    const roleArg = argValue('--role');
    if (roleArg !== WatchRole.triage && roleArg !== WatchRole.task) {
      console.error(`watch needs --role ${WatchRole.triage}|${WatchRole.task}`);
      throw new ExitSignal(1);
    }
    let db: Surreal | undefined;
    // EVERYTHING that can throw before the check reports itself lives in here, because the thing
    // that actually threw in the field was `connectForCli` — NOT the query. `connectDb` runs
    // `applySchema` on every connect, and that batch USED TO END with unconditional table-wide
    // `UPDATE task` repair passes (db/schema.ts), so a `watch` racing another lane died on a write
    // transaction it never asked for, before `watchLane` was entered. Those passes are now gated on
    // a read-only probe (task 4g2oqoz24wng44nwrlax) and db/conflict.ts retries what remains; this
    // catch is the backstop for a conflict that outlives the retries.
    const result: WatchResult = await (async (): Promise<WatchResult> => {
      try {
        const conn = await connectForCli();
        db = conn;
        return await watchLane(conn, roleArg);
      } catch (error) {
        const failure = watchFailure(error, roleArg);
        // The raw diagnostics are never swallowed — only ADDED to. stdout becomes parseable;
        // stderr still carries the engine's own words for a human reading the log.
        console.error(
          `${failure.error} (${failure.outcome === WatchOutcome.conflict ? 'retryable — reported as outcome "conflict"' : 'reported as outcome "error"'})`,
        );
        return failure;
      }
    })();
    // `embedding` is a 384-float vector on every task — noise in a payload a subagent reads.
    const { embedding: _embedding, ...row } = (result.row ?? {}) as { embedding?: unknown };
    const payload = { ...result, row: result.row ? row : null };
    if (CLI.argv.includes('--json')) {
      console.log(JSON.stringify(payload));
    } else if (result.outcome === WatchOutcome.empty) {
      console.log(
        `${result.outcome}: nothing for the ${result.role} lane — return now, do not wait. ` +
          'Nothing is checked out to you and nothing will be lost: next item spawns fresh worker.',
      );
      // The OTHER surface a returning worker reads last: it never reaches `complete`, and an empty
      // answer is a legitimate return, so the obstacle prompt has to live here too or that whole
      // exit path never sees it. Human output only — `--json` above must stay parseable.
      printObstaclePrompt();
    } else if (result.outcome === WatchOutcome.conflict) {
      console.log(
        `${result.outcome}: tracker was too busy to answer — nothing was read. ` +
          'Respawn this lane; it is transient, not tracker that is down.',
      );
    } else if (result.outcome === WatchOutcome.error) {
      console.log(`${result.outcome}: ${result.error ?? 'check could not be made'}`);
    } else {
      console.log(`${result.outcome}: ${JSON.stringify(payload.row)}`);
    }
    await db?.close().catch(() => {
      // The connection is the very thing that may have failed — closing it is best-effort.
    });
    // `conflict` exits 0 like `empty`: both are ANSWERS the caller acts on, and the caller reads
    // the outcome rather than the exit code. `error` is the one case that is NOT an answer — the
    // tracker is down — so it keeps a non-zero exit for anything that only checks rc.
    throw new ExitSignal(result.outcome === WatchOutcome.error ? 1 : 0);
  }

  if (cmd === 'report') {
    const db = await connectForCli();
    const c = await counts(db);
    const active = await activeTask(db);
    console.log(
      `Report: done: ${c.done}, questions: ${c.questions}, feedback: ${c.feedback}, archived: ${c.archived}`,
    );
    console.log('');
    if (c.done > 0) {
      const [rows] = await db.query<[TaskRecord[]]>(
        'SELECT * FROM task WHERE state = "done" ORDER BY updated_at DESC',
      );
      console.log('Completed:');
      for (const task of (rows ?? []).slice(0, 10)) {
        console.log(`  ${shortId(task.id)}  "${task.title}"`);
      }
      console.log('');
    }
    if (c.questions > 0) {
      const openQuestions = await listOpenQuestions(db);
      console.log('Unanswered questions:');
      for (const { task, question } of openQuestions) {
        // The question's id, never its position: this list is filtered to the unanswered, so a
        // position here does not address the same entry the write path would.
        console.log(`  ${shortId(task.id)}  [${question.id}] ${question.ask}`);
      }
      console.log('');
    }
    if (c.feedback > 0) {
      const [rows] = await db.query<[TaskRecord[]]>('SELECT * FROM task WHERE state = "feedback"');
      console.log('Pending feedback:');
      for (const task of rows ?? []) {
        console.log(`  ${shortId(task.id)}  "${task.title}"`);
      }
      console.log('');
    }
    // Mechanism B: something the USER asked CLAUDE, answered but not yet surfaced. Reported ONCE
    // here (the actual end-of-session moment) then marked reported — never blocking, never a task.
    const unreportedNotes = await listUnreportedAnsweredNotes(db);
    if (unreportedNotes.length > 0) {
      console.log('Answered while working:');
      for (const n of unreportedNotes)
        console.log(`  [${shortId(n.id)}] ${n.ask}\n      → ${n.answer}`);
      console.log('');
      await markNotesReported(
        db,
        unreportedNotes.map(n => n.id),
      );
    }
    if (active) {
      console.log(`In progress: ${shortId(active.id)} "${active.title}"${progressSince(active)}`);
    }
    console.log("Output: guide step '{}' to continue working.");
    await db.close();
    throw new ExitSignal(0);
  }

  if (cmd === 'edit-guard') await editGuardHook();

  if (cmd !== 'step') {
    console.error(`Unknown command: ${cmd} (use 'step' or 'counts')`);
    throw new ExitSignal(1);
  }

  // `step -` reads the payload from stdin instead of argv. This machine's EDR SIGKILLs any
  // `<interpreter> <script> <token of 986+ chars>` before the process starts (measured: 985 runs,
  // 986 dies with rc 137, no output), so a long step payload passed as an argument is lost with no
  // way for this process to notice or report it. Stdin is not part of the command line, so a
  // payload of any size survives there.
  // `@@AS_USER@@` is stripped BEFORE the argv door reads the requests, which would otherwise take
  // the prefixed text for a shell-split payload.
  const userRequests = new Set<string>();
  const argvRequests = CLI.argv.slice(3).map(arg => {
    if (process.env.GUIDE_ENGINE !== 'mem' || !arg.startsWith(AS_USER_TOKEN)) return arg;
    const bare = arg.slice(AS_USER_TOKEN.length);
    userRequests.add(bare);
    return bare;
  });
  const resolved = resolveArgvRequests(argvRequests);
  // Shell wreckage is refused on every engine: it is one payload, and the object it was is gone.
  if (resolved.kind === ArgvKind.shellSplit) {
    console.log(shellDamagePrompt(resolved));
    throw new ExitSignal(1);
  }
  // `step -` that read NOTHING is a transport failure, never a request to be routed. Falling
  // through to the default page would answer with the work page at exit 0 and silently drop the
  // payload the caller believed it sent, so it is refused loudly instead.
  if (resolved.kind === ArgvKind.stdin) {
    const piped = await readStdin();
    if (piped === '') {
      console.log(emptyStdinPrompt());
      throw new ExitSignal(1);
    }
    resolved.requests = [piped];
  }
  // `resolved.requests` is now the whole story: the stdin branch above filled it, and an empty
  // argv means "no payload — route me", which the router answers with the default page.
  const requests: (string | undefined)[] =
    resolved.requests.length > 0 ? resolved.requests : [undefined];
  if (requests.length > 1 && process.env.GUIDE_ENGINE !== 'mem') {
    console.log(
      '⚠ one request per invocation — process one page at a time. Send first request alone, read response, then send next.',
    );
    throw new ExitSignal(1);
  }
  refuseReadOnlyWithoutTracker(requests[0]);
  const db = await connectForCli();
  let code = 0;
  const chained = process.env.GUIDE_ENGINE === 'mem';
  let lastCreated: string | undefined;
  // Stopping at the first non-zero exit is deliberate, but a SILENT stop reads exactly like
  // "the later requests ran and did nothing" — which cost an hour hunting a second bug that did
  // not exist (ggmv07kipsx8uogz9414). So count what never ran and name it below the loop.
  let notRun = 0;
  for (const [index, request] of requests.entries()) {
    let payload = request;
    if (chained && payload?.includes(LAST_TASK_TOKEN)) {
      if (lastCreated === undefined) {
        console.log(
          `${LAST_TASK_TOKEN} names task earlier request in this chain created — no single earlier request created one.`,
        );
        code = 1;
        // This request is refused BEFORE running, so it did not run either — unlike the exit-code
        // path below, the count includes the current request.
        notRun = requests.length - index;
        break;
      }
      payload = payload.replaceAll(LAST_TASK_TOKEN, lastCreated);
    }
    const asUser = request !== undefined && userRequests.has(request);
    const before = chained ? await taskShortIds(db) : undefined;
    const prevCaller = CLI.caller;
    if (asUser) CLI.caller = 'user';
    // The door's verdict travels with the payload: only it knows stdin from argv, and the
    // invalid-JSON refusal is wrong without it (e20420nem7dn0im8n59w).
    try {
      code = await withStepLog(payload, () => runStep(db, payload, resolved.kind));
    } finally {
      CLI.caller = prevCaller;
    }
    if (code !== 0) {
      notRun = requests.length - index - 1;
      break;
    }
    if (before) {
      const created = [...(await taskShortIds(db))].filter(id => !before.has(id));
      // Exactly one, or nothing to name: two new tasks in one request would make the token
      // ambiguous, so it goes back to unset and the next use says so instead of guessing.
      if (created.length > 0) lastCreated = created.length === 1 ? created[0] : undefined;
    }
  }
  // Only for a real chain: one refused request is not a dropped chain, and dozens of specs
  // substring-match whole stdout, so a run that reaches the end prints nothing new.
  if (requests.length > 1 && notRun > 0) {
    console.log(`⚠ chain stopped here — ${notRun} request${notRun === 1 ? '' : 's'} not run.`);
  }

  // Work completion enforcement: check for incomplete tasks before exit
  const { getSessionExitStatus } = await import('./db/tasks.ts');
  const exitStatus = await getSessionExitStatus(db);
  if (!exitStatus.canExit && CLI.isTTY) {
    // Only enforce in interactive mode
    console.log('');
    console.log('⚠ Cannot exit: incomplete tasks exist.');
    console.log(`Open: ${exitStatus.openCount}, In-progress: ${exitStatus.inProgressCount}`);
    console.log('');
    if (exitStatus.tasks.length > 0) {
      console.log('Pending tasks:');
      for (const t of exitStatus.tasks.slice(0, 5)) {
        console.log(`  ${shortId(t.id)}  [${t.state}] ${t.title}`);
      }
      if (exitStatus.tasks.length > 5) {
        console.log(`  … and ${exitStatus.tasks.length - 5} more.`);
      }
    }
    console.log('');
    console.log('Complete all tasks or set to done/archived. Then exit.');
    code = 1; // Block exit
  }

  if (process.env.GUIDE_ENGINE === 'mem') {
    await dumpTasks(db);
    await dumpMessages(db);
    await dumpContexts(db);
    await dumpNotes(db);
  }
  await db.close();

  // Takeover tail: when `step` reached all-clear (no work HERE) and this is a real project,
  // look at child folders for takeable work. Runs AFTER db.close() because probing a child flips
  // the shared daemon away from our own root — everything that needed the parent connection has
  // already run. Advisory: never let it fail the step.
  if (code === 0 && routedAllClear && process.env.GUIDE_ENGINE !== 'mem' && cmd === 'step') {
    const root = process.env.GUIDE_PROJECT_ROOT;
    if (root) await printChildTakeovers(root).catch(() => undefined);
  }

  throw new ExitSignal(code);
}

/**
 * The in-process entry point, exported for `TrackerRuntime` instead of the upstream auto-invoke at
 * module load. Same contract as before: `main()` throws `ExitSignal(code)` on every exit path, and
 * an unexpected error becomes `ExitSignal(1)` with the diagnostic appended.
 */
export async function cliMain(): Promise<void> {
  try {
    await main();
  } catch (err) {
    if (err instanceof ExitSignal) throw err;
    console.error(err instanceof Error ? err.message : String(err));
    // A conflict that outlived BOTH the cross-process serialisation of the startup batch and the
    // bounded retry under it (db/daemon.ts withSchemaLock, db/conflict.ts) used to leave the engine's
    // bare `Transaction conflict: ... can be retried` as the WHOLE output — no STEP echo, no page,
    // nothing said about what to do. A worker reads that as "the tracker is down" and stops, which
    // is exactly right for a tracker that IS down and exactly wrong here: nothing was written, the
    // page never ran, and the identical command succeeds on the next attempt (measured: the field
    // report's retry 3s later). So the engine's words are kept and the instruction is added.
    if (isRetryableConflict(err)) {
      console.error(
        'RETRYABLE — tracker is NOT down. Another guide-cli lane was mid-write when this one ' +
          'connected; your request was never processed and nothing was written. Send IDENTICAL ' +
          'command again. Only treat tracker as unreachable if it keeps failing.',
      );
    }
    throw new ExitSignal(1);
  }
}
